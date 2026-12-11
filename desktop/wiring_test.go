package main

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo"
	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/feedbackauth"
	"github.com/qinyuanj/kacha/desktop/internal/gateway"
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
}
