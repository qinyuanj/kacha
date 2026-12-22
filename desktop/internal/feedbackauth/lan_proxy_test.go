package feedbackauth

import (
	"context"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
)

var authProxyHits atomic.Int32

func TestMain(m *testing.M) {
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authProxyHits.Add(1)
		http.Error(w, "proxy blocked", http.StatusBadGateway)
	}))
	for _, key := range []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"} {
		_ = os.Setenv(key, proxy.URL)
	}
	for _, key := range []string{"NO_PROXY", "no_proxy"} {
		_ = os.Setenv(key, "")
	}
	code := m.Run()
	proxy.Close()
	os.Exit(code)
}

func TestDefaultTokenExchangeBypassesProxyForDefaultGitea(t *testing.T) {
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/login/oauth/access_token" || r.ParseForm() != nil || r.FormValue("code") != "code-lan" {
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
	baseDial := transport.DialContext
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		host, _, splitErr := net.SplitHostPort(address)
		if splitErr == nil && strings.EqualFold(host, "lzxsvn") {
			return baseDial(ctx, network, gitea.Listener.Addr().String())
		}
		return baseDial(ctx, network, address)
	}

	before := authProxyHits.Load()
	token, err := svc.exchange("code-lan", "verifier-lan")
	if err != nil || token != "tok-lan-direct" {
		t.Fatalf("exchange token=%q err=%v, proxy hits delta=%d", token, err, authProxyHits.Load()-before)
	}
	if delta := authProxyHits.Load() - before; delta != 0 {
		t.Fatalf("fake proxy received %d token requests, want 0", delta)
	}
}

func TestDefaultTokenExchangeKeepsProxyForPublicGitea(t *testing.T) {
	svc := New(Config{GiteaBase: "http://203.0.113.10:3000"})
	before := authProxyHits.Load()
	if _, err := svc.exchange("code", "verifier"); err == nil {
		t.Fatal("public token exchange unexpectedly succeeded")
	}
	if delta := authProxyHits.Load() - before; delta != 1 {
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
