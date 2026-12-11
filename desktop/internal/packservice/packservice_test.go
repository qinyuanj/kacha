package packservice

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/egoist/mygo"
	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/packexport"
)

func TestPackServiceExportImportAndFollowRoot(t *testing.T) {
	r1, r2 := t.TempDir(), t.TempDir()
	roots := dataroot.NewRoots(r1)
	svc := NewFollowing(roots)

	spec := packexport.Spec{
		Texts: []packexport.TextEntry{
			{Entry: "manifest.json", Text: `{"pack_format_version":2,"app_version":"1.8.6","boards":["画板/a.ugcboard.json"],"duplicates":{}}`},
			{Entry: "画板/a.ugcboard.json", Text: `{"format_version":2,"title":"a","nodes":[],"edges":[]}`},
		},
	}
	target := filepath.Join(t.TempDir(), "a.ugcpack")

	origSave, origOver := exportSaveDialog, exportOverwriteDialog
	t.Cleanup(func() { exportSaveDialog = origSave; exportOverwriteDialog = origOver })
	exportSaveDialog = func(mygo.SaveDialogOptions) (string, error) { return target, nil }
	exportOverwriteDialog = func(string) (bool, error) { return true, nil }

	picked, err := svc.PickExport("a.ugcpack")
	if err != nil || picked.Path != target {
		t.Fatalf("PickExport = %+v, %v", picked, err)
	}
	if o := svc.Export(target, spec, false); !o.OK {
		t.Fatalf("Export start = %+v", o)
	}
	for i := 0; i < 100 && svc.ExportSnapshot().Running; i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if snap := svc.ExportSnapshot(); snap.Outcome == nil || !snap.Outcome.OK {
		t.Fatalf("ExportSnapshot = %+v", snap)
	}

	// 切换到 r2 后导入该包
	roots.Switch(r2)
	if svc.Root() != r2 {
		t.Fatalf("Root = %q", svc.Root())
	}
	if o := svc.Start(filepath.Join(t.TempDir(), "missing.ugcpack")); o.OK {
		t.Fatal("expected missing pack failure")
	}
	if o := svc.Start(target); !o.OK {
		t.Fatalf("Start = %+v", o)
	}
	for i := 0; i < 100 && svc.Snapshot().Running; i++ {
		time.Sleep(10 * time.Millisecond)
	}
	if snap := svc.Snapshot(); snap.Outcome == nil || !snap.Outcome.OK {
		t.Fatalf("Snapshot = %+v", snap)
	}
	// 迁移期间拒绝打包操作
	if !roots.BeginMove() {
		t.Fatal("BeginMove")
	}
	if o := svc.Start(target); o.OK || o.Kind != "moving" {
		t.Fatalf("moving Start = %+v", o)
	}
	roots.EndMove()
	_ = os.Remove(target)
}
