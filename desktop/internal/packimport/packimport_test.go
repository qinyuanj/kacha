package packimport

import (
	"archive/zip"
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/localstore"
)

func makePack(t *testing.T, entries map[string]string, symlinks ...string) string {
	t.Helper()
	path := filepath.Join(t.TempDir(), "test.ugcpack")
	f, err := os.Create(path)
	if err != nil {
		t.Fatal(err)
	}
	zw := zip.NewWriter(f)
	for name, body := range entries {
		w, err := zw.Create(name)
		if err != nil {
			t.Fatal(err)
		}
		_, _ = w.Write([]byte(body))
	}
	for _, name := range symlinks {
		h := &zip.FileHeader{Name: name}
		h.SetMode(os.ModeSymlink | 0o777)
		w, _ := zw.CreateHeader(h)
		_, _ = w.Write([]byte("/etc/passwd"))
	}
	_ = zw.Close()
	_ = f.Close()
	return path
}

func manifestJSON(ver int, boards []string, dups map[string]string) string {
	b, _ := json.Marshal(map[string]any{"pack_format_version": ver, "app_version": "1.8.6", "boards": boards, "duplicates": dups})
	return string(b)
}

func TestImportRoundTripDedupAndConflict(t *testing.T) {
	root := t.TempDir()
	td := "2026-01-01/20260101T000000Z-aaaa1111"
	pack := makePack(t, map[string]string{
		"manifest.json":       manifestJSON(2, []string{"画板/角色.ugcboard.json"}, map[string]string{"导入参考图/dup.png": td + "/result.png"}),
		"画板/角色.ugcboard.json": `{"format_version":2,"title":"角色","nodes":[],"edges":[]}`,
		td + "/task.json":     `{"task_id":"20260101T000000Z-aaaa1111"}`,
		td + "/result.png":    "PNGDATA",
	})

	im := New(root)
	rep, err := im.Import(pack)
	if err != nil {
		t.Fatalf("import failed: %v", err)
	}
	if rep.Imported != 1 || len(rep.Boards) != 1 {
		t.Fatalf("unexpected report: %+v", rep)
	}
	// v2 去重条目已还原
	got, err := os.ReadFile(filepath.Join(root, "导入参考图", "dup.png"))
	if err != nil || string(got) != "PNGDATA" {
		t.Fatalf("restored dup = %q, err=%v", got, err)
	}

	// 同包二次导入：相同 task.json 跳过、画板生成新名不覆盖
	rep2, err := im.Import(pack)
	if err != nil || rep2.Skipped != 1 || len(rep2.Boards) != 1 || rep2.Boards[0] == rep.Boards[0] {
		t.Fatalf("second import = %+v, err=%v", rep2, err)
	}

	// 冲突任务目录：不覆盖本机已有文件
	packConflict := makePack(t, map[string]string{
		"manifest.json":       manifestJSON(2, []string{"画板/冲突.ugcboard.json"}, nil),
		"画板/冲突.ugcboard.json": `{"format_version":2,"title":"冲突","nodes":[],"edges":[]}`,
		td + "/task.json":     `{"task_id":"20260101T000000Z-aaaa1111","prompt":"diff"}`,
		td + "/result.png":    "NEWDATA",
	})
	rep3, err := im.Import(packConflict)
	if err != nil || len(rep3.Conflicts) == 0 {
		t.Fatalf("conflict import = %+v, err=%v", rep3, err)
	}
	localBytes, _ := os.ReadFile(filepath.Join(root, filepath.FromSlash(td), "result.png"))
	if string(localBytes) != "PNGDATA" {
		t.Fatalf("conflict overwrote local file: %q", localBytes)
	}
}

func TestImportRejectsUnsafeCorruptNewerCancelAndSlotsFull(t *testing.T) {
	cases := []struct {
		name     string
		entries  map[string]string
		symlinks []string
		wantKind string
	}{
		{"traversal", map[string]string{"../evil.txt": "x", "manifest.json": manifestJSON(2, nil, nil)}, nil, KindCorrupt},
		{"symlink", map[string]string{"manifest.json": manifestJSON(2, nil, nil)}, []string{"link.png"}, KindCorrupt},
		{"badManifest", map[string]string{"manifest.json": "{bad"}, nil, KindCorrupt},
		{"newer", map[string]string{"manifest.json": manifestJSON(99, []string{"画板/a.ugcboard.json"}, nil)}, nil, KindNewer},
		{"incompleteTaskDir", map[string]string{"manifest.json": manifestJSON(2, []string{"画板/a.ugcboard.json"}, nil), "画板/a.ugcboard.json": `{}`, "2026-01-01/20260101T000000Z-aaaa1111/result.png": "x"}, nil, KindCorrupt},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			pack := makePack(t, tc.entries, tc.symlinks...)
			_, err := New(t.TempDir()).Import(pack)
			var pe *Error
			if !errors.As(err, &pe) || pe.Kind != tc.wantKind {
				t.Fatalf("got err=%v, want kind=%q", err, tc.wantKind)
			}
		})
	}

	// 取消
	pack := makePack(t, map[string]string{
		"manifest.json":      manifestJSON(2, []string{"画板/a.ugcboard.json"}, nil),
		"画板/a.ugcboard.json": `{"format_version":2,"title":"a","nodes":[],"edges":[]}`,
	})
	im := New(t.TempDir())
	im.OnCancel(func() bool { return true })
	if _, err := im.Import(pack); err == nil || !strings.Contains(err.Error(), "取消") {
		var pe *Error
		if !errors.As(err, &pe) || pe.Kind != KindCancelled {
			t.Fatalf("cancel err = %v", err)
		}
	}

	// 画板位满拒绝
	root := t.TempDir()
	st := localstore.New(root)
	for i := 0; i < localstore.BoardSlots; i++ {
		if _, r := st.CreateBoard("b", `{}`); !r.OK {
			t.Fatal(r)
		}
	}
	_, err := New(root).Import(pack)
	var pe *Error
	if !errors.As(err, &pe) || pe.Kind != KindSlotsFull {
		t.Fatalf("slotsFull err = %v", err)
	}
}

func TestImportMissingVideoReportsFileMissing(t *testing.T) {
	root := t.TempDir()
	boardJSON := `{"format_version":2,"title":"视频缺失","nodes":[{"id":"v1","type":"result","media_type":"video","path":"2026-12-11/20261211T120000Z-vid00001/result.mp4","poster":"2026-12-11/20261211T120000Z-vid00001/poster.jpg"}],"edges":[]}`
	pack := makePack(t, map[string]string{
		"manifest.json":          manifestJSON(2, []string{"画板/视频缺失.ugcboard.json"}, nil),
		"画板/视频缺失.ugcboard.json": boardJSON,
	})
	rep, err := New(root).Import(pack)
	if err != nil {
		t.Fatalf("import missing video: %v", err)
	}
	if len(rep.Missing) != 1 || rep.Missing[0] != "2026-12-11/20261211T120000Z-vid00001/result.mp4" {
		t.Fatalf("missing = %+v", rep.Missing)
	}
	if strings.Contains(rep.Message, "图片缺失") || !strings.Contains(rep.Message, "文件缺失") {
		t.Fatalf("missing video message should not say 图片缺失, got %q", rep.Message)
	}
}
