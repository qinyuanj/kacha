package gateway

import (
	"encoding/base64"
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
	var reader io.Reader
	if body != "" {
		reader = strings.NewReader(body)
	}
	req, err := http.NewRequest(method, url, reader)
	if err != nil {
		return Response{}, fmt.Errorf("网关请求无效：%s", redact(err.Error(), headers))
	}
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	client := s.newHTTPClient(timeoutFor(method, url))
	resp, err := client.Do(req)
	if err != nil {
		return Response{}, fmt.Errorf("无法连接网关：%s", redact(err.Error(), headers))
	}
	defer resp.Body.Close()
	data, err := io.ReadAll(io.LimitReader(resp.Body, maxResponseBytes+1))
	if err != nil {
		return Response{}, fmt.Errorf("读取网关响应失败：%s", redact(err.Error(), headers))
	}
	if len(data) > maxResponseBytes {
		return Response{}, fmt.Errorf("网关响应超过 %d 字节上限，已按失败处理，不保存截断结果", maxResponseBytes)
	}
	result := Response{Status: resp.StatusCode, Headers: map[string]string{}}
	for name, values := range resp.Header {
		result.Headers[name] = strings.Join(values, ",")
	}
	if isTextResponse(result.Headers["Content-Type"]) {
		result.Body = redact(string(data), headers)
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

func redact(text string, headers map[string]string) string {
	for name, value := range headers {
		if !strings.EqualFold(name, "Authorization") {
			continue
		}
		token := strings.TrimSpace(strings.TrimPrefix(strings.TrimSpace(value), "Bearer"))
		if token != "" {
			text = strings.ReplaceAll(text, token, "[REDACTED]")
		}
	}
	return text
}
