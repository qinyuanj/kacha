package httpclient_test

import (
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"

	"github.com/qinyuanj/kacha/desktop/internal/httpclient"
	"github.com/qinyuanj/kacha/desktop/internal/httpclient/httpclienttest"
)

func TestMain(m *testing.M) {
	os.Exit(httpclienttest.RunMain(m))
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
	client := httpclient.NewClient(5 * time.Second)
	transport, ok := client.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("Transport = %T, want *http.Transport", client.Transport)
	}
	transport.DialContext = httpclienttest.DialTo(target.Listener.Addr().String(), "lzxsvn", "192.168.1.7")

	before := httpclienttest.ProxyHits()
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
	if lanIPResp.StatusCode != http.StatusOK || httpclienttest.ProxyHits() != before {
		t.Fatalf("LAN IP status = %d, fake proxy hits delta = %d", lanIPResp.StatusCode, httpclienttest.ProxyHits()-before)
	}

	publicResp, err := client.Get("http://example.com/releases")
	if err != nil {
		t.Fatalf("public GET via proxy returned transport error: %v", err)
	}
	publicResp.Body.Close()
	if publicResp.StatusCode != http.StatusBadGateway || httpclienttest.ProxyHits() != before+1 {
		t.Fatalf("public status = %d, fake proxy hits delta = %d, want 502 and 1", publicResp.StatusCode, httpclienttest.ProxyHits()-before)
	}
}

func TestProxyPreservesNoProxyAndHTTPSProxy(t *testing.T) {
	cmd := exec.Command(os.Args[0], "-test.run=^TestProxyEnvironmentHelper$")
	for _, entry := range os.Environ() {
		key, _, _ := strings.Cut(entry, "=")
		upper := strings.ToUpper(key)
		if upper == "HTTP_PROXY" || upper == "HTTPS_PROXY" || upper == "NO_PROXY" || upper == "REQUEST_METHOD" || strings.HasPrefix(upper, "HTTPCLIENT_PROXY_TEST_HELPER") {
			continue
		}
		cmd.Env = append(cmd.Env, entry)
	}
	cmd.Env = append(cmd.Env,
		"HTTPCLIENT_PROXY_TEST_HELPER=1",
		"HTTP_PROXY=http://127.0.0.1:4101", "http_proxy=http://127.0.0.1:4101",
		"HTTPS_PROXY=http://127.0.0.1:4102", "https_proxy=http://127.0.0.1:4102",
		"NO_PROXY=excluded.example", "no_proxy=excluded.example",
	)
	if output, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("proxy environment helper failed: %v\n%s", err, output)
	}
}

func TestProxyEnvironmentHelper(t *testing.T) {
	if os.Getenv("HTTPCLIENT_PROXY_TEST_HELPER") != "1" {
		t.Skip("helper process only")
	}
	for _, tc := range []struct {
		rawURL  string
		proxyTo string
	}{
		{"http://other.example/api", "http://127.0.0.1:4101"},
		{"https://other.example/api", "http://127.0.0.1:4102"},
		{"http://excluded.example/api", ""},
		{"https://excluded.example/api", ""},
		{"http://lzxsvn:3000/api", ""},
	} {
		req, err := http.NewRequest(http.MethodGet, tc.rawURL, nil)
		if err != nil {
			t.Fatal(err)
		}
		proxy, err := httpclient.Proxy(req)
		if err != nil {
			t.Fatalf("Proxy(%s): %v", tc.rawURL, err)
		}
		got := ""
		if proxy != nil {
			got = proxy.String()
		}
		if got != tc.proxyTo {
			t.Errorf("Proxy(%s) = %q, want %q", tc.rawURL, got, tc.proxyTo)
		}
	}
}
