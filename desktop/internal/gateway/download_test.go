package gateway

import (
	"bytes"
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
)

func mp4Header() []byte {
	// Valid ISO BMFF ftyp box: size=24, type="ftyp", major="isom", minor=0x200, compatible=["isom","mp41"]
	return []byte{
		0x00, 0x00, 0x00, 0x18,
		'f', 't', 'y', 'p',
		'i', 's', 'o', 'm',
		0x00, 0x00, 0x02, 0x00,
		'i', 's', 'o', 'm',
		'm', 'p', '4', '1',
	}
}

func taskTarget(root, filename string) string {
	return filepath.Join(root, "2026-12-11", "20261211T120000Z-abcdef01", filename)
}

func assertNoTempFiles(t *testing.T, dir string) {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return
		}
		t.Fatalf("ReadDir(%s): %v", dir, err)
	}
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") || strings.HasPrefix(e.Name(), ".kacha-dl-") {
			t.Fatalf("leftover temp file in %s: %s", dir, e.Name())
		}
	}
}

func TestDownloadToFileStreamsOver30MiBAndGuardsPathsAndMigration(t *testing.T) {
	const totalBytes = 32 << 20 // 32 MiB > 30 MiB gateway.Request limit
	header := mp4Header()
	trailer := []byte("END-MARKER-280")
	chunk := bytes.Repeat([]byte{0x42}, 256<<10)

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(header)
		remaining := totalBytes - len(header) - len(trailer)
		for remaining > 0 {
			n := len(chunk)
			if remaining < n {
				n = remaining
			}
			_, _ = w.Write(chunk[:n])
			remaining -= n
		}
		_, _ = w.Write(trailer)
	}))
	defer srv.Close()

	root := t.TempDir()
	roots := dataroot.NewRoots(root)
	svc := NewFollowing(roots)

	target := taskTarget(root, "result.mp4")
	out := svc.DownloadToFile(DownloadRequest{
		URL:        srv.URL + "/video.mp4",
		TargetPath: target,
	})
	if !out.OK || out.Bytes != totalBytes || out.Format != "mp4" || out.Status != http.StatusOK {
		t.Fatalf("DownloadToFile = %+v, want OK bytes=%d format=mp4 status=200", out, totalBytes)
	}

	info, err := os.Stat(target)
	if err != nil || info.Size() != totalBytes {
		t.Fatalf("Stat(%s) = %v, %v", target, info, err)
	}
	f, err := os.Open(target)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	gotHead := make([]byte, len(header))
	if _, err := f.ReadAt(gotHead, 0); err != nil || !bytes.Equal(gotHead, header) {
		f.Close()
		t.Fatalf("header mismatch: %x, err=%v", gotHead, err)
	}
	gotTail := make([]byte, len(trailer))
	if _, err := f.ReadAt(gotTail, totalBytes-int64(len(trailer))); err != nil || !bytes.Equal(gotTail, trailer) {
		f.Close()
		t.Fatalf("trailer mismatch: %q, err=%v", gotTail, err)
	}
	f.Close()
	assertNoTempFiles(t, filepath.Dir(target))

	// Existing target must not be overwritten (ADR 0010 immutability).
	dup := svc.DownloadToFile(DownloadRequest{
		URL:        srv.URL + "/video.mp4",
		TargetPath: target,
	})
	if dup.OK || dup.Kind != "alreadyExists" {
		t.Fatalf("duplicate target = %+v, want alreadyExists", dup)
	}

	// Path guard: outside data root or outside task dir must be rejected.
	outside := filepath.Join(t.TempDir(), "2026-12-11", "20261211T120000Z-abcdef01", "result.mp4")
	badPaths := []string{
		outside,
		filepath.Join(root, "..", "escape", "2026-12-11", "20261211T120000Z-abcdef01", "result.mp4"),
		filepath.Join(root, "画板", "result.mp4"),
		filepath.Join(root, ".kacha", "result.mp4"),
		filepath.Join(root, "2026-12-11", "result.mp4"),
	}
	for _, p := range badPaths {
		got := svc.DownloadToFile(DownloadRequest{URL: srv.URL + "/video.mp4", TargetPath: p})
		if got.OK || got.Kind != "invalid" {
			t.Fatalf("bad path %q = %+v, want invalid", p, got)
		}
		if _, err := os.Stat(p); err == nil {
			t.Fatalf("bad path %q should not have been created", p)
		}
	}

	// Data root migration must reject writes.
	if !roots.BeginMove() {
		t.Fatal("BeginMove failed")
	}
	movingTarget := filepath.Join(root, "2026-12-11", "20261211T120000Z-abcdef02", "result.mp4")
	movingOut := svc.DownloadToFile(DownloadRequest{URL: srv.URL + "/video.mp4", TargetPath: movingTarget})
	roots.EndMove()
	if movingOut.OK || movingOut.Kind != "moving" {
		t.Fatalf("moving DownloadToFile = %+v, want moving", movingOut)
	}
	if _, err := os.Stat(movingTarget); err == nil {
		t.Fatalf("moving target %q should not exist", movingTarget)
	}
}

