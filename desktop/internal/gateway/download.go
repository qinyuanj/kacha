package gateway

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/qinyuanj/kacha/desktop/internal/pathguard"
	"github.com/qinyuanj/kacha/desktop/internal/redaction"
	"github.com/qinyuanj/kacha/desktop/internal/taskref"
)

const (
	// DefaultMaxDownloadBytes is the default streaming safety ceiling (512 MiB),
	// well above gateway.Request's 30 MiB memory limit and aligned with packimport's single-entry ceiling.
	DefaultMaxDownloadBytes int64 = 512 << 20

	defaultStreamDownloadTimeout = 15 * time.Minute
	maxDownloadRedirects         = 10
	streamCopyBufferSize         = 64 << 10
	videoSniffHeaderBytes        = 4096
)

type DownloadRequest struct {
	URL          string            `json:"url"`
	Headers      map[string]string `json:"headers,omitempty"`
	TargetPath   string            `json:"target_path"`
	MaxBytes     int64             `json:"max_bytes,omitempty"`
	DownloadID   string            `json:"download_id,omitempty"`
	SourcePrefix string            `json:"source_prefix,omitempty"`
}

type DownloadOutcome struct {
	OK      bool   `json:"ok"`
	Kind    string `json:"kind"`
	Message string `json:"message"`
	Status  int    `json:"status,omitempty"`
	Bytes   int64  `json:"bytes,omitempty"`
	Format  string `json:"format,omitempty"`
}

func downloadFail(kind, message string, status int) DownloadOutcome {
	return DownloadOutcome{OK: false, Kind: kind, Message: message, Status: status}
}

func (s *Service) DownloadToFile(req DownloadRequest) DownloadOutcome {
	return DownloadToFileWithContext(context.Background(), s, req)
}

func (s *Service) CancelDownload(downloadID string) bool {
	if downloadID == "" {
		return false
	}
	s.mu.Lock()
	cancel, ok := s.active[downloadID]
	s.mu.Unlock()
	if !ok {
		return false
	}
	cancel()
	return true
}

func DownloadToFileWithContext(parentCtx context.Context, s *Service, req DownloadRequest) DownloadOutcome {
	if parentCtx == nil {
		parentCtx = context.Background()
	}
	parsedURL, err := validateDownloadURL(req.URL)
	if err != nil {
		return downloadFail("invalid", err.Error(), 0)
	}
	limit, err := s.effectiveMaxDownloadBytes(req.MaxBytes)
	if err != nil {
		return downloadFail("invalid", err.Error(), 0)
	}
	expectedFormat, ok := expectedContainerForPath(req.TargetPath)
	if !ok {
		return downloadFail("invalid", "目标文件扩展名不是受支持的视频格式", 0)
	}

	var unlockCredOnce sync.Once
	s.credWriteMu.RLock()
	unlockCred := func() { unlockCredOnce.Do(s.credWriteMu.RUnlock) }
	defer unlockCred()

	root, releaseRoot, rootErr := s.beginRootIO()
	if rootErr != nil {
		if errors.Is(rootErr, ErrMoving) {
			return downloadFail("moving", "正在迁移数据位置，完成前不能写入", 0)
		}
		return downloadFail("failed", rootErr.Error(), 0)
	}
	defer releaseRoot()

	effectiveHeaders := stripSensitiveHeaderMap(req.Headers)
	if req.SourcePrefix != "" {
		if err := validateSourcePrefix(req.SourcePrefix); err != nil {
			return downloadFail("invalid", err.Error(), 0)
		}
		base, err := resolveStoredSource(root, req.SourcePrefix)
		if err != nil {
			return downloadFail("invalid", err.Error(), 0)
		}
		if err := validateSourceDownloadURL(parsedURL, base); err != nil {
			return downloadFail("invalid", err.Error(), 0)
		}
		key, err := s.loadStoredSourceKey(root, req.SourcePrefix)
		if err != nil {
			return downloadFail("failed", "读取来源密钥失败", 0)
		}
		if key == "" {
			return downloadFail("unauthenticated", fmt.Sprintf("来源 %q 未配置 API 密钥", req.SourcePrefix), 0)
		}
		effectiveHeaders = injectSourceHeaders(req.Headers, key)
	}

	absTarget, err := s.resolveTaskTargetAt(root, req.TargetPath)
	if err != nil {
		return downloadFail("invalid", err.Error(), 0)
	}
	if _, err := os.Lstat(absTarget); err == nil {
		return downloadFail("alreadyExists", "目标文件已存在，只新建不覆盖", 0)
	} else if !os.IsNotExist(err) {
		return downloadFail("failed", "检查目标文件失败", 0)
	}

	ctx, release, preFail := s.beginDownload(parentCtx, req.DownloadID)
	if preFail != nil {
		return *preFail
	}
	defer release()
	// beginDownload has incremented inFlight under the same service mutex, so
	// active-download protection now keeps this pinned root from moving.
	releaseRoot()
	unlockCred()

	resp, outcome := s.doDownloadRequest(ctx, parsedURL, effectiveHeaders)
	if outcome != nil {
		return *outcome
	}
	defer resp.Body.Close()

	if resp.ContentLength > limit {
		return downloadFail("tooLarge", fmt.Sprintf("视频体积超过 %d 字节上限，已中止下载", limit), resp.StatusCode)
	}

	return s.streamAndCommit(ctx, resp, absTarget, expectedFormat, limit, effectiveHeaders, req.URL)
}

