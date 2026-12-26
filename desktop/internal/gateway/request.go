package gateway

import (
	"context"
	"crypto/tls"
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os"
	"strings"
	"time"

	"github.com/qinyuanj/kacha/desktop/internal/httpclient"
)

type Response struct {
	Status     int               `json:"status"`
	Headers    map[string]string `json:"headers"`
	Body       string            `json:"body"`
	BodyBase64 string            `json:"body_base64,omitempty"`
}

const requestTimeout = 20 * time.Second

const generationTimeout = 5 * time.Minute

const downloadTimeout = 2 * time.Minute

func timeoutFor(method string, url string) time.Duration {
	if method == http.MethodPost && strings.Contains(url, "/images/") {
		return generationTimeout
	}
	if method == http.MethodPost && strings.Contains(url, "/videos") {
		return downloadTimeout
	}
	if method == http.MethodGet && !strings.Contains(url, "/models") {
		return downloadTimeout
	}
	return requestTimeout
}

const maxResponseBytes = 31457280

func (s *Service) newHTTPClient(timeout time.Duration) *http.Client {
	transport := s.transport
	if transport == nil {
		transport = httpclient.NewTransport()
	}
	if s.dialContext != nil {
		transport = transport.Clone()
		transport.DialContext = s.dialContext
	}
	return &http.Client{Transport: transport, Timeout: timeout}
}

var errRedirectDenied = errors.New("重定向被拒绝")

type redirectMode int

const (
	redirectOrdinary redirectMode = iota
	redirectDraftModels
	redirectSavedSource
	redirectSourceDownload
	redirectAnonymousDownload
)

// redirectPolicy validates every redirect hop for its original purpose before
// net/http follows it. It also strips credentials when a hop crosses origin or
// downgrades HTTPS unless the policy explicitly allows retaining them.
type redirectPolicy struct {
	mode                redirectMode
	base                *url.URL
	allowLegacyBaseHTTP bool
}

func (p redirectPolicy) check(next *http.Request, via []*http.Request) error {
	if next == nil || next.URL == nil || len(via) == 0 {
		return errRedirectDenied
	}
	if len(via) >= maxDownloadRedirects {
		return errRedirectDenied
	}
	if next.URL.Scheme != "http" && next.URL.Scheme != "https" {
		return errRedirectDenied
	}
	allowLegacyHop := p.allowLegacyBaseHTTP && p.base != nil && sameSourceOrigin(p.base, next.URL)
	if err := validateTargetTransportWithPolicy(next.URL, allowLegacyHop); err != nil {
		return errRedirectDenied
	}
	origin, prev := via[0].URL, via[len(via)-1].URL
	switch p.mode {
	case redirectOrdinary:
		if stripSensitiveOnRedirect(origin, prev, next.URL) {
			stripSensitiveHeaders(next.Header)
		}
		return nil
	case redirectDraftModels:
		// Draft connection tests are only GET /models discovery, including every hop.
		if via[0].Method != http.MethodGet || next.Method != http.MethodGet {
			return errRedirectDenied
		}
		if err := validateDraftRequest(next.URL.String(), next.Method); err != nil {
			return errRedirectDenied
		}
		if stripSensitiveOnRedirect(origin, prev, next.URL) {
			stripSensitiveHeaders(next.Header)
		}
		return nil
	case redirectSavedSource:
		// Saved source POST/generation requests never replay a paid body through
		// a redirect. Saved GETs stay on the same origin and under the base path.
		if via[0].Method != http.MethodGet || next.Method != http.MethodGet {
			return errRedirectDenied
		}
		if p.base == nil {
			return errRedirectDenied
		}
		if err := validateStoredRequestURLWithPolicy(next.URL.String(), p.base, p.allowLegacyBaseHTTP); err != nil {
			return errRedirectDenied
		}
		if stripSensitiveOnRedirect(origin, prev, next.URL) {
			stripSensitiveHeaders(next.Header)
		}
		return nil
	case redirectSourceDownload:
		if via[0].Method != http.MethodGet || next.Method != http.MethodGet {
			return errRedirectDenied
		}
		// Same-source redirects under the base path keep their credential only
		// when they still satisfy validateSourceDownloadURL. Any other legal hop
		// is an anonymous CDN redirect: strip credentials and continue.
		if p.base != nil && validateSourceDownloadURLWithPolicy(next.URL, p.base, p.allowLegacyBaseHTTP) == nil {
			return nil
		}
		stripSensitiveHeaders(next.Header)
		return nil
	case redirectAnonymousDownload:
		if via[0].Method != http.MethodGet || next.Method != http.MethodGet {
			return errRedirectDenied
		}
		if stripSensitiveOnRedirect(origin, prev, next.URL) {
			stripSensitiveHeaders(next.Header)
		}
		return nil
	default:
		return errRedirectDenied
	}
}

