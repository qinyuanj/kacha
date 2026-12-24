package httpclienttest

import (
	"context"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const helperEnv = "HTTPCLIENT_PROXY_TEST_HELPER"

// HelperEnvName 供子进程辅助测试跳过再次启动假代理（保留父进程原样传入的环境变量）。
const HelperEnvName = helperEnv

var proxyHits atomic.Int32

// proxyEnvKeys 是 RunMain 会替换的环境代理变量；工具链子进程需还原为测试前的真实环境值。
var proxyEnvKeys = []string{"HTTP_PROXY", "http_proxy", "HTTPS_PROXY", "https_proxy", "NO_PROXY", "no_proxy"}

var (
	originalProxyOnce sync.Once
	originalProxyEnv  map[string]string
	originalProxySet  map[string]bool
)

func captureOriginalProxyEnv() {
	originalProxyOnce.Do(func() {
		originalProxyEnv = map[string]string{}
		originalProxySet = map[string]bool{}
		for _, key := range proxyEnvKeys {
			if v, ok := os.LookupEnv(key); ok {
				originalProxyEnv[key] = v
				originalProxySet[key] = true
			}
		}
	})
}

// ToolchainEnv 返回给 go build / go tool 等外部工具链调用的环境：
// 把 RunMain 注入的假代理环境变量还原为测试进程启动前的原值（原本未设置的变量则移除），
// 避免拉取模块的工具链子进程被导流到 502 假代理；测试进程自身的代理测试不受影响。
func ToolchainEnv(env []string) []string {
	captureOriginalProxyEnv()
	return restoreProxyEnv(env, originalProxyEnv, originalProxySet)
}

func restoreProxyEnv(env []string, orig map[string]string, set map[string]bool) []string {
	out := make([]string, 0, len(env)+len(proxyEnvKeys))
	for _, kv := range env {
		key := strings.SplitN(kv, "=", 2)[0]
		upper := strings.ToUpper(key)
		if upper == "HTTP_PROXY" || upper == "HTTPS_PROXY" || upper == "NO_PROXY" {
			continue
		}
		out = append(out, kv)
	}
	for _, key := range proxyEnvKeys {
		if set[key] {
			out = append(out, key+"="+orig[key])
		}
	}
	return out
}

func RunMain(m *testing.M) int {
	captureOriginalProxyEnv()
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