func validateDownloadURL(raw string) (*url.URL, error) {
	if strings.TrimSpace(raw) == "" {
		return nil, errors.New("下载地址为空")
	}
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" || (u.Scheme != "http" && u.Scheme != "https") {
		return nil, errors.New("下载地址无效")
	}
	return u, nil
}

func (s *Service) effectiveMaxDownloadBytes(requested int64) (int64, error) {
	if requested < 0 {
		return 0, errors.New("下载体积上限无效")
	}
	ceiling := s.maxDownloadBytes
	if ceiling <= 0 {
		ceiling = DefaultMaxDownloadBytes
	}
	if requested > 0 {
		if requested > ceiling {
			return ceiling, nil
		}
		return requested, nil
	}
	return ceiling, nil
}

func (s *Service) effectiveDownloadTimeout() time.Duration {
	if s.downloadTimeout > 0 {
		return s.downloadTimeout
	}
	return defaultStreamDownloadTimeout
}

func (s *Service) beginDownload(parentCtx context.Context, downloadID string) (context.Context, func(), *DownloadOutcome) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.moving() {
		out := downloadFail("moving", "正在迁移数据位置，完成前不能写入", 0)
		return nil, nil, &out
	}
	if downloadID != "" {
		if _, exists := s.active[downloadID]; exists {
			out := downloadFail("invalid", "下载任务编号已在执行中", 0)
			return nil, nil, &out
		}
	}
	ctx, cancel := context.WithTimeout(parentCtx, s.effectiveDownloadTimeout())
	if s.active == nil {
		s.active = map[string]context.CancelFunc{}
	}
	if downloadID != "" {
		s.active[downloadID] = cancel
	}
	s.inFlight++
	release := func() {
		cancel()
		s.mu.Lock()
		if downloadID != "" {
			delete(s.active, downloadID)
		}
		s.inFlight--
		s.mu.Unlock()
	}
	return ctx, release, nil
}

func (s *Service) resolveTaskTarget(targetPath string) (string, error) {
	if s.roots == nil || strings.TrimSpace(s.roots.Current()) == "" {
		return "", errors.New("数据根未初始化")
	}
	return s.resolveTaskTargetAt(filepath.Clean(s.roots.Current()), targetPath)
}

func (s *Service) resolveTaskTargetAt(root, targetPath string) (string, error) {
	if strings.TrimSpace(root) == "" {
		return "", errors.New("数据根未初始化")
	}
	if strings.TrimSpace(targetPath) == "" {
		return "", errors.New("目标路径为空")
	}
	root = filepath.Clean(root)
	abs := targetPath
	if !filepath.IsAbs(abs) {
		abs = filepath.Join(root, filepath.FromSlash(targetPath))
	}
	abs = filepath.Clean(abs)
	if !pathguard.Inside(root, abs) {
		return "", errors.New("目标路径越出当前数据根")
	}
	if err := checkRealInside(root, abs); err != nil {
		return "", err
	}
	rel, err := filepath.Rel(root, abs)
	if err != nil {
		return "", errors.New("目标路径越出当前数据根")
	}
	relSlash := filepath.ToSlash(rel)
	if strings.HasPrefix(relSlash, "..") {
		return "", errors.New("目标路径越出当前数据根")
	}
	if _, ok := taskref.TaskDirOfRelPath(relSlash); !ok {
		return "", errors.New("目标路径必须位于数据根的任务目录内")
	}
	base := filepath.Base(abs)
	if base == "" || base == "." || base == ".." {
		return "", errors.New("目标文件名无效")
	}
	return abs, nil
}

func checkRealInside(root, abs string) error {
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return nil
	}
	realAbs, err := evalExistingPath(abs)
	if err != nil {
		return errors.New("目标路径无效")
	}
	if !pathguard.Inside(filepath.Clean(realRoot), filepath.Clean(realAbs)) {
		return errors.New("目标路径经符号链接越出当前数据根")
	}
	return nil
}

