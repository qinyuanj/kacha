package gateway

import (
	"crypto/tls"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
)

func TestDraftRedirectsStayGETModelsOnEveryHop(t *testing.T) {
	var generationHits, finalHits atomic.Int32
	var finalAuth atomic.Value
	finalAuth.Store("")
	var srv *httptest.Server
	srv = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			http.Redirect(w, r, "/v1/next/models", http.StatusTemporaryRedirect)
		case "/v1/next/models":
			http.Redirect(w, r, srv.URL+"/v1/final/models", http.StatusTemporaryRedirect)
		case "/v1/final/models":
			finalHits.Add(1)
			finalAuth.Store(r.Header.Get("Authorization"))
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"data":[]}`)
		case "/v1/bad/models":
			http.Redirect(w, r, "/v1/images/generations", http.StatusTemporaryRedirect)
		case "/v1/images/generations":
			generationHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"paid":true}`)
		case "/v1/downgrade/models":
			http.Redirect(w, r, "http://example.com/v1/models", http.StatusTemporaryRedirect)
		case "/v1/ftp/models":
			http.Redirect(w, r, "ftp://example.com/v1/models", http.StatusTemporaryRedirect)
		}
	}))
	defer srv.Close()

	root := t.TempDir()
	svc := NewFollowing(dataroot.NewRoots(root))
	const draft = "draft-redirect-secret"

	resp, err := svc.RequestForSource(srv.URL+"/v1/models", http.MethodGet, nil, "", "draft-only", draft)
	if err != nil || resp.Status != http.StatusOK {
		t.Fatalf("draft models redirect chain = %+v, %v", resp, err)
	}
	if finalHits.Load() != 1 || finalAuth.Load() != "Bearer "+draft {
		t.Fatalf("draft final hop = hits:%d auth:%v", finalHits.Load(), finalAuth.Load())
	}

	for _, path := range []string{"/v1/bad/models", "/v1/downgrade/models", "/v1/ftp/models"} {
		_, err := svc.RequestForSource(srv.URL+path, http.MethodGet, nil, "", "draft-only", draft)
		if err == nil || !strings.Contains(err.Error(), "重定向被拒绝") {
			t.Fatalf("draft %s err = %v, want redirect denied", path, err)
		}
		if strings.Contains(err.Error(), srv.URL) || strings.Contains(err.Error(), "127.0.0.1") ||
			strings.Contains(err.Error(), path) || strings.Contains(err.Error(), "/v1/images/generations") ||
			strings.Contains(err.Error(), "example.com") || strings.Contains(err.Error(), draft) {
			t.Fatalf("draft redirect error leaked address or key: %v", err)
		}
	}
	if generationHits.Load() != 0 {
		t.Fatalf("draft redirect reached non-discovery generation endpoint: hits=%d", generationHits.Load())
	}
}

func TestSavedSourceRedirectsStaySameOriginUnderBaseAndNeverReplayPOST(t *testing.T) {
	var cdnHits, outsideHits, secondPostHits, hopHits atomic.Int32
	var cdnAuth atomic.Value
	cdnAuth.Store("")
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cdnHits.Add(1)
		cdnAuth.Store(r.Header.Get("Authorization"))
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer cdn.Close()

	var origin *httptest.Server
	origin = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/cross/models":
			http.Redirect(w, r, cdn.URL+"/v1/cross/models", http.StatusFound)
		case "/v1/escape/models":
			http.Redirect(w, r, origin.URL+"/outside/models", http.StatusFound)
		case "/v1/chain/models":
			http.Redirect(w, r, "/v1/chain/hop/models", http.StatusFound)
		case "/v1/chain/hop/models":
			hopHits.Add(1)
			http.Redirect(w, r, cdn.URL+"/v1/chain/models", http.StatusFound)
		case "/v1/images/generations":
			http.Redirect(w, r, "/v1/images/generations2", http.StatusTemporaryRedirect)
		case "/v1/images/generations2":
			secondPostHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"paid":true}`)
		case "/outside/models":
			outsideHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"outside":true}`)
		default:
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}
	}))
	defer origin.Close()

	root := t.TempDir()
	writeTestModelSources(t, root, testModelSource{Prefix: "lzxsvn", BaseURL: origin.URL + "/v1", Protocol: "openai-compatible"})
	svc := NewFollowing(dataroot.NewRoots(root))
	if err := svc.WriteApiKeyForSource("lzxsvn", "saved-redirect-secret"); err != nil {
		t.Fatal(err)
	}

	for _, tc := range []struct {
		name, path string
	}{
		{"cross origin", "/v1/cross/models"},
		{"same origin outside base", "/v1/escape/models"},
		{"cross origin after valid same-origin hop", "/v1/chain/models"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			_, err := svc.RequestForSource(origin.URL+tc.path, http.MethodGet, nil, "", "lzxsvn", "")
			if err == nil || !strings.Contains(err.Error(), "重定向被拒绝") {
				t.Fatalf("GET redirect err = %v, want redirect denied", err)
			}
			for _, leak := range []string{origin.URL, cdn.URL, "127.0.0.1", tc.path, "/outside", "saved-redirect-secret"} {
				if strings.Contains(err.Error(), leak) {
					t.Fatalf("GET redirect error leaked %q: %v", leak, err)
				}
			}
		})
	}
	if cdnHits.Load() != 0 || outsideHits.Load() != 0 {
		t.Fatalf("saved source GET followed forbidden redirect: cdn=%d outside=%d", cdnHits.Load(), outsideHits.Load())
	}
	if hopHits.Load() != 1 {
		t.Fatalf("valid same-origin intermediate hop hits = %d, want 1", hopHits.Load())
	}
	if cdnAuth.Load() != "" {
		t.Fatalf("cross-origin redirect carried credential: %v", cdnAuth.Load())
	}

	// POST generation redirects are denied even on the same origin (no paid body replay).
	_, err := svc.RequestForSource(origin.URL+"/v1/images/generations", http.MethodPost, map[string]string{"Content-Type": "application/json"}, `{"model":"gpt-image-2.6-flare"}`, "lzxsvn", "")
	if err == nil || !strings.Contains(err.Error(), "重定向被拒绝") {
		t.Fatalf("POST redirect err = %v, want redirect denied", err)
	}
	if secondPostHits.Load() != 0 {
		t.Fatalf("POST redirect replayed body: second endpoint hits=%d", secondPostHits.Load())
	}
	if strings.Contains(err.Error(), "/v1/images/generations") || strings.Contains(err.Error(), origin.URL) {
		t.Fatalf("POST redirect error leaked URL/path: %v", err)
	}
}

