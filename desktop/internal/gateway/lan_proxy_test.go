package gateway

import (
	"net/http"
	"net/http/httptest"
	"os"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/httpclient/httpclienttest"
)

func TestMain(m *testing.M) {
	os.Exit(httpclienttest.RunMain(m))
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
	svc.dialContext = httpclienttest.DialTo(target.Listener.Addr().String(), "lzxsvn", "192.168.1.7")

	before := httpclienttest.ProxyHits()
	resp, err := svc.Request("http://lzxsvn:3001/v1/models", http.MethodGet, map[string]string{"Authorization": "Bearer tok"}, "")
	if err != nil || resp.Status != http.StatusOK || resp.Body != `{"ok":true}` {
		t.Fatalf("Request = %+v, err = %v, proxy hits delta = %d", resp, err, httpclienttest.ProxyHits()-before)
	}

	out := svc.DownloadToFile(DownloadRequest{
		URL:        "http://192.168.1.7:3001/video.mp4",
		TargetPath: taskTarget(root, "lan.mp4"),
		Headers:    map[string]string{"Authorization": "Bearer tok"},
	})
	if !out.OK || out.Bytes != int64(len(mp4Header())) {
		t.Fatalf("DownloadToFile = %+v, proxy hits delta = %d", out, httpclienttest.ProxyHits()-before)
	}
	if delta := httpclienttest.ProxyHits() - before; delta != 0 {
		t.Fatalf("fake proxy received %d gateway requests, want 0", delta)
	}
}

func TestGatewayRequestKeepsProxyForPublicAddress(t *testing.T) {
	svc := NewFollowing(dataroot.NewRoots(t.TempDir()))
	svc.dialContext = httpclienttest.DialTo("127.0.0.1:1", "lzxsvn")
	before := httpclienttest.ProxyHits()
	resp, err := svc.Request("http://203.0.113.10:3001/v1/models", http.MethodGet, nil, "")
	if err != nil || resp.Status != http.StatusBadGateway {
		t.Fatalf("public Request = %+v, err = %v, want proxy 502", resp, err)
	}
	if delta := httpclienttest.ProxyHits() - before; delta != 1 {
		t.Fatalf("fake proxy hits delta = %d, want 1", delta)
	}
}