func evalExistingPath(path string) (string, error) {
	p := filepath.Clean(path)
	var rest []string
	for {
		if _, err := os.Lstat(p); err == nil {
			real, err := filepath.EvalSymlinks(p)
			if err != nil {
				return "", err
			}
			for i := len(rest) - 1; i >= 0; i-- {
				real = filepath.Join(real, rest[i])
			}
			return real, nil
		} else if !os.IsNotExist(err) {
			return "", err
		}
		parent := filepath.Dir(p)
		if parent == p {
			return "", errors.New("路径不存在")
		}
		rest = append(rest, filepath.Base(p))
		p = parent
	}
}

func (s *Service) doDownloadRequest(ctx context.Context, parsedURL *url.URL, headers map[string]string) (*http.Response, *DownloadOutcome) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, parsedURL.String(), nil)
	if err != nil {
		out := downloadFail("invalid", "构造下载请求失败："+sanitizeDownloadError(err, headers, parsedURL.String()), 0)
		return nil, &out
	}
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	client := s.newHTTPClient(0)
	client.CheckRedirect = func(next *http.Request, via []*http.Request) error {
		if len(via) >= maxDownloadRedirects {
			return errors.New("重定向次数过多")
		}
		if next.URL.Scheme != "http" && next.URL.Scheme != "https" {
			return errors.New("不支持的重定向协议")
		}
		origin := via[0].URL
		prev := via[len(via)-1].URL
		if stripSensitiveOnRedirect(origin, prev, next.URL) {
			stripSensitiveHeaders(next.Header)
		}
		return nil
	}
	resp, err := client.Do(req)
	if err != nil {
		out := classifyDownloadError(ctx, err, headers, parsedURL.String())
		return nil, &out
	}
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		resp.Body.Close()
		out := classifyHTTPStatus(resp.StatusCode)
		return nil, &out
	}
	return resp, nil
}

func (s *Service) streamAndCommit(
	ctx context.Context,
	resp *http.Response,
	absTarget string,
	expectedFormat string,
	limit int64,
	headers map[string]string,
	rawURL string,
) DownloadOutcome {
	dir := filepath.Dir(absTarget)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return downloadFail("failed", "创建任务目录失败", 0)
	}
	if err := checkRealInside(filepath.Clean(s.roots.Current()), absTarget); err != nil {
		return downloadFail("invalid", err.Error(), 0)
	}

	tmp, err := os.CreateTemp(dir, ".kacha-dl-*.tmp")
	if err != nil {
		return downloadFail("failed", "创建临时下载文件失败", 0)
	}
	tmpPath := tmp.Name()
	committed := false
	defer func() {
		if !committed {
			_ = os.Remove(tmpPath)
		}
	}()

	buf := make([]byte, streamCopyBufferSize)
	written, copyErr := io.CopyBuffer(tmp, io.LimitReader(resp.Body, limit+1), buf)
	if copyErr != nil {
		_ = tmp.Close()
		return classifyDownloadError(ctx, copyErr, headers, rawURL)
	}
	if written > limit {
		_ = tmp.Close()
		return downloadFail("tooLarge", fmt.Sprintf("视频体积超过 %d 字节上限，已中止下载", limit), resp.StatusCode)
	}
	if resp.ContentLength >= 0 && written != resp.ContentLength {
		_ = tmp.Close()
		return downloadFail("network", "下载流提前中断，未收到完整视频", resp.StatusCode)
	}
	if written == 0 {
		_ = tmp.Close()
		return downloadFail("invalid", "下载内容为空", resp.StatusCode)
	}

	headerBuf := make([]byte, videoSniffHeaderBytes)
	n, readErr := tmp.ReadAt(headerBuf, 0)
	if readErr != nil && !errors.Is(readErr, io.EOF) {
		_ = tmp.Close()
		return downloadFail("failed", "读取下载内容校验头失败", 0)
	}
	sniffed := sniffVideoContainer(headerBuf[:n])
	if sniffed == "" {
		_ = tmp.Close()
		return downloadFail("invalid", "下载内容不是受支持的视频格式", resp.StatusCode)
	}
	if sniffed != expectedFormat {
		_ = tmp.Close()
		return downloadFail("invalid", "下载文件的视频封装格式与目标扩展名不匹配", resp.StatusCode)
	}

	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		return downloadFail("failed", "写入磁盘同步失败", 0)
	}
	if err := tmp.Close(); err != nil {
		return downloadFail("failed", "关闭临时文件失败", 0)
	}

	if err := ctx.Err(); err != nil {
		return classifyDownloadError(ctx, err, headers, rawURL)
	}

	s.commitMu.Lock()
	defer s.commitMu.Unlock()
	if s.moving() {
		return downloadFail("moving", "正在迁移数据位置，完成前不能写入", 0)
	}
	if _, err := os.Lstat(absTarget); err == nil {
		return downloadFail("alreadyExists", "目标文件已存在，只新建不覆盖", 0)
	}
	if err := os.Rename(tmpPath, absTarget); err != nil {
		return downloadFail("failed", "提交下载结果文件失败", 0)
	}
	committed = true
	return DownloadOutcome{
		OK:     true,
		Status: resp.StatusCode,
		Bytes:  written,
		Format: sniffed,
	}
}

