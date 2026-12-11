package videomedia

import (
	"os"
	"path/filepath"
	"testing"
)

func TestExtensionsAndPathChecks(t *testing.T) {
	exts := Extensions()
	want := []string{"mp4", "mov", "webm", "mkv"}
	if len(exts) != len(want) {
		t.Fatalf("Extensions() = %v, want %v", exts, want)
	}
	for i := range want {
		if exts[i] != want[i] {
			t.Fatalf("Extensions()[%d] = %q, want %q", i, exts[i], want[i])
		}
	}
	// Mutating returned slice must not affect future calls.
	exts[0] = "tampered"
	if Extensions()[0] != "mp4" {
		t.Fatal("Extensions() returned shared backing array")
	}

	for _, okExt := range []string{".mp4", "mp4", ".MP4", "MOV", ".webm", ".mkv"} {
		if !IsVideoExt(okExt) {
			t.Errorf("IsVideoExt(%q) = false, want true", okExt)
		}
	}
	for _, badExt := range []string{"", ".png", "jpg", ".heic", ".txt"} {
		if IsVideoExt(badExt) {
			t.Errorf("IsVideoExt(%q) = true, want false", badExt)
		}
	}
	if !IsVideoPath("2026-12-11/t1/RESULT.MOV") || IsVideoPath("2026-12-11/t1/result.png") {
		t.Fatal("IsVideoPath mismatch")
	}

	types := MIMETypes()
	wantMIME := map[string]string{
		".mp4":  "video/mp4",
		".mov":  "video/quicktime",
		".webm": "video/webm",
		".mkv":  "video/x-matroska",
	}
	for ext, mimeType := range wantMIME {
		if types[ext] != mimeType {
			t.Errorf("MIMETypes()[%q] = %q, want %q", ext, types[ext], mimeType)
		}
	}
}

func TestSniffContainerAndRejectsHEIC(t *testing.T) {
	mp4 := []byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm', 0, 0, 2, 0, 'i', 's', 'o', 'm', 'm', 'p', '4', '1'}
	mov := []byte{0x00, 0x00, 0x00, 0x14, 'f', 't', 'y', 'p', 'q', 't', ' ', ' ', 0, 0, 0, 0, 'q', 't', ' ', ' '}
	webm := []byte{0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x84, 'w', 'e', 'b', 'm'}
	mkv := []byte{0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x86, 0x81, 0x01, 0x42, 0x82, 0x88, 'm', 'a', 't', 'r', 'o', 's', 'k', 'a'}
	heic := []byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'h', 'e', 'i', 'c', 0, 0, 0, 0, 'm', 'i', 'f', '1', 'h', 'e', 'i', 'c'}
	avif := []byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'a', 'v', 'i', 'f', 0, 0, 0, 0, 'm', 'i', 'f', '1', 'a', 'v', 'i', 'f'}
	badEBML := []byte{0x1a, 0x45, 0xdf, 0xa3, 0x9f, 0x42, 0x82, 0x84, 'o', 't', 'h', 'r'}

	cases := []struct {
		name string
		data []byte
		want string
	}{
		{"mp4", mp4, "mp4"},
		{"mov", mov, "mov"},
		{"webm", webm, "webm"},
		{"mkv", mkv, "mkv"},
		{"heic-rejected", heic, ""},
		{"avif-rejected", avif, ""},
		{"bad-ebml-rejected", badEBML, ""},
		{"plain-text", []byte("hello world"), ""},
	}
	for _, tc := range cases {
		if got := SniffContainer(tc.data); got != tc.want {
			t.Errorf("SniffContainer(%s) = %q, want %q", tc.name, got, tc.want)
		}
	}

	dir := t.TempDir()
	heicAsMP4 := filepath.Join(dir, "disguised.mp4")
	if err := os.WriteFile(heicAsMP4, heic, 0o644); err != nil {
		t.Fatal(err)
	}
	if ok, err := HasVideoContainerHeader(heicAsMP4); err != nil || ok {
		t.Fatalf("HasVideoContainerHeader(heic as .mp4) = (%v, %v), want (false, nil)", ok, err)
	}

	realMKV := filepath.Join(dir, "clip.mkv")
	if err := os.WriteFile(realMKV, mkv, 0o644); err != nil {
		t.Fatal(err)
	}
	if ok, err := HasVideoContainerHeader(realMKV); err != nil || !ok {
		t.Fatalf("HasVideoContainerHeader(mkv) = (%v, %v), want (true, nil)", ok, err)
	}
}
