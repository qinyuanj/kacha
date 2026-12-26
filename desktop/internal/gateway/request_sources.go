package gateway

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"

	"github.com/qinyuanj/kacha/desktop/internal/httpclient"
	"github.com/qinyuanj/kacha/desktop/internal/localstore"
	"github.com/qinyuanj/kacha/desktop/internal/redaction"
)

const defaultTeamBaseURL = "http://lzxsvn:3001"

type sourceSetting struct {
	Prefix   string `json:"prefix"`
	BaseURL  string `json:"base_url"`
	Protocol string `json:"protocol"`
}

type desktopSettings struct {
	BaseURL      string          `json:"base_url"`
	ModelSources []sourceSetting `json:"model_sources"`
}

func parseSourceBaseURL(raw string) (*url.URL, error) {
	text := strings.TrimSpace(raw)
	if text == "" {
		return nil, errors.New("来源基础地址为空")
	}
	u, err := url.Parse(text)
	if err != nil {
		return nil, errors.New("来源基础地址格式无效")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, errors.New("来源只支持 HTTP 或 HTTPS 地址")
	}
	if u.Hostname() == "" || u.Opaque != "" {
		return nil, errors.New("来源地址缺少主机名")
	}
	if u.User != nil {
		return nil, errors.New("来源地址不能包含用户名或密码")
	}
	if u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || strings.Contains(text, "#") || strings.Contains(text, "?") {
		return nil, errors.New("来源基础地址不能包含查询参数或片段")
	}
	if strings.Contains(u.Path, "\\") {
		return nil, errors.New("来源基础地址路径无效")
	}
	for _, segment := range strings.Split(u.Path, "/") {
		if segment == "." || segment == ".." {
			return nil, errors.New("来源基础地址路径无效")
		}
	}
	if u.Scheme == "http" && !httpclient.IsLANHost(u.Hostname()) {
		return nil, errors.New("公网来源必须使用 HTTPS；HTTP 仅允许可信内网或回环地址")
	}
	u.Path = strings.TrimRight(u.Path, "/")
	u.RawPath = ""
	return u, nil
}

func normalizedPort(u *url.URL) string {
	if port := u.Port(); port != "" {
		return port
	}
	if strings.EqualFold(u.Scheme, "https") {
		return "443"
	}
	return "80"
}

func sameSourceOrigin(a, b *url.URL) bool {
	if !strings.EqualFold(a.Scheme, b.Scheme) || normalizedPort(a) != normalizedPort(b) {
		return false
	}
	ah, bh := a.Hostname(), b.Hostname()
	ipA, ipB := net.ParseIP(ah), net.ParseIP(bh)
	if ipA != nil || ipB != nil {
		return ipA != nil && ipB != nil && ipA.Equal(ipB)
	}
	return strings.EqualFold(strings.TrimSuffix(ah, "."), strings.TrimSuffix(bh, "."))
}

func validRequestPath(p string) bool {
	if p == "" || !strings.HasPrefix(p, "/") || strings.Contains(p, "\\") {
		return false
	}
	if path.Clean(p) != p && path.Clean(p)+"/" != p {
		return false
	}
	for _, segment := range strings.Split(p, "/") {
		if segment == "." || segment == ".." {
			return false
		}
	}
	return true
}

// pathUnderBase requires the target path to stay under the configured source
// base path (which may itself include /v1 or an arbitrary reverse-proxy prefix).
func pathUnderBase(base, target *url.URL) bool {
	if !validRequestPath(target.Path) {
		return false
	}
	if base.Path == "" {
		return strings.HasPrefix(target.Path, "/")
	}
	return target.Path == base.Path || strings.HasPrefix(target.Path, base.Path+"/")
}

func readSourceSettings(root string) (desktopSettings, error) {
	var settings desktopSettings
	data, err := os.ReadFile(filepath.Join(root, localstore.MetaDir, "settings.json"))
	if err != nil && !os.IsNotExist(err) {
		return settings, fmt.Errorf("读取来源设置失败: %w", err)
	}
	if err == nil {
		if json.Unmarshal(data, &settings) != nil {
			return settings, errors.New("来源设置无法解析")
		}
	}
	return settings, nil
}

