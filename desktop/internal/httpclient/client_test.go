package httpclient_test

import (
	"encoding/json"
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

const proxyChildPrintEnv = "KACHA_TEST_PRINT_PROXY_ENV_JSON"

func TestMain(m *testing.M) {
	os.Exit(httpclienttest.RunMain(m))
}

func TestToolchainEnvRestoresOriginalProxyWhileClientUsesFakeProxy(t *testing.T) {
	type entry struct {
		Value   string `json:"value"`
		Present bool   `json:"present"`
	}
	// 若子测试自身是打印代理环境变量的子进程：输出全部 6 个代理键的实际 LookupEnv 结果（精确值与存在性）。
	if os.Getenv(proxyChildPrintEnv) == "1" {
		out := map[string]entry{}
		for _, k := range []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"} {
			v, ok := os.LookupEnv(k)
			out[k] = entry{Value: v, Present: ok}
		}
		b, _ := json.Marshal(out)
		_, _ = os.Stdout.Write(b)
		os.Exit(0)
	}

	fakeProxy := os.Getenv("HTTP_PROXY")
	if fakeProxy == "" {
		t.Fatal("RunMain 应已把测试进程的 HTTP_PROXY 指向本地假代理")
	}

	// 先证明：不经过 ToolchainEnv 的子进程确实会继承假代理（排除本测试因原环境恰好等于假代理而恒真）。
	rawCmd := exec.Command(os.Args[0], "-test.run=TestToolchainEnvRestoresOriginalProxyWhileClientUsesFakeProxy")
	rawCmd.Env = append(os.Environ(), proxyChildPrintEnv+"=1", httpclienttest.HelperEnvName+"=1")
	rawOut, rawErr := rawCmd.Output()
	if rawErr != nil {
		t.Fatalf("运行未还原探针失败：%v", rawErr)
	}
	var rawMap map[string]entry
	if err := json.Unmarshal(rawOut, &rawMap); err != nil {
		t.Fatal(err)
	}
	if !rawMap["HTTP_PROXY"].Present || rawMap["HTTP_PROXY"].Value != fakeProxy {
		t.Fatalf("未还原的子进程应继承假代理 %q，实际 %+v", fakeProxy, rawMap["HTTP_PROXY"])
	}

	childEnv := httpclienttest.ToolchainEnv(os.Environ())
	cmd := exec.Command(os.Args[0], "-test.run=TestToolchainEnvRestoresOriginalProxyWhileClientUsesFakeProxy")
	cmd.Env = append(childEnv, proxyChildPrintEnv+"=1", httpclienttest.HelperEnvName+"=1")
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("运行环境探针子进程失败：%v", err)
	}
	var gotMap map[string]entry
	if err := json.Unmarshal(out, &gotMap); err != nil {
		t.Fatal(err)
	}
	for _, k := range []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"} {
		expectedVal := ""
		expectedPresent := false
		for _, kv := range childEnv {
			kk, vv, _ := strings.Cut(kv, "=")
			if kk == k {
				expectedVal, expectedPresent = vv, true
			}
		}
		got := gotMap[k]
		if got.Present != expectedPresent || (expectedPresent && got.Value != expectedVal) {
			t.Fatalf("键 %s 未精确还原：got=(%q, present=%v)，want=(%q, present=%v)", k, got.Value, got.Present, expectedVal, expectedPresent)
		}
		if got.Present && got.Value == fakeProxy {
			t.Fatalf("工具链子进程键 %s 仍拿到了 TestMain 注入的假代理 %q", k, fakeProxy)
		}
	}

	// 同时验证测试进程内的被测客户端公网请求仍命中假代理（LAN/公网代理测试未被关闭或绕过）。
	client := httpclient.NewClient(time.Second)
	req, err := http.NewRequest(http.MethodGet, "http://203.0.113.10:3000/proxy-check", nil)
	if err != nil {
		t.Fatal(err)
	}
	before := httpclienttest.ProxyHits()
	resp, err := client.Do(req)
	if err == nil {
		_ = resp.Body.Close()
	}
	if delta := httpclienttest.ProxyHits() - before; delta != 1 {
		t.Fatalf("被测客户端公网请求应命中假代理 +1 次，实际 delta=%d (err=%v)", delta, err)
	}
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
