package localservice

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"image"
	"image/color"
	"image/png"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/egoist/mygo"
	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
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
	if _, err := svc.ReadFile(filepath.Join(root, "2026-12-12", "nope", "remote.json")); err == nil || !strings.HasPrefix(err.Error(), localstore.KindMissing+":") {
		t.Fatalf("ReadFile(missing) err = %v, want %s: prefix", err, localstore.KindMissing)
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

	// 大写扩展名 .MP4 以及 .mov / .webm 的过滤器与默认名
	for _, tc := range []struct {
		name    string
		wantExt string
	}{
		{"CLIP.MP4", "mp4"},
		{"clip.mov", "mov"},
		{"clip.webm", "webm"},
		{"clip.mkv", "mkv"},
	} {
		src := filepath.Join(taskDir, tc.name)
		_ = os.WriteFile(src, videoBytes, 0o644)
		var gotCopyOpts, gotResultOpts mygo.SaveDialogOptions
		outCopy := filepath.Join(t.TempDir(), "copy-"+tc.name)
		saveDialog = func(opts mygo.SaveDialogOptions) (string, error) {
			gotCopyOpts = opts
			return outCopy, nil
		}
		if o, err := svc.SaveCopyAs(src); err != nil || !o.OK {
			t.Fatalf("SaveCopyAs(%s) = %+v, %v", tc.name, o, err)
		}
		if gotCopyOpts.DefaultPath != tc.name || len(gotCopyOpts.Filters) == 0 || gotCopyOpts.Filters[0].Name != "视频" || gotCopyOpts.Filters[0].Extensions[0] != tc.wantExt {
			t.Fatalf("SaveCopyAs(%s) opts = %+v", tc.name, gotCopyOpts)
		}
		outRes := filepath.Join(t.TempDir(), "res-"+tc.name)
		saveDialog = func(opts mygo.SaveDialogOptions) (string, error) {
			gotResultOpts = opts
			return outRes, nil
		}
		if o, err := svc.SaveResult(src); err != nil || !o.OK {
			t.Fatalf("SaveResult(%s) = %+v, %v", tc.name, o, err)
		}
		if gotResultOpts.DefaultPath != tc.name || len(gotResultOpts.Filters) == 0 || gotResultOpts.Filters[0].Name != "视频" || gotResultOpts.Filters[0].Extensions[0] != tc.wantExt {
			t.Fatalf("SaveResult(%s) opts = %+v", tc.name, gotResultOpts)
		}
	}

	// 取消与缺失视频提示不再误称为「图片」
	saveDialog = func(mygo.SaveDialogOptions) (string, error) { return "", nil }
	if o, err := svc.SaveResult(videoPath); err != nil || o.OK || o.Kind != "cancelled" {
		t.Fatalf("SaveResult(cancel) = %+v, %v", o, err)
	}
	saveDialog = func(mygo.SaveDialogOptions) (string, error) { return filepath.Join(t.TempDir(), "miss.mp4"), nil }
	for _, fn := range []struct {
		label string
		call  func(string) (Outcome, error)
	}{
		{"SaveCopyAs", svc.SaveCopyAs},
		{"SaveResult", svc.SaveResult},
	} {
		o, err := fn.call(filepath.Join(taskDir, "absent.mp4"))
		if err != nil || o.OK || o.Kind != localstore.KindMissing {
			t.Fatalf("%s(missing mp4) = %+v, %v", fn.label, o, err)
		}
		if !strings.Contains(o.Message, "视频") || strings.Contains(o.Message, "图片") {
			t.Fatalf("%s(missing mp4) message = %q", fn.label, o.Message)
		}
	}
}