func resolveStoredSource(root, source string) (*url.URL, error) {
	settings, err := readSourceSettings(root)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]struct{}, len(settings.ModelSources))
	var matched *sourceSetting
	for i := range settings.ModelSources {
		item := &settings.ModelSources[i]
		key := strings.ToLower(strings.TrimSpace(item.Prefix))
		if key != "" {
			if _, dup := seen[key]; dup {
				return nil, fmt.Errorf("来源设置包含重复前缀 %q", item.Prefix)
			}
			seen[key] = struct{}{}
		}
		if item.Prefix == source {
			matched = item
		}
	}
	if matched != nil {
		if matched.Protocol != "" && matched.Protocol != "openai-compatible" && matched.Protocol != "openai-standard" {
			return nil, fmt.Errorf("来源 %q 不支持该协议", source)
		}
		base, parseErr := parseSourceBaseURL(matched.BaseURL)
		if parseErr != nil {
			return nil, fmt.Errorf("来源 %q 基础地址无效: %w", source, parseErr)
		}
		return base, nil
	}
	if source == DefaultSourcePrefix {
		fallback := strings.TrimSpace(settings.BaseURL)
		if fallback == "" {
			fallback = defaultTeamBaseURL
		}
		base, parseErr := parseSourceBaseURL(fallback)
		if parseErr != nil {
			return nil, fmt.Errorf("团队网关基础地址无效: %w", parseErr)
		}
		return base, nil
	}
	return nil, fmt.Errorf("未知模型来源 %q", source)
}

func validateTargetTransport(u *url.URL) error {
	if u.User != nil {
		return errors.New("请求地址不能包含用户名或密码")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return errors.New("请求地址只支持 HTTP 或 HTTPS")
	}
	if u.Hostname() == "" {
		return errors.New("请求地址缺少主机名")
	}
	if u.Scheme == "http" && !httpclient.IsLANHost(u.Hostname()) {
		return errors.New("公网来源必须使用 HTTPS；HTTP 仅允许可信内网或回环地址")
	}
	return nil
}

func validateStoredRequestURL(rawURL string, base *url.URL) error {
	target, err := url.Parse(rawURL)
	if err != nil {
		return errors.New("请求地址无效")
	}
	if err := validateTargetTransport(target); err != nil {
		return err
	}
	if !sameSourceOrigin(base, target) || !pathUnderBase(base, target) {
		return errors.New("请求地址与所选来源的基础地址不匹配")
	}
	return nil
}

func validateDraftRequest(rawURL, method string) error {
	if method != http.MethodGet {
		return errors.New("未保存草稿只允许 GET /models 测试连接")
	}
	target, err := url.Parse(rawURL)
	if err != nil {
		return errors.New("请求地址无效")
	}
	if err := validateTargetTransport(target); err != nil {
		return err
	}
	if !strings.HasSuffix(target.Path, "/models") {
		return errors.New("未保存草稿只允许 GET /models 测试连接")
	}
	return nil
}

func validateSourceDownloadURL(target, base *url.URL) error {
	if err := validateTargetTransport(target); err != nil {
		return err
	}
	if !sameSourceOrigin(base, target) || !pathUnderBase(base, target) {
		return errors.New("下载地址与所选来源的基础地址不匹配")
	}
	return nil
}

// injectSourceHeaders clones caller metadata while removing every caller
// credential header, then adds the Go-owned Bearer value for this source.
func injectSourceHeaders(input map[string]string, key string) map[string]string {
	out := make(map[string]string, len(input)+1)
	for name, value := range input {
		if isSensitiveHeaderName(name) {
			continue
		}
		out[name] = value
	}
	out["Authorization"] = "Bearer " + key
	return out
}

func stripSensitiveHeaderMap(input map[string]string) map[string]string {
	out := make(map[string]string, len(input))
	for name, value := range input {
		if isSensitiveHeaderName(name) {
			continue
		}
		out[name] = value
	}
	return out
}