func movHeader() []byte {
	return []byte{
		0x00, 0x00, 0x00, 0x14,
		'f', 't', 'y', 'p',
		'q', 't', ' ', ' ',
		0x00, 0x00, 0x00, 0x00,
		'q', 't', ' ', ' ',
	}
}

func webmHeader() []byte {
	// EBML magic + EBML size + DocType element (0x42 0x82) + VINT len 4 (0x84) + "webm"
	return []byte{
		0x1a, 0x45, 0xdf, 0xa3,
		0x9f, 0x42, 0x86, 0x81, 0x01,
		0x42, 0x82, 0x84, 'w', 'e', 'b', 'm',
	}
}

func heicHeader() []byte {
	return []byte{
		0x00, 0x00, 0x00, 0x18,
		'f', 't', 'y', 'p',
		'h', 'e', 'i', 'c',
		0x00, 0x00, 0x00, 0x00,
		'm', 'i', 'f', '1',
		'h', 'e', 'i', 'c',
	}
}

func TestDownloadToFileSizeLimitsSniffingAndErrorCleanup(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/chunked-big":
			// Force chunked transfer (unknown Content-Length) exceeding 4 KiB limit.
			flusher, _ := w.(http.Flusher)
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(mp4Header())
			if flusher != nil {
				flusher.Flush()
			}
			_, _ = w.Write(bytes.Repeat([]byte{0x11}, 8192))
		case "/declared-big":
			payload := append(mp4Header(), bytes.Repeat([]byte{0x22}, 8192)...)
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(payload)
		case "/mov":
			w.Header().Set("Content-Type", "video/quicktime")
			_, _ = w.Write(append(movHeader(), bytes.Repeat([]byte{0x33}, 64)...))
		case "/webm":
			w.Header().Set("Content-Type", "video/webm")
			_, _ = w.Write(append(webmHeader(), bytes.Repeat([]byte{0x44}, 64)...))
		case "/html":
			w.Header().Set("Content-Type", "text/html")
			_, _ = w.Write([]byte("<!DOCTYPE html><html><body>502 Bad Gateway</body></html>"))
		case "/png":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write([]byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0})
		case "/heic":
			w.Header().Set("Content-Type", "image/heic")
			_, _ = w.Write(heicHeader())
		case "/broken":
			w.Header().Set("Content-Length", "4096")
			w.WriteHeader(http.StatusOK)
			_, _ = w.Write(mp4Header())
			if hj, ok := w.(http.Hijacker); ok {
				if conn, buf, err := hj.Hijack(); err == nil {
					_ = buf.Flush()
					_ = conn.Close()
				}
			}
		case "/401":
			w.WriteHeader(http.StatusUnauthorized)
		case "/403":
			w.WriteHeader(http.StatusForbidden)
		case "/404":
			w.WriteHeader(http.StatusNotFound)
		case "/500":
			w.WriteHeader(http.StatusInternalServerError)
		}
	}))
	defer srv.Close()

	root := t.TempDir()
	roots := dataroot.NewRoots(root)
	svc := NewWithOptions(roots, Options{MaxDownloadBytes: 4096})

	// 1. Chunked stream exceeding configured limit aborts and cleans up temp files.
	chunkedTarget := filepath.Join(root, "2026-12-11", "20261211T120001Z-00000001", "result.mp4")
	out := svc.DownloadToFile(DownloadRequest{URL: srv.URL + "/chunked-big", TargetPath: chunkedTarget})
	if out.OK || out.Kind != "tooLarge" {
		t.Fatalf("chunked tooLarge = %+v, want tooLarge", out)
	}
	if _, err := os.Stat(chunkedTarget); err == nil {
		t.Fatal("truncated file should not exist")
	}
	assertNoTempFiles(t, filepath.Dir(chunkedTarget))

	// 2. Service-level ceiling cannot be bypassed by larger per-request MaxBytes.
	declaredTarget := filepath.Join(root, "2026-12-11", "20261211T120001Z-00000002", "result.mp4")
	out = svc.DownloadToFile(DownloadRequest{URL: srv.URL + "/declared-big", TargetPath: declaredTarget, MaxBytes: 1 << 20})
	if out.OK || out.Kind != "tooLarge" {
		t.Fatalf("ceiling bypass attempt = %+v, want tooLarge", out)
	}
	assertNoTempFiles(t, filepath.Dir(declaredTarget))

	// 3. Valid MOV and WebM containers succeed.
	movTarget := filepath.Join(root, "2026-12-11", "20261211T120001Z-00000003", "result.mov")
	if got := svc.DownloadToFile(DownloadRequest{URL: srv.URL + "/mov", TargetPath: movTarget}); !got.OK || got.Format != "mov" {
		t.Fatalf("mov download = %+v, want OK format=mov", got)
	}
	webmTarget := filepath.Join(root, "2026-12-11", "20261211T120001Z-00000004", "result.webm")
	if got := svc.DownloadToFile(DownloadRequest{URL: srv.URL + "/webm", TargetPath: webmTarget}); !got.OK || got.Format != "webm" {
		t.Fatalf("webm download = %+v, want OK format=webm", got)
	}

	// 4. Reject HTML error page, PNG, HEIC image, mismatched container/ext, and non-video ext.
	sniffCases := []struct {
		name   string
		path   string
		target string
	}{
		{"html-as-mp4", "/html", "result.mp4"},
		{"png-as-mp4", "/png", "result.mp4"},
		{"heic-as-mp4", "/heic", "result.mp4"},
		{"webm-as-mp4", "/webm", "result.mp4"},
		{"mov-as-mp4", "/mov", "result.mp4"},
		{"mp4-as-png", "/mov", "result.png"},
	}
	for i, tc := range sniffCases {
		dir := filepath.Join(root, "2026-12-11", "20261211T120002Z-0000000"+string(rune('1'+i)))
		target := filepath.Join(dir, tc.target)
		got := svc.DownloadToFile(DownloadRequest{URL: srv.URL + tc.path, TargetPath: target})
		if got.OK || got.Kind != "invalid" {
			t.Fatalf("case %s = %+v, want invalid", tc.name, got)
		}
		if _, err := os.Stat(target); err == nil {
			t.Fatalf("case %s left target file behind", tc.name)
		}
		assertNoTempFiles(t, dir)
	}

	// 5. Broken mid-stream closes early and cleans up temp file.
	brokenTarget := filepath.Join(root, "2026-12-11", "20261211T120003Z-00000001", "result.mp4")
	broken := svc.DownloadToFile(DownloadRequest{URL: srv.URL + "/broken", TargetPath: brokenTarget})
	if broken.OK || broken.Kind != "network" {
		t.Fatalf("broken stream = %+v, want network", broken)
	}
	if _, err := os.Stat(brokenTarget); err == nil {
		t.Fatal("broken stream left target file behind")
	}
	assertNoTempFiles(t, filepath.Dir(brokenTarget))

	// 6. Non-2xx status mapping.
	statusCases := []struct {
		path   string
		kind   string
		status int
	}{
		{"/401", "unauthenticated", 401},
		{"/403", "forbidden", 403},
		{"/404", "notFound", 404},
		{"/500", "failed", 500},
	}
	for i, sc := range statusCases {
		target := filepath.Join(root, "2026-12-11", "20261211T120004Z-0000000"+string(rune('1'+i)), "result.mp4")
		got := svc.DownloadToFile(DownloadRequest{URL: srv.URL + sc.path, TargetPath: target})
		if got.OK || got.Kind != sc.kind || got.Status != sc.status {
			t.Fatalf("status %s = %+v, want kind=%s status=%d", sc.path, got, sc.kind, sc.status)
		}
		assertNoTempFiles(t, filepath.Dir(target))
	}
}