func TestLocalServicePickVideo(t *testing.T) {
	root := t.TempDir()
	roots := dataroot.NewRoots(root)
	svc := New(localstore.NewFollowing(roots))

	origPick := pickVideoDialog
	t.Cleanup(func() { pickVideoDialog = origPick })

	mp4Bytes := []byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm', 0, 0, 2, 0, 'i', 's', 'o', 'm', 'm', 'p', '4', '1'}
	sum := sha256.Sum256(mp4Bytes)
	wantHash := hex.EncodeToString(sum[:])

	// 1. 取消返回 cancelled，并验证打开对话框使用视频扩展名过滤
	var capturedOpts mygo.OpenDialogOptions
	pickVideoDialog = func(opts mygo.OpenDialogOptions) ([]string, error) {
		capturedOpts = opts
		return nil, nil
	}
	if o, err := svc.PickVideo(); err != nil || o.OK || o.Kind != "cancelled" {
		t.Fatalf("PickVideo cancel = %+v, %v", o, err)
	}
	if capturedOpts.Multiple || len(capturedOpts.Filters) != 1 || capturedOpts.Filters[0].Name != "视频" {
		t.Fatalf("PickVideo dialog opts = %+v", capturedOpts)
	}

	// 2. 选择外部 mp4：流式导入到 导入参考图/<sha256>.mp4，再次选择同文件直接去重复用
	extDir := t.TempDir()
	extMP4 := filepath.Join(extDir, "take1.mp4")
	_ = os.WriteFile(extMP4, mp4Bytes, 0o644)
	pickVideoDialog = func(mygo.OpenDialogOptions) ([]string, error) { return []string{extMP4}, nil }
	o, err := svc.PickVideo()
	if err != nil || !o.OK || o.SHA256 != wantHash || o.Name != "take1.mp4" {
		t.Fatalf("PickVideo external = %+v, %v", o, err)
	}
	wantRel := "导入参考图/" + wantHash + ".mp4"
	if o.Path != wantRel {
		t.Fatalf("PickVideo external path = %q, want %q", o.Path, wantRel)
	}
	if got, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(wantRel))); err != nil || !bytes.Equal(got, mp4Bytes) {
		t.Fatalf("imported video mismatch: err=%v", err)
	}
	if o2, err := svc.PickVideo(); err != nil || !o2.OK || o2.Path != wantRel {
		t.Fatalf("PickVideo dedup second pick = %+v, %v", o2, err)
	}

	// 3. 选择已在数据根任务目录内的视频：直接复用相对路径，不复制
	taskDir := filepath.Join(root, "2026-12-11", "20261211T120000Z-vid00001")
	_ = os.MkdirAll(taskDir, 0o755)
	inRootVideo := filepath.Join(taskDir, "result.mp4")
	_ = os.WriteFile(inRootVideo, mp4Bytes, 0o644)
	pickVideoDialog = func(mygo.OpenDialogOptions) ([]string, error) { return []string{inRootVideo}, nil }
	o3, err := svc.PickVideo()
	if err != nil || !o3.OK || o3.Path != "2026-12-11/20261211T120000Z-vid00001/result.mp4" {
		t.Fatalf("PickVideo in-root reuse = %+v, %v", o3, err)
	}

	// 4. 拒绝无效扩展名、空文件与非视频容器头
	badExt := filepath.Join(extDir, "note.txt")
	_ = os.WriteFile(badExt, mp4Bytes, 0o644)
	pickVideoDialog = func(mygo.OpenDialogOptions) ([]string, error) { return []string{badExt}, nil }
	if o, err := svc.PickVideo(); err != nil || o.OK || o.Kind != localstore.KindInvalid {
		t.Fatalf("PickVideo bad ext = %+v, %v", o, err)
	}

	fakeMP4 := filepath.Join(extDir, "fake.mp4")
	_ = os.WriteFile(fakeMP4, []byte("not a video at all"), 0o644)
	pickVideoDialog = func(mygo.OpenDialogOptions) ([]string, error) { return []string{fakeMP4}, nil }
	if o, err := svc.PickVideo(); err != nil || o.OK || o.Kind != localstore.KindInvalid {
		t.Fatalf("PickVideo fake header = %+v, %v", o, err)
	}

	// HEIC 图片伪装成 .mp4 必须被拒绝
	heicAsMP4 := filepath.Join(extDir, "photo.mp4")
	_ = os.WriteFile(heicAsMP4, []byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'h', 'e', 'i', 'c', 0, 0, 0, 0, 'm', 'i', 'f', '1', 'h', 'e', 'i', 'c'}, 0o644)
	pickVideoDialog = func(mygo.OpenDialogOptions) ([]string, error) { return []string{heicAsMP4}, nil }
	if o, err := svc.PickVideo(); err != nil || o.OK || o.Kind != localstore.KindInvalid {
		t.Fatalf("PickVideo heic disguised as mp4 = %+v, %v", o, err)
	}

	// 5. 数据根迁移中拒绝外部导入
	roots.BeginMove()
	defer roots.EndMove()
	pickVideoDialog = func(mygo.OpenDialogOptions) ([]string, error) { return []string{extMP4}, nil }
	if o, err := svc.PickVideo(); err != nil || o.OK || o.Kind != localstore.KindMoving {
		t.Fatalf("PickVideo moving = %+v, %v", o, err)
	}
}

