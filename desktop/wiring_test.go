package main

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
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
