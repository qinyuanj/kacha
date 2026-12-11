package localservice

import (
	"bytes"
	"encoding/base64"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"testing"

	"github.com/egoist/mygo"
	"github.com/qinyuanj/kacha/desktop/internal/localstore"
)

func pngBytes(alpha bool) []byte {
	img := image.NewNRGBA(image.Rect(0, 0, 2, 2))
	a := uint8(255)
	if alpha {
		a = 128
	}
	img.Set(0, 0, color.NRGBA{R: 10, G: 20, B: 30, A: a})
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}

func TestLocalServiceBoardsFilesMediaAndDialogs(t *testing.T) {
	root := t.TempDir()
	svc := New(localstore.New(root))

	// 创建画板与列表
	created := svc.CreateBoard("测试", `{"format_version":2,"title":"测试","nodes":[],"edges":[]}`)
	if !created.OK || created.Path == "" || created.Version == "" {
		t.Fatalf("CreateBoard = %+v", created)
	}
	if o := svc.WriteBoard(created.Path, "x", BoardWriteOptions{CreateOnly: true}); o.OK || o.Kind != localstore.KindAlreadyExist {
		t.Fatalf("createOnly conflict = %+v", o)
	}
	listing, err := svc.ListBoards()
	if err != nil || len(listing.Boards) != 1 || listing.Slots.Used != 1 {
		t.Fatalf("ListBoards = %+v, err=%v", listing, err)
	}

	// WriteNewFileBase64 / ReadFile / InspectImage / 越界拒绝
	imgPath := filepath.Join(root, "导入参考图", "a.png")
	raw := pngBytes(true)
	if o, err := svc.WriteNewFileBase64(imgPath, base64.StdEncoding.EncodeToString(raw)); err != nil || !o.OK {
		t.Fatalf("WriteNewFileBase64 = %+v, %v", o, err)
	}
	if _, err := svc.WriteNewFileBase64(imgPath, "!!!not-base64"); err == nil {
		t.Fatal("expected bad base64 error")
	}
	if b64, err := svc.ReadFile(imgPath); err != nil || b64 != base64.StdEncoding.EncodeToString(raw) {
		t.Fatalf("ReadFile = %v", err)
	}
	if _, err := svc.ReadFile(filepath.Join(filepath.Dir(root), "escape.png")); err == nil {
		t.Fatal("expected outside root error")
	}
	info, err := svc.InspectImage(imgPath)
	if err != nil || info.Width != 2 || info.Height != 2 || !info.HasAlpha {
		t.Fatalf("InspectImage = %+v, %v", info, err)
	}

	// PickImages / SaveCopyAs / SaveResult（替身系统对话框）
	extImg := filepath.Join(t.TempDir(), "pick.png")
	_ = os.WriteFile(extImg, raw, 0o644)
	origPick, origSave := pickImagesDialog, saveDialog
	t.Cleanup(func() { pickImagesDialog = origPick; saveDialog = origSave })

	pickImagesDialog = func(mygo.OpenDialogOptions) ([]string, error) { return []string{extImg}, nil }
	picked, err := svc.PickImages(true)
	if err != nil || len(picked) != 1 || picked[0].Name != "pick.png" {
		t.Fatalf("PickImages = %+v, %v", picked, err)
	}
	pickImagesDialog = func(mygo.OpenDialogOptions) ([]string, error) { return nil, nil }
	if picked, err := svc.PickImages(false); err != nil || len(picked) != 0 {
		t.Fatalf("PickImages cancel = %+v, %v", picked, err)
	}

	outTarget := filepath.Join(t.TempDir(), "saved.png")
	saveDialog = func(mygo.SaveDialogOptions) (string, error) { return outTarget, nil }
	if o, err := svc.SaveCopyAs(imgPath); err != nil || !o.OK {
		t.Fatalf("SaveCopyAs = %+v, %v", o, err)
	}
	if got, err := os.ReadFile(outTarget); err != nil || !bytes.Equal(got, raw) {
		t.Fatalf("saved copy mismatch")
	}
	saveDialog = func(mygo.SaveDialogOptions) (string, error) { return filepath.Join(t.TempDir(), "saved2.png"), nil }
	if o, err := svc.SaveResult(imgPath); err != nil || !o.OK {
		t.Fatalf("SaveResult = %+v, %v", o, err)
	}
	saveDialog = func(mygo.SaveDialogOptions) (string, error) { return "", nil }
	if o, err := svc.SaveCopyAs(imgPath); err != nil || o.Kind != "cancelled" {
		t.Fatalf("SaveCopyAs cancel = %+v, %v", o, err)
	}
	saveDialog = func(mygo.SaveDialogOptions) (string, error) { return filepath.Join(t.TempDir(), "saved3.png"), nil }
	if o, err := svc.SaveResult(filepath.Join(root, "missing.png")); err != nil || o.Kind != "missing" {
		t.Fatalf("SaveResult missing = %+v, %v", o, err)
	}
}