func TestDownloadToFileCancellationAndSymlinkGuard(t *testing.T) {
	started := make(chan struct{}, 2)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, _ := w.(http.Flusher)
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(mp4Header())
		if flusher != nil {
			flusher.Flush()
		}
		started <- struct{}{}
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer func() {
		close(release)
		srv.Close()
	}()

	root := t.TempDir()
	svc := NewFollowing(dataroot.NewRoots(root))

	// 1. Cancel via CancelDownload(downloadID) while streaming, verify Downloading() busy state & cleanup.
	target1 := filepath.Join(root, "2026-12-11", "20261211T120005Z-00000001", "result.mp4")
	done := make(chan DownloadOutcome, 1)
	go func() {
		done <- svc.DownloadToFile(DownloadRequest{
			URL:        srv.URL + "/slow.mp4",
			TargetPath: target1,
			DownloadID: "dl-cancel-1",
		})
	}()
	<-started
	if !svc.Downloading() {
		t.Fatal("Downloading() should be true while stream is active")
	}
	if !svc.CancelDownload("dl-cancel-1") {
		t.Fatal("CancelDownload returned false for active download")
	}
	out1 := <-done
	if out1.OK || out1.Kind != "cancelled" {
		t.Fatalf("cancelled download = %+v, want cancelled", out1)
	}
	if svc.Downloading() {
		t.Fatal("Downloading() should be false after cancellation")
	}
	if _, err := os.Stat(target1); err == nil {
		t.Fatal("cancelled download left target file behind")
	}
	assertNoTempFiles(t, filepath.Dir(target1))

	// 2. Symlink inside task directory escaping data root must be rejected.
	outside := t.TempDir()
	dateDir := filepath.Join(root, "2026-12-11")
	if err := os.MkdirAll(dateDir, 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	linkTask := filepath.Join(dateDir, "20261211T120005Z-symlink1")
	if err := os.Symlink(outside, linkTask); err != nil {
		t.Skipf("symlink creation unavailable on this machine: %v", err)
	}
	outSym := svc.DownloadToFile(DownloadRequest{
		URL:        srv.URL + "/slow.mp4",
		TargetPath: filepath.Join(linkTask, "result.mp4"),
	})
	if outSym.OK || outSym.Kind != "invalid" {
		t.Fatalf("symlink escape = %+v, want invalid", outSym)
	}
	if _, err := os.Stat(filepath.Join(outside, "result.mp4")); err == nil {
		t.Fatal("symlink escape wrote outside data root")
	}
}

func TestDownloadToFileRedirectsAndCredentialRedaction(t *testing.T) {
	// Target CDN server (distinct host:port from origin).
	var gotAuth, gotAPIKey, gotCookie string
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotAPIKey = r.Header.Get("X-Api-Key")
		gotCookie = r.Header.Get("Cookie")
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(append(mp4Header(), bytes.Repeat([]byte{0x55}, 128)...))
	}))
	defer cdn.Close()

	// Origin server: /same-hop -> /same-final, /cross-hop -> cdn, /loop -> /loop (triggers error with URL).
	var originAuth string
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/cross-hop":
			originAuth = r.Header.Get("Authorization")
			http.Redirect(w, r, cdn.URL+"/signed/result.mp4?Signature=CDN_SIG_SECRET", http.StatusFound)
		case "/same-hop":
			http.Redirect(w, r, "/same-final", http.StatusTemporaryRedirect)
		case "/same-final":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(append(mp4Header(), bytes.Repeat([]byte{0x66}, 64)...))
		case "/loop":
			http.Redirect(w, r, "/loop?Signature=LOOP_SIG_SECRET&token=LOOP_TOKEN_SECRET", http.StatusFound)
		}
	}))
	defer origin.Close()

	root := t.TempDir()
	svc := NewFollowing(dataroot.NewRoots(root))

	// 1. Same-host redirect succeeds.
	sameTarget := filepath.Join(root, "2026-12-11", "20261211T120006Z-00000001", "result.mp4")
	if out := svc.DownloadToFile(DownloadRequest{URL: origin.URL + "/same-hop", TargetPath: sameTarget}); !out.OK || out.Format != "mp4" {
		t.Fatalf("same-host redirect = %+v, want OK", out)
	}

	// 2. 下载鉴权只由 Go 按 source 注入；无 source 时调用方塞入的敏感头连 origin 都不发送，跨源重定向后同样为空。
	crossTarget := filepath.Join(root, "2026-12-11", "20261211T120006Z-00000002", "result.mp4")
	crossOut := svc.DownloadToFile(DownloadRequest{
		URL:        origin.URL + "/cross-hop?token=ORIGIN_QUERY_SECRET",
		TargetPath: crossTarget,
		Headers: map[string]string{
			"Authorization": "Bearer sk-origin-secret-123456",
			"X-Api-Key":     "x-key-secret-abcdef",
			"Cookie":        "session=cookie-secret-999",
		},
	})
	if !crossOut.OK || crossOut.Format != "mp4" {
		t.Fatalf("cross-host redirect = %+v, want OK", crossOut)
	}
	if originAuth != "" {
		t.Fatalf("source-less download forwarded caller Authorization: %q", originAuth)
	}
	if gotAuth != "" || gotAPIKey != "" || gotCookie != "" {
		t.Fatalf("cross-host redirect leaked credentials: auth=%q apiKey=%q cookie=%q", gotAuth, gotAPIKey, gotCookie)
	}

	// 3. Error messages redact URL query secrets, userinfo, and header credentials.
	loopTarget := filepath.Join(root, "2026-12-11", "20261211T120006Z-00000003", "result.mp4")
	loopURL := strings.Replace(origin.URL, "http://", "http://alice:superpass@", 1) + "/loop?Signature=TOP_SIG_999&OSSAccessKeyId=LTAI5tSECRETKEY&token=TOP_TOKEN_888"
	loopOut := svc.DownloadToFile(DownloadRequest{
		URL:        loopURL,
		TargetPath: loopTarget,
		Headers: map[string]string{
			"Authorization": "Bearer sk-leak-check-777777",
			"X-Api-Key":     "custom-secret-header-val",
		},
	})
	if loopOut.OK {
		t.Fatalf("redirect loop should fail, got %+v", loopOut)
	}
	leaks := []string{
		"superpass",
		"TOP_SIG_999",
		"LTAI5tSECRETKEY",
		"TOP_TOKEN_888",
		"LOOP_SIG_SECRET",
		"LOOP_TOKEN_SECRET",
		"sk-leak-check-777777",
		"custom-secret-header-val",
		origin.URL,
		"127.0.0.1",
		"/loop",
		"http://",
	}
	for _, secret := range leaks {
		if strings.Contains(loopOut.Message, secret) {
			t.Fatalf("error message leaked secret %q: %s", secret, loopOut.Message)
		}
	}
	assertNoTempFiles(t, filepath.Dir(loopTarget))
}

