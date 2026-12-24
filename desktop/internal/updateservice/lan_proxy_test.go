package updateservice

import (
	"context"
	"io"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/httpclient/httpclienttest"
)

func TestMain(m *testing.M) {
	code := httpclienttest.RunMain(m)
	cleanupRealProbeSharedDir()
	os.Exit(code)
}

// 默认 client 走桌面 httpclient 局域网直连：内网 Gitea（无点主机名或局域网 IP）的清单与归档都不走系统代理。
func TestDefaultClientBypassesProxyForLANAssets(t *testing.T) {
	key := newTestKey(t)
	archive := makeTarGz(t, map[string][]byte{"app.txt": []byte("lan-update")})
	fx := newGiteaFixture(t, "1.6.0", archive, key.signArchive(archive, "1.6.0"))

	t.Setenv("KACHA_GITEA_URL", "")
	b := newTestBackend("1.5.0", key.pub)
	svc := New(Options{
		Current: "1.5.0", Root: t.TempDir(), BaseURL: "http://lzxsvn:3000",
		PublicKey: key.keyText(), Backend: b,
	})
	transport, ok := svc.client.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("默认 client.Transport = %T，want *http.Transport", svc.client.Transport)
	}
	transport.DialContext = httpclienttest.DialTo(fx.server.Listener.Addr().String(), "lzxsvn", "lzxsvn.local")

	seen := make([]string, 0, 2)
	baseRT := transport.RoundTrip
	svc.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
		seen = append(seen, req.URL.Host+req.URL.Path)
		return baseRT(req)
	})

	before := httpclienttest.ProxyHits()
	svc.Check()
	snap := waitPhase(t, svc, PhaseReady)
	if snap.Phase != PhaseReady {
		t.Fatalf("局域网直连下载应到 ready：%+v", snap)
	}
	if delta := httpclienttest.ProxyHits() - before; delta != 0 {
		t.Fatalf("局域网请求不得命中系统代理，proxy hits delta = %d", delta)
	}
	if len(seen) != 2 ||
		seen[0] != "lzxsvn:3000"+testLatestManifestPath ||
		seen[1] != "lzxsvn:3000/qinyuanj/kacha-cd/releases/download/v1.6.0/kacha-1.6.0-windows-amd64.tar.gz" {
		t.Fatalf("局域网请求目标与路径不符：%v", seen)
	}
}

// 公网或非局域网 Gitea 基址仍遵循环境代理（不被直连绕过静默漏走）。
func TestDefaultClientKeepsEnvironmentProxyForPublicGiteaBase(t *testing.T) {
	key := newTestKey(t)
	for _, base := range []string{"http://gitea.example.com:3000", "http://203.0.113.10:3000"} {
		src := newGiteaSource(base, New(Options{PublicKey: key.keyText()}).client)
		before := httpclienttest.ProxyHits()
		rc, err := src.Manifest(context.Background(), false)
		if rc != nil {
			_ = rc.Close()
		}
		if err == nil {
			t.Fatalf("非局域网 base %q 在假代理拒绝时必须返回错误", base)
		}
		if delta := httpclienttest.ProxyHits() - before; delta != 1 {
			t.Fatalf("非局域网 base %q 应走一次环境代理（假代理命中 +1），实际 +%d", base, delta)
		}
	}
}

func TestExplicitUpdateHTTPClientIsUsedUnchanged(t *testing.T) {
	key := newTestKey(t)
	var calls atomic.Int32
	transport := roundTripFunc(func(req *http.Request) (*http.Response, error) {
		calls.Add(1)
		if strings.HasSuffix(req.URL.Path, "update-windows-amd64.json") {
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(`{"version":"1.5.0","url":"https://updates.kacha.invalid/updates/kacha-1.5.0-windows-amd64.tar.gz","size":4,"signature2":"AA"}`)),
				Request:    req,
			}, nil
		}
		return &http.Response{StatusCode: http.StatusNotFound, Body: io.NopCloser(strings.NewReader("")), Request: req}, nil
	})
	custom := &http.Client{Transport: transport}
	svc := New(Options{PublicKey: key.keyText(), Client: custom, BaseURL: "http://lzxsvn:3000", Backend: newTestBackend("1.5.0", key.pub)})
	svc.Check()
	waitPhase(t, svc, PhaseUpToDate)
	if svc.client != custom || calls.Load() != 1 {
		t.Fatalf("注入的 http.Client 应原样使用：same=%v calls=%d", svc.client == custom, calls.Load())
	}
}