func classifyHTTPStatus(status int) DownloadOutcome {
	msg := fmt.Sprintf("下载视频失败：HTTP %d", status)
	switch status {
	case http.StatusUnauthorized:
		return downloadFail("unauthenticated", msg, status)
	case http.StatusForbidden:
		return downloadFail("forbidden", msg, status)
	case http.StatusNotFound:
		return downloadFail("notFound", msg, status)
	default:
		return downloadFail("failed", msg, status)
	}
}

func classifyDownloadError(ctx context.Context, err error, headers map[string]string, rawURL string) DownloadOutcome {
	if errors.Is(err, context.Canceled) || errors.Is(ctx.Err(), context.Canceled) {
		return downloadFail("cancelled", "已取消下载", 0)
	}
	if errors.Is(err, context.DeadlineExceeded) || errors.Is(ctx.Err(), context.DeadlineExceeded) {
		return downloadFail("timeout", "下载视频超时", 0)
	}
	return downloadFail("network", "下载视频失败："+sanitizeDownloadError(err, headers, rawURL), 0)
}

func isSensitiveHeaderName(name string) bool {
	lower := strings.ToLower(strings.TrimSpace(name))
	switch lower {
	case "authorization", "proxy-authorization", "cookie", "x-api-key", "api-key", "x-auth-token":
		return true
	}
	return strings.Contains(lower, "token") || strings.Contains(lower, "secret") || strings.Contains(lower, "key") || strings.Contains(lower, "auth")
}

// stripSensitiveOnRedirect is shared by ordinary/source requests and streaming
// downloads: never carry credentials across hosts or from HTTPS to plain HTTP.
func stripSensitiveOnRedirect(origin, prev, next *url.URL) bool {
	crossHost := !strings.EqualFold(next.Host, origin.Host) || !strings.EqualFold(next.Host, prev.Host)
	downgrade := (origin.Scheme == "https" || prev.Scheme == "https") && next.Scheme != "https"
	return crossHost || downgrade
}

func stripSensitiveHeaders(h http.Header) {
	for name := range h {
		if isSensitiveHeaderName(name) {
			h.Del(name)
		}
	}
}

var (
	inlineURLPattern   = regexp.MustCompile(`https?://[^\s"'<>]+`)
	signedQueryPattern = regexp.MustCompile(`(?i)\b(signature|x-amz-signature|x-oss-signature|ossaccesskeyid|security-token|access_token|auth|sig)\s*[:=]\s*[^\s&,"']+`)
)

func sanitizeURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return redaction.Marker
	}
	u.User = nil
	if u.RawQuery != "" {
		u.RawQuery = ""
		return u.String() + "?" + redaction.Marker
	}
	return u.String()
}

func sanitizeDownloadError(err error, headers map[string]string, urls ...string) string {
	text := err.Error()
	for _, raw := range urls {
		if raw != "" {
			text = strings.ReplaceAll(text, raw, sanitizeURL(raw))
		}
	}
	text = inlineURLPattern.ReplaceAllStringFunc(text, sanitizeURL)
	for name, value := range headers {
		if !isSensitiveHeaderName(name) {
			continue
		}
		trimmed := strings.TrimSpace(value)
		if trimmed != "" {
			text = strings.ReplaceAll(text, trimmed, redaction.Marker)
		}
		for _, prefix := range []string{"Bearer ", "bearer ", "Basic ", "basic "} {
			if strings.HasPrefix(trimmed, prefix) {
				if tok := strings.TrimSpace(strings.TrimPrefix(trimmed, prefix)); tok != "" {
					text = strings.ReplaceAll(text, tok, redaction.Marker)
				}
			}
		}
	}
	text = redaction.BearerToken.ReplaceAllString(text, "${1}"+redaction.Marker)
	text = redaction.StandaloneKey.ReplaceAllString(text, redaction.Marker)
	text = redaction.SecretPlaceholder.ReplaceAllString(text, redaction.Marker)
	text = redaction.BareHexToken.ReplaceAllString(text, redaction.Marker)
	text = redaction.CredentialAssignment.ReplaceAllString(text, "$1="+redaction.Marker)
	text = signedQueryPattern.ReplaceAllString(text, "$1="+redaction.Marker)
	return text
}