func TestDownloadToFileContextCancelAndTimeout(t *testing.T) {
	started := make(chan struct{}, 2)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, _ := w.(http.Flusher)
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(mp4Header())
		if flusher != nil {
			flusher.Flush()
		}
		started <- struct{}{}
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer func() {
		close(release)
		srv.Close()
	}()

	root := t.TempDir()

	// Context cancellation cleans up temp file.
	svc := NewFollowing(dataroot.NewRoots(root))
	ctx, cancel := context.WithCancel(context.Background())
	targetCtx := filepath.Join(root, "2026-12-11", "20261211T120007Z-00000001", "result.mp4")
	done := make(chan DownloadOutcome, 1)
	go func() {
		done <- DownloadToFileWithContext(ctx, svc, DownloadRequest{URL: srv.URL + "/slow", TargetPath: targetCtx})
	}()
	<-started
	cancel()
	if out := <-done; out.OK || out.Kind != "cancelled" {
		t.Fatalf("context cancel = %+v, want cancelled", out)
	}
	assertNoTempFiles(t, filepath.Dir(targetCtx))

	// Configured DownloadTimeout times out cleanly and cleans up temp file.
	shortSvc := NewWithOptions(dataroot.NewRoots(root), Options{DownloadTimeout: 60 * time.Millisecond})
	targetTimeout := filepath.Join(root, "2026-12-11", "20261211T120007Z-00000002", "result.mp4")
	outTimeout := shortSvc.DownloadToFile(DownloadRequest{URL: srv.URL + "/slow", TargetPath: targetTimeout})
	if outTimeout.OK || outTimeout.Kind != "timeout" {
		t.Fatalf("timeout = %+v, want timeout", outTimeout)
	}
	assertNoTempFiles(t, filepath.Dir(targetTimeout))
}

