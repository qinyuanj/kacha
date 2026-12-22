package gateway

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

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/httpclient"
)

var gatewayProxyHits atomic.Int32

func TestMain(m *testing.M) {
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gatewayProxyHits.Add(1)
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

func lanDialTransport(targetAddr string) *http.Transport {
	transport := httpclient.NewTransport()
	baseDial := transport.DialContext
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		host, _, splitErr := net.SplitHostPort(address)
		if splitErr == nil && (strings.EqualFold(host, "lzxsvn") || host == "192.168.1.7") {
			return baseDial(ctx, network, targetAddr)
		}
		if splitErr == nil && host != "127.0.0.1" {
			return nil, fmt.Errorf("unexpected direct dial to %s", address)
		}
		return baseDial(ctx, network, address)
	}
	return transport
}

func TestGatewayRequestAndDownloadBypassFakeProxyForLAN(t *testing.T) {
	target := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/video.mp4" {
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(mp4Header())
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer target.Close()

	root := t.TempDir()
	svc := NewFollowing(dataroot.NewRoots(root))
	svc.transport = lanDialTransport(target.Listener.Addr().String())

	before := gatewayProxyHits.Load()
	resp, err := svc.Request("http://lzxsvn:3001/v1/models", http.MethodGet, map[string]string{"Authorization": "Bearer tok"}, "")
	if err != nil || resp.Status != http.StatusOK || resp.Body != `{"ok":true}` {
		t.Fatalf("Request = %+v, err = %v, proxy hits delta = %d", resp, err, gatewayProxyHits.Load()-before)
	}

	out := svc.DownloadToFile(DownloadRequest{
		URL:        "http://192.168.1.7:3001/video.mp4",
		TargetPath: taskTarget(root, "lan.mp4"),
		Headers:    map[string]string{"Authorization": "Bearer tok"},
	})
	if !out.OK || out.Bytes != int64(len(mp4Header())) {
		t.Fatalf("DownloadToFile = %+v, proxy hits delta = %d", out, gatewayProxyHits.Load()-before)
	}
	if delta := gatewayProxyHits.Load() - before; delta != 0 {
		t.Fatalf("fake proxy received %d gateway requests, want 0", delta)
	}
}

func TestGatewayRequestKeepsProxyForPublicAddress(t *testing.T) {
	svc := NewFollowing(dataroot.NewRoots(t.TempDir()))
	before := gatewayProxyHits.Load()
	resp, err := svc.Request("http://203.0.113.10:3001/v1/models", http.MethodGet, nil, "")
	if err != nil || resp.Status != http.StatusBadGateway {
		t.Fatalf("public Request = %+v, err = %v, want proxy 502", resp, err)
	}
	if delta := gatewayProxyHits.Load() - before; delta != 1 {
		t.Fatalf("fake proxy hits delta = %d, want 1", delta)
	}
}
