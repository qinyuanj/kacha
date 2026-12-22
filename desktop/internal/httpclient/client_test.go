package httpclient_test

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
	"time"

	"github.com/qinyuanj/kacha/desktop/internal/httpclient"
)

var proxyHits atomic.Int32

func TestMain(m *testing.M) {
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
	code := m.Run()
	proxy.Close()
	os.Exit(code)
}

func TestProxyRoutesOnlyLANTargetsDirect(t *testing.T) {
	for _, rawURL := range []string{
		"http://lzxsvn:3000/api",
		"http://LZXSVN.LOCAL:3000/api",
		"http://printer.local/api",
		"http://build-host/api",
		"http://10.1.2.3/api",
		"http://172.16.0.1/api",
		"http://172.31.255.254/api",
		"http://192.168.1.7:3000/api",
		"http://127.0.0.1:8080/api",
		"http://169.254.10.20/api",
		"http://[::1]:8080/api",
		"http://[fe80::1]:8080/api",
		"http://[fc00::1234]/api",
		"http://[fd12::1]/api",
	} {
		req, err := http.NewRequest(http.MethodGet, rawURL, nil)
		if err != nil {
			t.Fatal(err)
		}
		proxy, err := httpclient.Proxy(req)
		if err != nil || proxy != nil {
			t.Fatalf("Proxy(%s) = %v, %v; want direct", rawURL, proxy, err)
		}
	}

	for _, rawURL := range []string{
		"http://gitea.example.com/api",
		"http://lzxsvn.example.com/api",
		"http://8.8.8.8/api",
		"http://11.0.0.1/api",
		"http://172.15.0.1/api",
		"http://172.32.0.1/api",
		"http://192.169.0.1/api",
		"http://[2001:db8::1]/api",
	} {
		req, err := http.NewRequest(http.MethodGet, rawURL, nil)
		if err != nil {
			t.Fatal(err)
		}
		proxy, err := httpclient.Proxy(req)
		if err != nil || proxy == nil {
			t.Fatalf("Proxy(%s) = %v, %v; want environment proxy", rawURL, proxy, err)
		}
	}
}

func TestDefaultTransportBypassesFakeProxyForLANAndUsesItForPublic(t *testing.T) {
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = io.WriteString(w, "lan-ok")
	}))
	defer target.Close()
	_, targetAddr, err := net.SplitHostPort(target.Listener.Addr().String())
	if err != nil {
		t.Fatal(err)
	}

	client := httpclient.NewClient(5 * time.Second)
	transport, ok := client.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("Transport = %T, want *http.Transport", client.Transport)
	}
	baseDial := transport.DialContext
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		host, _, splitErr := net.SplitHostPort(address)
		if splitErr == nil && (strings.EqualFold(host, "lzxsvn") || host == "192.168.1.7") {
			return baseDial(ctx, network, net.JoinHostPort("127.0.0.1", targetAddr))
		}
		return baseDial(ctx, network, address)
	}

	before := proxyHits.Load()
	resp, err := client.Get("http://lzxsvn:3000/releases")
	if err != nil {
		t.Fatalf("LAN GET failed: %v", err)
	}
	body, _ := io.ReadAll(resp.Body)
	resp.Body.Close()
	if resp.StatusCode != http.StatusOK || string(body) != "lan-ok" {
		t.Fatalf("LAN GET status = %d body = %q", resp.StatusCode, body)
	}

	lanIPResp, err := client.Get("http://192.168.1.7:3000/releases")
	if err != nil {
		t.Fatalf("LAN IP GET failed: %v", err)
	}
	lanIPResp.Body.Close()
	if lanIPResp.StatusCode != http.StatusOK || proxyHits.Load() != before {
		t.Fatalf("LAN IP status = %d, fake proxy hits delta = %d", lanIPResp.StatusCode, proxyHits.Load()-before)
	}

	publicResp, err := client.Get("http://example.com/releases")
	if err != nil {
		t.Fatalf("public GET via proxy returned transport error: %v", err)
	}
	publicResp.Body.Close()
	if publicResp.StatusCode != http.StatusBadGateway || proxyHits.Load() != before+1 {
		t.Fatalf("public status = %d, fake proxy hits delta = %d, want 502 and 1", publicResp.StatusCode, proxyHits.Load()-before)
	}
}
