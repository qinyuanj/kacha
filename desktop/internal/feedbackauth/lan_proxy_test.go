package feedbackauth

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/httpclient/httpclienttest"
)

func TestMain(m *testing.M) {
	os.Exit(httpclienttest.RunMain(m))
}

func TestDefaultTokenExchangeBypassesProxyForDefaultGitea(t *testing.T) {
	// 独立契约字面量：OAuth token 端点路径来自 Gitea OAuth 接口约定。
	tokenPath := "/login/oauth/access_token"
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != tokenPath || r.ParseForm() != nil || r.FormValue("code") != "code-lan" {
			http.Error(w, "bad exchange", http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"access_token":"tok-lan-direct"}`)
	}))
	defer gitea.Close()

	svc := New(Config{})
	transport, ok := svc.cfg.HTTPClient.Transport.(*http.Transport)
	if !ok {
		transport = http.DefaultTransport.(*http.Transport).Clone()
		svc.cfg.HTTPClient.Transport = transport
	}
	transport.DialContext = httpclienttest.DialTo(gitea.Listener.Addr().String(), "lzxsvn")

	before := httpclienttest.ProxyHits()
	token, err := svc.exchange("code-lan", "verifier-lan")
	if err != nil || token != "tok-lan-direct" {
		t.Fatalf("exchange token=%q err=%v, proxy hits delta=%d", token, err, httpclienttest.ProxyHits()-before)
	}
	if delta := httpclienttest.ProxyHits() - before; delta != 0 {
		t.Fatalf("fake proxy received %d token requests, want 0", delta)
	}
}

func TestDefaultTokenExchangeKeepsProxyForPublicGitea(t *testing.T) {
	svc := New(Config{GiteaBase: "http://203.0.113.10:3000"})
	transport, ok := svc.cfg.HTTPClient.Transport.(*http.Transport)
	if !ok {
		transport = http.DefaultTransport.(*http.Transport).Clone()
		svc.cfg.HTTPClient.Transport = transport
	}
	transport.DialContext = httpclienttest.DialTo("127.0.0.1:1", "lzxsvn")
	before := httpclienttest.ProxyHits()
	if _, err := svc.exchange("code", "verifier"); err == nil {
		t.Fatal("public token exchange unexpectedly succeeded")
	}
	if delta := httpclienttest.ProxyHits() - before; delta != 1 {
		t.Fatalf("fake proxy hits delta = %d, want 1", delta)
	}
}

type authRoundTripFunc func(*http.Request) (*http.Response, error)

func (f authRoundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func TestExplicitAuthHTTPClientIsUsedUnchanged(t *testing.T) {
	calls := 0
	custom := &http.Client{Transport: authRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		calls++
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(`{"access_token":"tok-custom"}`)),
			Request:    req,
		}, nil
	})}
	svc := New(Config{HTTPClient: custom})
	token, err := svc.exchange("code", "verifier")
	if err != nil || token != "tok-custom" || calls != 1 || svc.cfg.HTTPClient != custom {
		t.Fatalf("token=%q err=%v calls=%d unchanged=%v", token, err, calls, svc.cfg.HTTPClient == custom)
	}
}