func classifyRequestFailure(err error) string {
	if err == nil {
		return "网络不可达"
	}
	if errors.Is(err, errRedirectDenied) {
		return "重定向被拒绝"
	}
	if errors.Is(err, context.Canceled) {
		return "请求已取消"
	}
	if errors.Is(err, context.DeadlineExceeded) || os.IsTimeout(err) {
		return "请求超时"
	}
	var netErr net.Error
	if errors.As(err, &netErr) && netErr.Timeout() {
		return "请求超时"
	}
	var certErr *tls.CertificateVerificationError
	if errors.As(err, &certErr) {
		return "安全连接失败"
	}
	return "网络不可达"
}

func (s *Service) Request(url string, method string, headers map[string]string, body string) (Response, error) {
	return s.requestWithPolicy(url, method, headers, body, redirectPolicy{mode: redirectOrdinary}, "")
}

// requestWithPolicy never embeds a request URL, host, path, or raw transport
// error into a cross-bridge error: only a stable category (and source prefix
// for source requests) crosses the bridge.
func (s *Service) requestWithPolicy(url string, method string, headers map[string]string, body string, policy redirectPolicy, sourcePrefix string) (Response, error) {
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		if sourcePrefix != "" {
			return Response{}, fmt.Errorf("来源 %q 请求失败：请求无效", sourcePrefix)
		}
		return Response{}, errors.New("网关请求无效：请求地址或方法无效")
	}
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	client := s.newHTTPClient(timeoutFor(method, url))
	client.CheckRedirect = policy.check
	resp, err := client.Do(req)
	if err != nil {
		category := classifyRequestFailure(err)
		if sourcePrefix != "" {
			return Response{}, fmt.Errorf("来源 %q 请求失败：%s", sourcePrefix, category)
		}
		return Response{}, fmt.Errorf("无法连接网关：%s", category)
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		category := classifyRequestFailure(err)
		if sourcePrefix != "" {
			return Response{}, fmt.Errorf("来源 %q 读取响应失败：%s", sourcePrefix, category)
		}
		return Response{}, fmt.Errorf("读取网关响应失败：%s", category)
	}
	if len(data) > maxResponseBytes {
		return Response{}, fmt.Errorf("网关响应超过 %d 字节上限，已按失败处理，不保存截断结果", maxResponseBytes)
	}
	contentType := resp.Header.Get("Content-Type")
	textResponse := isTextResponse(contentType)
	var managedSecrets []string
	if !textResponse || method == http.MethodPost || sourcePrefix == "" {
		managedSecrets, _ = s.StoredSecrets()
	}
	secrets := extractHeaderSecrets(headers, managedSecrets...)
	variants := buildSecretVariants(secrets)
	result := Response{Status: resp.StatusCode, Headers: map[string]string{}}
	for name, values := range resp.Header {
		if isSensitiveHeaderName(name) || strings.EqualFold(name, "Set-Cookie") {
			continue
		}
		result.Headers[name] = redactTextSecrets(strings.Join(values, ","), variants)
	}
	if textResponse {
		result.Body, err = redactResponseText(string(data), contentType, secrets)
		if err != nil {
			return Response{}, err
		}
	} else {
		if containsSecretBytes(data, downloadSecretPatterns(secrets)) {
			if sourcePrefix != "" {
				return Response{}, fmt.Errorf("来源 %q 的非文本响应包含敏感凭据，已拦截", sourcePrefix)
			}
			return Response{}, errors.New("网关非文本响应包含敏感凭据，已拦截")
		}
		result.BodyBase64 = base64.StdEncoding.EncodeToString(data)
	}
	return result, nil
}

func isTextResponse(contentType string) bool {
	c := strings.ToLower(contentType)
	if c == "" {
		return true
	}
	return strings.Contains(c, "json") || strings.Contains(c, "text/") || strings.Contains(c, "xml") || strings.Contains(c, "urlencoded")
}
