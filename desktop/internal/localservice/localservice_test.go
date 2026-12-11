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