func TestLocalServiceRenameBoardText(t *testing.T) {
	root := t.TempDir()
	svc := New(localstore.New(root))

	firstBody := `{"format_version":2,"title":"旧名","nodes":[],"edges":[]}`
	created := svc.CreateBoard("旧名", firstBody)
	if !created.OK || created.Path == "" || created.Version == "" {
		t.Fatalf("CreateBoard = %+v", created)
	}
	updatedBody := `{"format_version":2,"title":"旧名-v2","nodes":[],"edges":[]}`
	updated := svc.WriteBoard(created.Path, updatedBody, BoardWriteOptions{Version: created.Version})
	if !updated.OK {
		t.Fatalf("WriteBoard = %+v", updated)
	}
	newBody := `{"format_version":2,"title":"新名","nodes":[],"edges":[]}`
	dst := filepath.Join(svc.BoardsDir(), "新名.ugcboard.json")
	sum := sha256.Sum256([]byte(newBody))
	wantVersion := hex.EncodeToString(sum[:])

	// 冲突：旧版本返回 KindConflict，原路径、正文与 .bak 不变，目标未创建
	if o := svc.RenameBoardText(created.Path, dst, created.Version, newBody); o.OK || o.Kind != localstore.KindConflict {
		t.Fatalf("stale RenameBoardText = %+v", o)
	}
	if _, err := os.Stat(dst); !os.IsNotExist(err) {
		t.Fatalf("stale rename created target: err=%v", err)
	}
	before, err := svc.ReadBoard(created.Path)
	if err != nil || before.Main == nil || *before.Main != updatedBody || before.Bak == nil || *before.Bak != firstBody || before.Version == nil || *before.Version != updated.Version {
		t.Fatalf("ReadBoard after stale = %+v, err=%v", before, err)
	}

	// 成功：改名与改标题一次提交，版本为新正文哈希，.bak 跟随
	renamed := svc.RenameBoardText(created.Path, dst, updated.Version, newBody)
	if !renamed.OK || renamed.Version != wantVersion {
		t.Fatalf("RenameBoardText = %+v, want version %s", renamed, wantVersion)
	}
	if _, err := os.Stat(created.Path); !os.IsNotExist(err) {
		t.Fatalf("old path still exists: err=%v", err)
	}
	after, err := svc.ReadBoard(dst)
	if err != nil || after.Main == nil || *after.Main != newBody || after.Bak == nil || *after.Bak != firstBody || after.Version == nil || *after.Version != renamed.Version {
		t.Fatalf("ReadBoard after rename = %+v, err=%v", after, err)
	}
}

func TestMetaReadsDistinguishMissingFromZeroByte(t *testing.T) {
	root := t.TempDir()
	svc := New(localstore.New(root))

	cases := []struct {
		name  string
		file  string
		read  func() (*string, error)
		write func(string) Outcome
	}{
		{"settings", "settings.json", svc.ReadSettings, svc.WriteSettings},
		{"ui-state", "ui-state.json", svc.ReadUiState, svc.WriteUiState},
		{"models-cache", "models-cache.json", svc.ReadModelsCache, svc.WriteModelsCache},
		{"capability-override", "capabilities.override.json", svc.ReadCapabilityOverride, nil},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got, err := tc.read(); err != nil || got != nil {
				t.Fatalf("missing %s = %v, %v; want nil, nil", tc.file, got, err)
			}
			metaPath := filepath.Join(root, localstore.MetaDir, tc.file)
			if err := os.MkdirAll(filepath.Dir(metaPath), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(metaPath, nil, 0o600); err != nil {
				t.Fatal(err)
			}
			gotZero, err := tc.read()
			if err != nil || gotZero == nil || *gotZero != "" {
				t.Fatalf("0-byte %s = %v, %v; want &\"\", nil", tc.file, gotZero, err)
			}
			const content = `{"ok":true}`
			if tc.write != nil {
				if o := tc.write(content); !o.OK {
					t.Fatalf("write %s = %+v", tc.file, o)
				}
			} else if err := os.WriteFile(metaPath, []byte(content), 0o600); err != nil {
				t.Fatal(err)
			}
			gotText, err := tc.read()
			if err != nil || gotText == nil || *gotText != content {
				t.Fatalf("populated %s = %v, %v; want %q", tc.file, gotText, err, content)
			}
		})
	}
}
