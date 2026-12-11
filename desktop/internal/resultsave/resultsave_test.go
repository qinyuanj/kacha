package resultsave

import (
	"archive/zip"
	"os"
	"path/filepath"
	"testing"
)

func TestSaveResultPlainLayeredAndGuards(t *testing.T) {
	root := t.TempDir()
	td := filepath.Join(root, "2026-01-01", "20260101T000000Z-aaaa1111")
	_ = os.MkdirAll(td, 0o755)
	src := filepath.Join(td, "result.png")
	_ = os.WriteFile(src, []byte("BASE"), 0o644)

	// 无图层：直接复制单图
	outImg := filepath.Join(t.TempDir(), "out.png")
	if err := SaveResult(root, src, outImg); err != nil {
		t.Fatalf("plain save: %v", err)
	}
	if got, _ := os.ReadFile(outImg); string(got) != "BASE" {
		t.Fatalf("plain bytes = %q", got)
	}

	// 有 layers.json：打包为 zip
	_ = os.WriteFile(filepath.Join(td, "layer_01.png"), []byte("L1"), 0o644)
	_ = os.WriteFile(filepath.Join(td, "layers.json"), []byte(`{"format_version":1,"layers":[{"file":"layer_01.png","z_index":1}]}`), 0o644)
	if !filepath.IsLocal(SuggestedName(root, src)) {
		t.Fatalf("SuggestedName = %q", SuggestedName(root, src))
	}
	outZip := filepath.Join(t.TempDir(), "out.zip")
	if err := SaveResult(root, src, outZip); err != nil {
		t.Fatalf("zip save: %v", err)
	}
	zr, err := zip.OpenReader(outZip)
	if err != nil || len(zr.File) < 2 {
		t.Fatalf("zip = %v, %v", zr, err)
	}
	_ = zr.Close()

	// 缺失与越界明确报错
	if err := SaveResult(root, filepath.Join(root, "missing.png"), filepath.Join(t.TempDir(), "x.png")); err == nil || err.Kind != KindMissing {
		t.Fatalf("missing = %v", err)
	}
	if err := SaveResult(root, filepath.Join(filepath.Dir(root), "escape.png"), filepath.Join(t.TempDir(), "x.png")); err == nil || err.Kind != KindForbidden {
		t.Fatalf("outside = %v", err)
	}
}
