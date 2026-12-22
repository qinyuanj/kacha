package httpclienttest

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

const helperEnv = "HTTPCLIENT_PROXY_TEST_HELPER"

var proxyHits atomic.Int32

func RunMain(m *testing.M) int {
	if os.Getenv(helperEnv) == "1" {
		return m.Run()
	}
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		proxyHits.Add(1)
		http.Error(w, "proxy blocked", http.StatusBadGateway)
	}))
	for _, key := range []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy"} {
		_ = os.Setenv(key, proxy.URL)
	}
	for _, key := range []string{"NO_PROXY", "no_proxy"} {
		_ = os.Setenv(key, "")
	}
	_ = os.Unsetenv("REQUEST_METHOD")
	code := m.Run()
	proxy.Close()
	return code
}

func ProxyHits() int32 {
	return proxyHits.Load()
}

func DialTo(targetAddr string, hosts ...string) func(context.Context, string, string) (net.Conn, error) {
	allowed := make(map[string]bool, len(hosts))
	for _, host := range hosts {
		allowed[strings.ToLower(host)] = true
	}
	dialer := &net.Dialer{Timeout: 5 * time.Second}
	return func(ctx context.Context, network, address string) (net.Conn, error) {
		host, _, err := net.SplitHostPort(address)
		if err == nil {
			if allowed[strings.ToLower(host)] {
				return dialer.DialContext(ctx, network, targetAddr)
			}
			if host == "127.0.0.1" || host == "::1" {
				return dialer.DialContext(ctx, network, address)
			}
		}
		return nil, fmt.Errorf("unexpected direct dial to %s", address)
	}
}