func TestDownloadCancelledDuringFinalScan(t *testing.T) {
	for _, phase := range []string{"during", "after"} {
		t.Run(phase, func(t *testing.T) {
			root := t.TempDir()
			svc := NewFollowing(dataroot.NewRoots(root))
			target := taskTarget(root, "cancel.mp4")
			body := mp4Header()
			resp := &http.Response{StatusCode: http.StatusOK, ContentLength: int64(len(body)), Body: io.NopCloser(bytes.NewReader(body))}
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			scan := func(path string) (bool, error) {
				if phase == "during" {
					cancel()
				}
				leaked, err := fileContainsSecretPatterns(ctx, path, [][]byte{[]byte("fixture-key")})
				if phase == "during" && !errors.Is(err, context.Canceled) {
					t.Fatalf("scan ignored cancellation: %v", err)
				}
				if phase == "after" && (err != nil || leaked) {
					t.Fatalf("expected a clean scan: leaked=%v err=%v", leaked, err)
				}
				cancel()
				return leaked, err
			}
			out := svc.streamAndCommit(ctx, resp, target, "mp4", DefaultMaxDownloadBytes, "", scan)
			if out.OK || out.Kind != "cancelled" {
				t.Fatalf("cancelled download: %+v", out)
			}
			if _, err := os.Stat(target); !os.IsNotExist(err) {
				t.Fatalf("cancelled download committed: %v", err)
			}
			assertNoTempFiles(t, filepath.Dir(target))
		})
	}
}