func TestSourceDownloadRedirectsKeepCredentialsOnlyWhileStillValidSource(t *testing.T) {
	var cdnHits, finalHits, outsideHits atomic.Int32
	var cdnAuth, finalAuth, outsideAuth atomic.Value
	cdnAuth.Store("")
	finalAuth.Store("")
	outsideAuth.Store("")
	mp4 := append(mp4Header(), []byte("REDIRECT-VIDEO")...)
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cdnHits.Add(1)
		cdnAuth.Store(r.Header.Get("Authorization"))
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(mp4)
	}))
	defer cdn.Close()

	var originAuth atomic.Value
	originAuth.Store("")
	var origin *httptest.Server
	origin = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/videos/anonymous/content":
			originAuth.Store(r.Header.Get("Authorization"))
			http.Redirect(w, r, cdn.URL+"/cdn/result.mp4?Signature=CDN_SIG", http.StatusFound)
		case "/v1/videos/same/content":
			http.Redirect(w, r, origin.URL+"/v1/videos/same/final", http.StatusFound)
		case "/v1/videos/same/final":
			finalHits.Add(1)
			finalAuth.Store(r.Header.Get("Authorization"))
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(mp4)
		case "/v1/videos/outside/content":
			http.Redirect(w, r, origin.URL+"/outside/final.mp4", http.StatusFound)
		case "/outside/final.mp4":
			outsideHits.Add(1)
			outsideAuth.Store(r.Header.Get("Authorization"))
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(mp4)
		case "/v1/videos/loop/content":
			http.Redirect(w, r, "/v1/videos/loop/content", http.StatusFound)
		case "/v1/videos/badtransport/content":
			http.Redirect(w, r, "http://example.com/cdn.mp4", http.StatusFound)
		}
	}))
	defer origin.Close()

	root := t.TempDir()
	writeTestModelSources(t, root, testModelSource{Prefix: "openai", BaseURL: origin.URL + "/v1", Protocol: "openai-standard"})
	svc := NewFollowing(dataroot.NewRoots(root))
	const key = "download-redirect-key"
	if err := svc.WriteApiKeyForSource("openai", key); err != nil {
		t.Fatal(err)
	}
	base, revision := sourceSnapshot(t, svc, root, "openai")
	download := func(name, url string) DownloadOutcome {
		t.Helper()
		return svc.DownloadToFile(DownloadRequest{
			URL:                        url,
			SourcePrefix:               "openai",
			ExpectedBaseURL:            base,
			ExpectedCredentialRevision: revision,
			TargetPath:                 taskTarget(root, name),
		})
	}

	// 1. Cross-host CDN redirect keeps working anonymously.
	if out := download("redirect-cdn.mp4", origin.URL+"/v1/videos/anonymous/content"); !out.OK || out.Format != "mp4" {
		t.Fatalf("cross-host source download redirect = %+v, want OK", out)
	}
	if originAuth.Load() != "Bearer "+key {
		t.Fatalf("source origin did not receive its key: %v", originAuth.Load())
	}
	if cdnHits.Load() != 1 || cdnAuth.Load() != "" {
		t.Fatalf("CDN redirect auth = hits:%d auth:%v, want anonymous", cdnHits.Load(), cdnAuth.Load())
	}

	// 2. Same-origin redirect under base keeps the credential.
	if out := download("redirect-same.mp4", origin.URL+"/v1/videos/same/content"); !out.OK || out.Format != "mp4" {
		t.Fatalf("same-source download redirect = %+v, want OK", out)
	}
	if finalHits.Load() != 1 || finalAuth.Load() != "Bearer "+key {
		t.Fatalf("same-source redirect lost credential: hits=%d auth=%v", finalHits.Load(), finalAuth.Load())
	}

	// 3. Same-origin outside base strips the credential (anonymous) but still works.
	if out := download("redirect-outside.mp4", origin.URL+"/v1/videos/outside/content"); !out.OK || out.Format != "mp4" {
		t.Fatalf("anonymous outside-base redirect = %+v, want OK", out)
	}
	if outsideHits.Load() != 1 || outsideAuth.Load() != "" {
		t.Fatalf("outside-base redirect kept credential: hits=%d auth=%v", outsideHits.Load(), outsideAuth.Load())
	}

	// 4. Redirect loops and transport-invalid hops are denied with a clean category.
	for _, tc := range []struct{ name, path string }{
		{"loop", "/v1/videos/loop/content"},
		{"bad transport", "/v1/videos/badtransport/content"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			out := download("redirect-"+strings.ReplaceAll(tc.name, " ", "-")+".mp4", origin.URL+tc.path)
			if out.OK || out.Kind != "redirect" || !strings.Contains(out.Message, "重定向被拒绝") {
				t.Fatalf("redirect denied outcome = %+v", out)
			}
			if !strings.Contains(out.Message, `来源 "openai" 下载失败`) {
				t.Fatalf("redirect denied message missing source prefix: %q", out.Message)
			}
			for _, leak := range []string{origin.URL, cdn.URL, "127.0.0.1", tc.path, "example.com", key} {
				if strings.Contains(out.Message, leak) {
					t.Fatalf("redirect denied message leaked %q: %q", leak, out.Message)
				}
			}
			assertNoTempFiles(t, filepath.Dir(taskTarget(root, "redirect-"+strings.ReplaceAll(tc.name, " ", "-")+".mp4")))
		})
	}
}

