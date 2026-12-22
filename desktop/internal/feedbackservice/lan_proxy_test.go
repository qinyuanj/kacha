package feedbackservice

import (
	"context"
	"encoding/json"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"os"
	"strings"
	"sync/atomic"
	"testing"
)

var feedbackProxyHits atomic.Int32

func TestMain(m *testing.M) {
	proxy := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		feedbackProxyHits.Add(1)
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

func TestDefaultGiteaClientBypassesProxyForIssueAndAttachments(t *testing.T) {
	var labels, created, uploads, patched int
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if !strings.HasPrefix(r.URL.Path, "/api/v1/repos/qinyuanj/kacha-feedback") {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch {
		case strings.Contains(r.URL.Path, "/labels"):
			labels++
			_, _ = w.Write([]byte(`[]`))
		case strings.HasSuffix(r.URL.Path, "/issues") && r.Method == http.MethodPost:
			created++
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{"number": 9, "html_url": "http://lzxsvn:3000/qinyuanj/kacha-feedback/issues/9"})
		case strings.Contains(r.URL.Path, "/assets"):
			uploads++
			w.WriteHeader(http.StatusCreated)
			_ = json.NewEncoder(w).Encode(map[string]any{"browser_download_url": "http://lzxsvn:3000/assets/1"})
		case strings.Contains(r.URL.Path, "/issues/9") && r.Method == http.MethodPatch:
			patched++
			_, _ = w.Write([]byte(`{}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer gitea.Close()

	svc := New(Config{Auth: &stubAuth{token: "tok-lan"}})
	transport, ok := svc.client.Transport.(*http.Transport)
	if !ok {
		transport = http.DefaultTransport.(*http.Transport).Clone()
		svc.client.Transport = transport
	}
	baseDial := transport.DialContext
	transport.DialContext = func(ctx context.Context, network, address string) (net.Conn, error) {
		host, _, splitErr := net.SplitHostPort(address)
		if splitErr == nil && strings.EqualFold(host, "lzxsvn") {
			return baseDial(ctx, network, gitea.Listener.Addr().String())
		}
		return baseDial(ctx, network, address)
	}

	before := feedbackProxyHits.Load()
	out := svc.Send(Spec{
		Title:       "局域网直连",
		Category:    "bug",
		Body:        "检查反馈直连",
		Screenshots: []Attachment{{Name: "shot.png", ContentType: "image/png", Data: []byte("png-bytes")}},
	})
	if !out.OK || out.Number != 9 {
		t.Fatalf("Send = %+v, proxy hits delta = %d", out, feedbackProxyHits.Load()-before)
	}
	if labels != 1 || created != 1 || uploads != 1 || patched != 1 {
		t.Fatalf("calls labels=%d created=%d uploads=%d patched=%d", labels, created, uploads, patched)
	}
	if delta := feedbackProxyHits.Load() - before; delta != 0 {
		t.Fatalf("fake proxy received %d feedback requests, want 0", delta)
	}
}

func TestDefaultGiteaClientKeepsProxyForPublicBase(t *testing.T) {
	svc := New(Config{GiteaBase: "http://203.0.113.10:3000", Auth: &stubAuth{token: "tok"}})
	before := feedbackProxyHits.Load()
	out := svc.Send(Spec{Category: "bug", Body: "公网代理"})
	if out.OK || feedbackProxyHits.Load() == before {
		t.Fatalf("public Gitea outcome = %+v, proxy hits delta = %d, want failure via proxy", out, feedbackProxyHits.Load()-before)
	}
}

type feedbackRoundTripFunc func(*http.Request) (*http.Response, error)

func (f feedbackRoundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) {
	return f(req)
}

func TestExplicitFeedbackHTTPClientIsUsedUnchanged(t *testing.T) {
	calls := 0
	custom := &http.Client{Transport: feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		calls++
		status := http.StatusOK
		body := `[]`
		if req.Method == http.MethodPost && strings.HasSuffix(req.URL.Path, "/issues") {
			status = http.StatusCreated
			body = `{"number":11,"html_url":"http://custom/issues/11"}`
		}
		return &http.Response{
			StatusCode: status,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader(body)),
			Request:    req,
		}, nil
	})}
	svc := New(Config{Auth: &stubAuth{token: "tok"}, HTTPClient: custom})
	out := svc.Send(Spec{Category: "bug", Body: "自定义客户端"})
	if !out.OK || out.Number != 11 || calls < 2 || svc.client != custom {
		t.Fatalf("Send = %+v, calls = %d, client unchanged = %v", out, calls, svc.client == custom)
	}
}
