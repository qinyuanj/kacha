package gateway

import (
	"encoding/base64"
	"errors"
	"fmt"
	"io"
	"net/http"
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

func (s *Service) Request(url string, method string, headers map[string]string, body string) (Response, error) {
	return s.requestWithHeaders(url, method, headers, body)
}

func (s *Service) requestWithHeaders(url string, method string, headers map[string]string, body string) (Response, error) {
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		return Response{}, fmt.Errorf("网关请求无效：%s", redactSensitive(err.Error(), headers))
	}
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	client := s.newHTTPClient(timeoutFor(method, url))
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
		return Response{}, fmt.Errorf("无法连接网关：%s", redactSensitive(err.Error(), headers))
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return Response{}, fmt.Errorf("读取网关响应失败：%s", redactSensitive(err.Error(), headers))
	}
	if len(data) > maxResponseBytes {
		return Response{}, fmt.Errorf("网关响应超过 %d 字节上限，已按失败处理，不保存截断结果", maxResponseBytes)
	}
	contentType := resp.Header.Get("Content-Type")
	if !isTextResponse(contentType) && containsHeaderSecretBytes(data, headers) {
		return Response{}, errors.New("网关非文本响应包含敏感凭据，已拦截")
	}
	result := Response{Status: resp.StatusCode, Headers: map[string]string{}}
	for name, values := range resp.Header {
		if isSensitiveHeaderName(name) || strings.EqualFold(name, "Set-Cookie") {
			continue
		}
		result.Headers[name] = redactHeaderSecrets(strings.Join(values, ","), headers)
	}
	if isTextResponse(contentType) {
		result.Body = redactHeaderSecrets(string(data), headers)
	} else {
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
