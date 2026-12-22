package updateservice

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

var lanProxyTestHits atomic.Int32

func TestMain(m *testing.M) {
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		lanProxyTestHits.Add(1)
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

func TestDefaultClientBypassesProxyForLANAssets(t *testing.T) {
	pub := newPublisher(t)
	pkgURL := "http://192.168.1.7:3000/assets/v1.6.0/" + InstallerName("1.6.0")
	f := buildFixture(t, pub, releaseSpec{Version: "1.6.0", URL: pkgURL})
	for i := range f.releases {
		for j := range f.releases[i].Assets {
			asset := &f.releases[i].Assets[j]
			path := strings.TrimPrefix(asset.URL, f.base)
			switch asset.Name {
			case ManifestName:
				asset.URL = "http://LZXSVN.LOCAL:3000" + path
			default:
				asset.URL = "http://192.168.1.7:3000" + path
			}
		}
	}
	t.Setenv("KACHA_GITEA_URL", "")
	svc := New(Options{
		Current:   "1.5.0",
		Root:      t.TempDir(),
		PublicKey: pub.keyText(),
		Launch:    func(string, []string) error { return nil },
		Quit:      func() {},
	})
	transport, ok := svc.client.Transport.(*http.Transport)
	if !ok {
		transport = http.DefaultTransport.(*http.Transport).Clone()
		svc.client.Transport = transport
	}
	baseDial := transport.DialContext
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		host, _, splitErr := net.SplitHostPort(address)
		if splitErr == nil && (strings.EqualFold(host, "lzxsvn") || strings.EqualFold(host, "lzxsvn.local") || host == "192.168.1.7") {
			return baseDial(ctx, network, f.server.Listener.Addr().String())
		}
		return baseDial(ctx, network, address)
	}

	before := lanProxyTestHits.Load()
	svc.Check()
	snap := waitPhase(t, svc, PhaseReady)
	if snap.Phase != PhaseReady || strings.Contains(snap.Error, "列出发行返回 502") {
		t.Fatalf("Check snapshot = %+v, proxy hits delta = %d", snap, lanProxyTestHits.Load()-before)
	}
	if snap.Version != "1.6.0" || !snap.Verified {
		t.Fatalf("snapshot version=%q verified=%v", snap.Version, snap.Verified)
	}
	if delta := lanProxyTestHits.Load() - before; delta != 0 {
		t.Fatalf("fake proxy received %d update requests, want 0", delta)
	}
}

func TestDefaultClientKeepsEnvironmentProxyForPublicGiteaBase(t *testing.T) {
	pub := newPublisher(t)
	for _, base := range []string{"", "http://203.0.113.10:3000"} {
		if base == "" {
			t.Setenv("KACHA_GITEA_URL", "http://gitea.example.com:3000")
		} else {
			t.Setenv("KACHA_GITEA_URL", "")
		}
		svc := New(Options{PublicKey: pub.keyText(), BaseURL: base})
		before := lanProxyTestHits.Load()
		_, err := svc.fetchReleases()
		if err == nil || !strings.Contains(err.Error(), "列出发行返回 502") {
			t.Fatalf("base %q fetchReleases err = %v, want proxy 502", base, err)
		}
		if delta := lanProxyTestHits.Load() - before; delta != 1 {
			t.Fatalf("base %q fake proxy hits delta = %d, want 1", base, delta)
		}
	}
}

type staticReleaseTransport struct {
	called atomic.Int32
}

func (s *staticReleaseTransport) RoundTrip(req *http.Request) (*http.Response, error) {
	s.called.Add(1)
	return &http.Response{
		StatusCode: http.StatusOK,
		Header:     http.Header{"Content-Type": []string{"application/json"}},
		Body:       io.NopCloser(strings.NewReader("[]")),
		Request:    req,
	}, nil
}

func TestExplicitUpdateHTTPClientIsUsedUnchanged(t *testing.T) {
	transport := &staticReleaseTransport{}
	custom := &http.Client{Transport: transport}
	svc := New(Options{PublicKey: newPublisher(t).keyText(), Client: custom})
	if _, err := svc.fetchReleases(); err != nil {
		t.Fatal(err)
	}
	if svc.client != custom || transport.called.Load() != 1 {
		t.Fatalf("injected client replaced or unused: same=%v calls=%d", svc.client == custom, transport.called.Load())
	}
}
