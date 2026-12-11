package packexport

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/packimport"
)

func TestFactsExportOverwriteAndRoundTrip(t *testing.T) {
	root := t.TempDir()
	td := "2026-01-01/20260101T000000Z-aaaa1111"
	_ = os.MkdirAll(filepath.Join(root, filepath.FromSlash(td)), 0o755)
	_ = os.WriteFile(filepath.Join(root, filepath.FromSlash(td), "task.json"), []byte(`{"task_id":"20260101T000000Z-aaaa1111"}`), 0o644)
	_ = os.WriteFile(filepath.Join(root, filepath.FromSlash(td), "result.png"), []byte("PNG"), 0o644)

	spec := Spec{
		Texts: []TextEntry{
			{Entry: "manifest.json", Text: `{"pack_format_version":2,"app_version":"1.8.6","boards":["画板/a.ugcboard.json"],"duplicates":{}}`},
			{Entry: "画板/a.ugcboard.json", Text: `{"format_version":2,"title":"a","nodes":[],"edges":[]}`},
		},
		TaskDirs: []string{td},
	}
	facts, perr := Facts(root, spec)
	if perr != nil || len(facts) != 2 {
		t.Fatalf("Facts = %+v, %v", facts, perr)
	}

	target := filepath.Join(t.TempDir(), "out.ugcpack")
	res, perr := Export(root, target, spec, false, nil, nil)
	if perr != nil || res.TaskDirs != 1 || res.Bytes == 0 {
		t.Fatalf("Export = %+v, %v", res, perr)
	}
	// 未确认覆盖拒绝覆盖已有文件；确认覆盖成功
	if _, perr := Export(root, target, spec, false, nil, nil); perr == nil {
		t.Fatal("expected refusal without overwrite")
	}
	if _, perr := Export(root, target, spec, true, nil, nil); perr != nil {
		t.Fatalf("overwrite export: %v", perr)
	}
	// 取消不留半成品
	cancelledTarget := filepath.Join(t.TempDir(), "cancel.ugcpack")
	if _, perr := Export(root, cancelledTarget, spec, false, nil, func() bool { return true }); perr == nil || perr.Kind != KindCancelled {
		t.Fatalf("cancel = %v", perr)
	}
	if _, err := os.Stat(cancelledTarget); !os.IsNotExist(err) {
		t.Fatal("cancelled target left behind")
	}
	// 导出包可直接导入新数据根
	rep, err := packimport.New(t.TempDir()).Import(target)
	if err != nil || rep.Imported != 1 || len(rep.Boards) != 1 {
		t.Fatalf("roundtrip import = %+v, %v", rep, err)
	}
}