func TestDownloadToFileDefaultCeilingCannotBeBypassed(t *testing.T) {
	root := t.TempDir()
	svc := NewFollowing(dataroot.NewRoots(root))

	// When s.maxDownloadBytes is unset (0), DefaultMaxDownloadBytes is the hard ceiling.
	gotLimit, err := svc.effectiveMaxDownloadBytes(DefaultMaxDownloadBytes + (10 << 20))
	if err != nil || gotLimit != DefaultMaxDownloadBytes {
		t.Fatalf("effectiveMaxDownloadBytes(over default) = (%d, %v), want (%d, nil)", gotLimit, err, DefaultMaxDownloadBytes)
	}
	if _, err := svc.effectiveMaxDownloadBytes(-1); err == nil {
		t.Fatal("effectiveMaxDownloadBytes(-1) expected error")
	}

	// Server declaring Content-Length > DefaultMaxDownloadBytes must be rejected even if req.MaxBytes is larger.
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		w.Header().Set("Content-Length", "536870913") // 512 MiB + 1 byte
		w.WriteHeader(http.StatusOK)
	}))
	defer srv.Close()

	target := filepath.Join(root, "2026-12-11", "20261211T120008Z-00000001", "result.mp4")
	out := svc.DownloadToFile(DownloadRequest{
		URL:        srv.URL + "/huge.mp4",
		TargetPath: target,
		MaxBytes:   DefaultMaxDownloadBytes + (64 << 20),
	})
	if out.OK || out.Kind != "tooLarge" {
		t.Fatalf("default ceiling bypass = %+v, want tooLarge", out)
	}
	assertNoTempFiles(t, filepath.Dir(target))
}
