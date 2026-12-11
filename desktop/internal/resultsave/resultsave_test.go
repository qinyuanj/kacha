package resultsave

import (
	"archive/zip"
	"bytes"
	"os"
	"path/filepath"
	"strings"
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

func TestSaveResultVideoAndGuards(t *testing.T) {
	root := t.TempDir()
	td := filepath.Join(root, "2026-12-11", "20261211T120000Z-vid00001")
	_ = os.MkdirAll(td, 0o755)
	mp4Bytes := []byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm', 0, 0, 2, 0, 'i', 's', 'o', 'm', 'm', 'p', '4', '1'}
	srcMP4 := filepath.Join(td, "result.mp4")
	_ = os.WriteFile(srcMP4, mp4Bytes, 0o644)
	// 即使同目录存在 layers.json，视频结果也只导出视频本身、不打成图层 zip
	_ = os.WriteFile(filepath.Join(td, "layer_01.png"), []byte("L1"), 0o644)
	_ = os.WriteFile(filepath.Join(td, "layers.json"), []byte(`{"format_version":1,"layers":[{"file":"layer_01.png","z_index":1}]}`), 0o644)

	if got := SuggestedName(root, srcMP4); got != "result.mp4" {
		t.Fatalf("SuggestedName(mp4) = %q, want result.mp4", got)
	}
	outMP4 := filepath.Join(t.TempDir(), "saved.mp4")
	if err := SaveResult(root, srcMP4, outMP4); err != nil {
		t.Fatalf("SaveResult(mp4): %v", err)
	}
	if got, _ := os.ReadFile(outMP4); !bytes.Equal(got, mp4Bytes) {
		t.Fatalf("saved mp4 bytes mismatch")
	}

	// 支持 mov / webm
	for _, name := range []string{"clip.mov", "clip.webm"} {
		src := filepath.Join(td, name)
		data := []byte("DATA-" + name)
		_ = os.WriteFile(src, data, 0o644)
		if got := SuggestedName(root, src); got != name {
			t.Fatalf("SuggestedName(%s) = %q", name, got)
		}
		out := filepath.Join(t.TempDir(), name)
		if err := SaveResult(root, src, out); err != nil {
			t.Fatalf("SaveResult(%s): %v", name, err)
		}
		if got, _ := os.ReadFile(out); !bytes.Equal(got, data) {
			t.Fatalf("saved %s mismatch", name)
		}
	}

	// 缺失视频报错称「视频」而非「图片」
	missingErr := SaveResult(root, filepath.Join(td, "missing.mp4"), filepath.Join(t.TempDir(), "m.mp4"))
	if missingErr == nil || missingErr.Kind != KindMissing {
		t.Fatalf("missing mp4 = %v", missingErr)
	}
	if !strings.Contains(missingErr.Message, "视频") || strings.Contains(missingErr.Message, "图片") {
		t.Fatalf("missing mp4 message should refer to video, got %q", missingErr.Message)
	}

	// 目标已存在拒绝覆盖；越界与目录拒绝
	if err := SaveResult(root, srcMP4, outMP4); err == nil || err.Kind != KindFailed {
		t.Fatalf("existing target = %v", err)
	}
	if err := SaveResult(root, filepath.Join(filepath.Dir(root), "escape.mp4"), filepath.Join(t.TempDir(), "x.mp4")); err == nil || err.Kind != KindForbidden {
		t.Fatalf("outside mp4 = %v", err)
	}
	if err := SaveResult(root, td, filepath.Join(t.TempDir(), "dir.mp4")); err == nil || err.Kind != KindMissing {
		t.Fatalf("dir source = %v", err)
	}
}