func TestSourceDownloadHTTPSDowngradeStripsAuthorization(t *testing.T) {
	var cdnAuth atomic.Value
	cdnAuth.Store("")
	httpCDN := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cdnAuth.Store(r.Header.Get("Authorization"))
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(append(mp4Header(), []byte("DOWNGRADE-VIDEO")...))
	}))
	defer httpCDN.Close()

	var originAuth atomic.Value
	originAuth.Store("")
	httpsOrigin := httptest.NewTLSServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		originAuth.Store(r.Header.Get("Authorization"))
		http.Redirect(w, r, httpCDN.URL+"/cdn/result.mp4", http.StatusFound)
	}))
	defer httpsOrigin.Close()

	root := t.TempDir()
	writeTestModelSources(t, root, testModelSource{Prefix: "openai", BaseURL: httpsOrigin.URL + "/v1", Protocol: "openai-standard"})
	svc := NewFollowing(dataroot.NewRoots(root))
	svc.transport = &http.Transport{TLSClientConfig: &tls.Config{InsecureSkipVerify: true}}
	const key = "downgrade-secret-key"
	if err := svc.WriteApiKeyForSource("openai", key); err != nil {
		t.Fatal(err)
	}
	base, revision := sourceSnapshot(t, svc, root, "openai")
	out := svc.DownloadToFile(DownloadRequest{
		URL:                        httpsOrigin.URL + "/v1/videos/downgrade/content",
		SourcePrefix:               "openai",
		ExpectedBaseURL:            base,
		ExpectedCredentialRevision: revision,
		TargetPath:                 taskTarget(root, "downgrade.mp4"),
	})
	if !out.OK || out.Format != "mp4" {
		t.Fatalf("HTTPS->HTTP anonymous redirect = %+v, want OK", out)
	}
	if originAuth.Load() != "Bearer "+key {
		t.Fatalf("HTTPS source origin did not receive key: %v", originAuth.Load())
	}
	if cdnAuth.Load() != "" {
		t.Fatalf("HTTPS downgrade forwarded Authorization: %v", cdnAuth.Load())
	}
}

func TestDownloadBadTransportRedirectNoTargetOrTemp(t *testing.T) {
	root := t.TempDir()
	svc := NewFollowing(dataroot.NewRoots(root))
	// Source-less download to a public HTTP URL is rejected on the initial hop? It is
	// allowed for legacy ordinary requests, but each redirect hop is transport-validated.
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		http.Redirect(w, r, "ftp://example.com/video.mp4", http.StatusFound)
	}))
	defer srv.Close()
	target := taskTarget(root, "bad-redirect.mp4")
	out := svc.DownloadToFile(DownloadRequest{URL: srv.URL + "/video.mp4", TargetPath: target})
	if out.OK || out.Kind != "redirect" || !strings.Contains(out.Message, "重定向被拒绝") {
		t.Fatalf("bad transport redirect = %+v, want redirect denied", out)
	}
	for _, leak := range []string{srv.URL, "127.0.0.1", "/video.mp4", "example.com", "ftp://"} {
		if strings.Contains(out.Message, leak) {
			t.Fatalf("bad transport message leaked %q: %q", leak, out.Message)
		}
	}
	if _, err := os.Stat(target); err == nil {
		t.Fatal("bad redirect left target file")
	}
	assertNoTempFiles(t, filepath.Dir(target))
}
