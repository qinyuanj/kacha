package updateservice

import (
	"io"
	"net/http"
	"os"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/httpclient/httpclienttest"
)

func TestMain(m *testing.M) {
	os.Exit(httpclienttest.RunMain(m))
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
	transport.DialContext = httpclienttest.DialTo(f.server.Listener.Addr().String(), "lzxsvn", "lzxsvn.local", "192.168.1.7")
	seenHosts := map[string]int{}
	baseRoundTrip := svc.client.Transport.RoundTrip
	svc.client.Transport = roundTripFunc(func(req *http.Request) (*http.Response, error) {
		seenHosts[strings.ToLower(req.URL.Host)]++
		return baseRoundTrip(req)
	})

	before := httpclienttest.ProxyHits()
	svc.Check()
	snap := waitPhase(t, svc, PhaseReady)
	if snap.Phase != PhaseReady || httpclienttest.ProxyHits() != before {
		t.Fatalf("Check snapshot = %+v, proxy hits delta = %d", snap, httpclienttest.ProxyHits()-before)
	}
	if seenHosts["lzxsvn:3000"] != 1 || seenHosts["lzxsvn.local:3000"] == 0 || seenHosts["192.168.1.7:3000"] != 2 {
		t.Fatalf("LAN target requests by host = %v, want release=1 manifest>=1 installer+sig=2", seenHosts)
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
		transport, ok := svc.client.Transport.(*http.Transport)
		if !ok {
			transport = http.DefaultTransport.(*http.Transport).Clone()
			svc.client.Transport = transport
		}
		transport.DialContext = httpclienttest.DialTo("127.0.0.1:1", "lzxsvn")
		before := httpclienttest.ProxyHits()
		_, err := svc.fetchReleases()
		if err == nil {
			t.Fatalf("base %q fetchReleases err = %v, want proxy 502", base, err)
		}
		if delta := httpclienttest.ProxyHits() - before; delta != 1 {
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