func TestLocalServiceVideoSaveAndOpenTaskDir(t *testing.T) {
	root := t.TempDir()
	svc := New(localstore.New(root))

	taskDir := filepath.Join(root, "2026-12-11", "20261211T120000Z-vid00001")
	if err := os.MkdirAll(taskDir, 0o755); err != nil {
		t.Fatal(err)
	}
	videoPath := filepath.Join(taskDir, "result.mp4")
	videoBytes := []byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm', 0, 0, 2, 0, 'i', 's', 'o', 'm', 'm', 'p', '4', '1'}
	if err := os.WriteFile(videoPath, videoBytes, 0o644); err != nil {
		t.Fatal(err)
	}

	origSave, origShow, origOpen := saveDialog, showItemInFolder, openPath
	t.Cleanup(func() {
		saveDialog = origSave
		showItemInFolder = origShow
		openPath = origOpen
	})

	// SaveCopyAs on .mp4 uses video filter and streams exact bytes
	var copyFilter mygo.FileFilter
	copyTarget := filepath.Join(t.TempDir(), "copied.mp4")
	saveDialog = func(opts mygo.SaveDialogOptions) (string, error) {
		if len(opts.Filters) > 0 {
			copyFilter = opts.Filters[0]
		}
		return copyTarget, nil
	}
	if o, err := svc.SaveCopyAs(videoPath); err != nil || !o.OK {
		t.Fatalf("SaveCopyAs(.mp4) = %+v, %v", o, err)
	}
	if copyFilter.Name != "视频" || len(copyFilter.Extensions) != 1 || copyFilter.Extensions[0] != "mp4" {
		t.Fatalf("SaveCopyAs(.mp4) filter = %+v", copyFilter)
	}
	if got, err := os.ReadFile(copyTarget); err != nil || !bytes.Equal(got, videoBytes) {
		t.Fatalf("copied mp4 mismatch: err=%v", err)
	}

	// SaveResult on .mp4 uses video filter
	var resultFilter mygo.FileFilter
	resultTarget := filepath.Join(t.TempDir(), "result-out.mp4")
	saveDialog = func(opts mygo.SaveDialogOptions) (string, error) {
		if len(opts.Filters) > 0 {
			resultFilter = opts.Filters[0]
		}
		return resultTarget, nil
	}
	if o, err := svc.SaveResult(videoPath); err != nil || !o.OK {
		t.Fatalf("SaveResult(.mp4) = %+v, %v", o, err)
	}
	if resultFilter.Name != "视频" || len(resultFilter.Extensions) != 1 || resultFilter.Extensions[0] != "mp4" {
		t.Fatalf("SaveResult(.mp4) filter = %+v", resultFilter)
	}

	// OpenTaskDir highlights existing file in folder
	var shown, opened string
	showItemInFolder = func(p string) { shown = p }
	openPath = func(p string) error { opened = p; return nil }
	if o, err := svc.OpenTaskDir(videoPath); err != nil || !o.OK || shown != videoPath || opened != "" {
		t.Fatalf("OpenTaskDir(existing) = %+v, err=%v, shown=%q, opened=%q", o, err, shown, opened)
	}

	// OpenTaskDir falls back to opening parent task directory when video file is missing
	shown, opened = "", ""
	missingVideo := filepath.Join(taskDir, "gone.mp4")
	if o, err := svc.OpenTaskDir(missingVideo); err != nil || !o.OK || opened != taskDir || shown != "" {
		t.Fatalf("OpenTaskDir(missing file, existing dir) = %+v, err=%v, opened=%q", o, err, opened)
	}

	// OpenTaskDir reports missing when neither file nor parent task dir exists
	missingTask := filepath.Join(root, "2026-12-11", "does-not-exist", "result.mp4")
	if o, err := svc.OpenTaskDir(missingTask); err != nil || o.OK || o.Kind != localstore.KindMissing {
		t.Fatalf("OpenTaskDir(missing dir) = %+v, %v", o, err)
	}

	// OpenTaskDir rejects path escaping data root
	if _, err := svc.OpenTaskDir(filepath.Join(filepath.Dir(root), "escape.mp4")); err == nil {
		t.Fatal("expected OpenTaskDir outside root to fail")
	}
}
