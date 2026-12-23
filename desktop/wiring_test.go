package main

import (
	"bytes"
	"mime"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/egoist/mygo"
	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/feedbackauth"
	"github.com/qinyuanj/kacha/desktop/internal/gateway"
	"github.com/qinyuanj/kacha/desktop/internal/storage"
)

func TestWiringThemeAndSecrets(t *testing.T) {
	root := t.TempDir()
	roots := dataroot.NewRoots(root)

	metaDir := filepath.Join(root, ".kacha")
	_ = os.MkdirAll(metaDir, 0o755)
	_ = os.WriteFile(filepath.Join(metaDir, "settings.json"), []byte(`{"theme":"dark"}`), 0o644)
	if got := startupTheme(root); got != mygo.ThemeDark {
		t.Fatalf("startupTheme(dark) = %v", got)
	}
	_ = os.WriteFile(filepath.Join(metaDir, "settings.json"), []byte(`{"theme":"system"}`), 0o644)
	if got := startupTheme(root); got != mygo.ThemeLight {
		t.Fatalf("startupTheme(system) = %v, want light", got)
	}

	gw := gateway.NewFollowing(roots)
	_ = gw.WriteApiKey("sk-wire-test")
	fa := feedbackauth.New(feedbackauth.Config{RootFunc: roots.Current})
	found := false
	for _, s := range collectDiagnosticSecrets(gw, fa) {
		if s == "sk-wire-test" {
			found = true
		}
	}
	if !found {
		t.Fatalf("collectDiagnosticSecrets missing sk-wire-test")
	}

	if reason := storageBusyReason(nil, gw); reason != "" {
		t.Fatalf("idle storageBusyReason = %q, want empty", reason)
	}

	// Active streaming download must block data-root migration via storageBusyReason.
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, _ := w.(http.Flusher)
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write([]byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm', 0, 0, 2, 0, 'i', 's', 'o', 'm', 'm', 'p', '4', '1'})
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

	dlDone := make(chan gateway.DownloadOutcome, 1)
	go func() {
		dlDone <- gw.DownloadToFile(gateway.DownloadRequest{
			URL:        srv.URL + "/v.mp4",
			TargetPath: filepath.Join(root, "2026-12-11", "20261211T120000Z-wire0001", "result.mp4"),
			DownloadID: "wire-dl-1",
		})
	}()
	<-started
	storageSvc := storage.NewWithBusy(roots, filepath.Join(t.TempDir(), "state.json"), func() string {
		return storageBusyReason(nil, gw)
	})
	moveOut := storageSvc.Move(t.TempDir())
	gw.CancelDownload("wire-dl-1")
	<-dlDone
	if moveOut.OK || moveOut.Kind != "busy" {
		t.Fatalf("Move during active download = %+v, want busy", moveOut)
	}
}

func TestAssetProtocolVideoRange(t *testing.T) {
	root := t.TempDir()
	roots := dataroot.NewRoots(root)
	taskDir := filepath.Join(root, "2026-12-11", "20261211T120000Z-vidrange")
	if err := os.MkdirAll(taskDir, 0o755); err != nil {
		t.Fatal(err)
	}
	payload := append(
		[]byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm', 0, 0, 2, 0, 'i', 's', 'o', 'm', 'm', 'p', '4', '1'},
		bytes.Repeat([]byte("VIDEO-PAYLOAD-CHUNK!"), 8)...,
	)
	videoFile := filepath.Join(taskDir, "result.mp4")
	if err := os.WriteFile(videoFile, payload, 0o644); err != nil {
		t.Fatal(err)
	}

	handler := assetProtocolHandler(roots)
	urlPath := "/2026-12-11/20261211T120000Z-vidrange/result.mp4"

	// 1. Full GET returns 200, video/mp4 and Accept-Ranges: bytes
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, urlPath, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("full GET status = %d, want 200", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "video/mp4") {
		t.Fatalf("Content-Type = %q, want video/mp4", ct)
	}
	if ar := rec.Header().Get("Accept-Ranges"); ar != "bytes" {
		t.Fatalf("Accept-Ranges = %q, want bytes", ar)
	}
	if acao := rec.Header().Get("Access-Control-Allow-Origin"); acao != "*" {
		t.Fatalf("Access-Control-Allow-Origin = %q, want *", acao)
	}
	optRec := httptest.NewRecorder()
	handler.ServeHTTP(optRec, httptest.NewRequest(http.MethodOptions, urlPath, nil))
	if optRec.Code != http.StatusNoContent || optRec.Header().Get("Access-Control-Allow-Origin") != "*" {
		t.Fatalf("OPTIONS status=%d acao=%q", optRec.Code, optRec.Header().Get("Access-Control-Allow-Origin"))
	}
	if !bytes.Equal(rec.Body.Bytes(), payload) {
		t.Fatalf("full body len = %d, want %d", rec.Body.Len(), len(payload))
	}

	// 2. Leading Range returns 206 Partial Content with exact slice and Content-Range
	rangeReq := httptest.NewRequest(http.MethodGet, urlPath, nil)
	rangeReq.Header.Set("Range", "bytes=0-15")
	rangeRec := httptest.NewRecorder()
	handler.ServeHTTP(rangeRec, rangeReq)
	if rangeRec.Code != http.StatusPartialContent {
		t.Fatalf("Range 0-15 status = %d, want 206", rangeRec.Code)
	}
	if cr := rangeRec.Header().Get("Content-Range"); !strings.HasPrefix(cr, "bytes 0-15/") {
		t.Fatalf("Content-Range = %q, want bytes 0-15/...", cr)
	}
	if !bytes.Equal(rangeRec.Body.Bytes(), payload[:16]) {
		t.Fatalf("Range 0-15 body mismatch: got %x, want %x", rangeRec.Body.Bytes(), payload[:16])
	}

	// 3. Mid-stream seek Range returns exact byte slice
	seekReq := httptest.NewRequest(http.MethodGet, urlPath, nil)
	seekReq.Header.Set("Range", "bytes=24-63")
	seekRec := httptest.NewRecorder()
	handler.ServeHTTP(seekRec, seekReq)
	if seekRec.Code != http.StatusPartialContent {
		t.Fatalf("Range 24-63 status = %d, want 206", seekRec.Code)
	}
	if !bytes.Equal(seekRec.Body.Bytes(), payload[24:64]) {
		t.Fatalf("Range 24-63 body mismatch")
	}

	// 4. Out-of-bounds Range returns 416
	oobReq := httptest.NewRequest(http.MethodGet, urlPath, nil)
	oobReq.Header.Set("Range", "bytes=999999-")
	oobRec := httptest.NewRecorder()
	handler.ServeHTTP(oobRec, oobReq)
	if oobRec.Code != http.StatusRequestedRangeNotSatisfiable {
		t.Fatalf("OOB Range status = %d, want 416", oobRec.Code)
	}

	// 5. Missing video returns 404
	missRec := httptest.NewRecorder()
	handler.ServeHTTP(missRec, httptest.NewRequest(http.MethodGet, "/2026-12-11/missing/result.mp4", nil))
	if missRec.Code != http.StatusNotFound {
		t.Fatalf("missing GET status = %d, want 404", missRec.Code)
	}

	// 6. Multi-container video MIME registrations (.mp4, .mov, .webm, .mkv)
	for ext, wantPrefix := range map[string]string{
		".mp4":  "video/mp4",
		".mov":  "video/quicktime",
		".webm": "video/webm",
		".mkv":  "video/x-matroska",
	} {
		if got := mime.TypeByExtension(ext); !strings.HasPrefix(got, wantPrefix) {
			t.Fatalf("mime.TypeByExtension(%q) = %q, want prefix %q", ext, got, wantPrefix)
		}
	}

	// 7. Dynamic data-root switch serves files from the new root without re-registering the handler
	root2 := t.TempDir()
	switchedDir := filepath.Join(root2, "目录 空格")
	if err := os.MkdirAll(switchedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	switchedBody := []byte("switched-root-payload")
	if err := os.WriteFile(filepath.Join(switchedDir, "图 片.txt"), switchedBody, 0o644); err != nil {
		t.Fatal(err)
	}
	roots.Switch(root2)
	switchRec := httptest.NewRecorder()
	handler.ServeHTTP(switchRec, httptest.NewRequest(http.MethodGet, "/%E7%9B%AE%E5%BD%95%20%E7%A9%BA%E6%A0%BC/%E5%9B%BE%20%E7%89%87.txt", nil))
	if switchRec.Code != http.StatusOK {
		t.Fatalf("switched root GET status = %d, want 200", switchRec.Code)
	}
	if !bytes.Equal(switchRec.Body.Bytes(), switchedBody) {
		t.Fatalf("switched root body = %q, want %q", switchRec.Body.Bytes(), switchedBody)
	}
	if acao := switchRec.Header().Get("Access-Control-Allow-Origin"); acao != "*" {
		t.Fatalf("switched root ACAO = %q, want *", acao)
	}
	oldRec := httptest.NewRecorder()
	handler.ServeHTTP(oldRec, httptest.NewRequest(http.MethodGet, urlPath, nil))
	if oldRec.Code != http.StatusNotFound {
		t.Fatalf("old root path after switch status = %d, want 404", oldRec.Code)
	}
}