func extractHeaderSecrets(headers map[string]string, extra ...string) []string {
	seen := map[string]struct{}{}
	var secrets []string
	add := func(s string) {
		if s == "" {
			return
		}
		if _, ok := seen[s]; ok {
			return
		}
		seen[s] = struct{}{}
		secrets = append(secrets, s)
	}
	for _, s := range extra {
		add(s)
	}
	for name, value := range headers {
		if !isSensitiveHeaderName(name) {
			continue
		}
		trimmed := strings.TrimSpace(value)
		add(trimmed)
		if fields := strings.Fields(trimmed); len(fields) > 1 {
			token := strings.Join(fields[1:], " ")
			add(token)
			if escaped := url.QueryEscape(token); escaped != token {
				add(escaped)
			}
		} else if trimmed != "" {
			if escaped := url.QueryEscape(trimmed); escaped != trimmed {
				add(escaped)
			}
		}
	}
	sort.Slice(secrets, func(i, j int) bool {
		if len(secrets[i]) != len(secrets[j]) {
			return len(secrets[i]) > len(secrets[j])
		}
		return secrets[i] < secrets[j]
	})
	return secrets
}

func redactHeaderSecrets(text string, headers map[string]string, extra ...string) string {
	for _, secret := range extractHeaderSecrets(headers, extra...) {
		text = strings.ReplaceAll(text, secret, redaction.Marker)
	}
	return text
}

func containsHeaderSecretBytes(data []byte, headers map[string]string, extra ...string) bool {
	if len(data) == 0 {
		return false
	}
	for _, secret := range extractHeaderSecrets(headers, extra...) {
		raw := []byte(secret)
		if bytes.Contains(data, raw) {
			return true
		}
		if b64 := base64.StdEncoding.EncodeToString(raw); bytes.Contains(data, []byte(b64)) {
			return true
		}
		if rawB64 := base64.RawStdEncoding.EncodeToString(raw); rawB64 != "" && bytes.Contains(data, []byte(rawB64)) {
			return true
		}
	}
	return false
}

// redactSensitive is for errors/diagnostics: exact injected credentials plus
// generic pattern redaction. Successful response bodies use only exact secret
// replacement so signed result URLs and model text are not altered.
func redactSensitive(text string, headers map[string]string, extra ...string) string {
	return redaction.Redact(redactHeaderSecrets(text, headers, extra...))
}

func (s *Service) loadStoredSourceKey(root, source string) (string, error) {
	pathName, err := credentialPath(root, source)
	if err != nil {
		return "", err
	}
	return newCredentialStore(pathName).Load()
}

func (s *Service) loadSourceRequestKey(rawURL, sourcePrefix string) (string, error) {
	s.credWriteMu.RLock()
	defer s.credWriteMu.RUnlock()
	root, release, err := s.beginRootIO()
	if err != nil {
		return "", err
	}
	defer release()
	base, err := resolveStoredSource(root, sourcePrefix)
	if err != nil {
		return "", err
	}
	if err := validateStoredRequestURL(rawURL, base); err != nil {
		return "", err
	}
	return s.loadStoredSourceKey(root, sourcePrefix)
}

func (s *Service) RequestForSource(url, method string, headers map[string]string, body, sourcePrefix, draftApiKey string) (Response, error) {
	if err := validateSourcePrefix(sourcePrefix); err != nil {
		return Response{}, err
	}
	if draftApiKey != "" {
		if err := validateDraftRequest(url, method); err != nil {
			return Response{}, err
		}
		return s.requestWithHeaders(url, method, injectSourceHeaders(headers, draftApiKey), body)
	}
	key, err := s.loadSourceRequestKey(url, sourcePrefix)
	if err != nil {
		return Response{}, err
	}
	if key == "" {
		return Response{}, fmt.Errorf("来源 %q 未配置 API 密钥", sourcePrefix)
	}
	// The source key is present in the injected Authorization header, so errors,
	// response headers, text responses, and non-text response guards all protect it.
	return s.requestWithHeaders(url, method, injectSourceHeaders(headers, key), body)
}
