package localservice

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/localstore"
	"github.com/qinyuanj/kacha/desktop/internal/pathguard"
	"github.com/qinyuanj/kacha/desktop/internal/taskref"
)

const importedReferencesDir = "导入参考图"

var (
	videoExtensions = []string{"mp4", "mov", "webm", "mkv"}
	ebmlMagicBytes  = []byte{0x1a, 0x45, 0xdf, 0xa3}
	pickVideoDialog = func(opts mygo.OpenDialogOptions) ([]string, error) { return mygo.Dialog.Open(opts) }
)

type PickedVideoOutcome struct {
	Outcome
	Path   string `json:"path"`
	Name   string `json:"name"`
	SHA256 string `json:"sha256"`
}

func (s *Service) PickVideo() (PickedVideoOutcome, error) {
	paths, err := pickVideoDialog(mygo.OpenDialogOptions{
		Title:    "选择视频文件",
		Filters:  []mygo.FileFilter{{Name: "视频", Extensions: videoExtensions}},
		Multiple: false,
	})
	if err != nil {
		return PickedVideoOutcome{}, err
	}
	if len(paths) == 0 {
		return PickedVideoOutcome{Outcome: Outcome{OK: false, Kind: "cancelled", Message: "已取消选择视频"}}, nil
	}
	return s.importPickedVideo(paths[0]), nil
}

func (s *Service) importPickedVideo(pickedPath string) PickedVideoOutcome {
	cleanPath := filepath.Clean(pickedPath)
	base := filepath.Base(cleanPath)
	ext := strings.ToLower(strings.TrimPrefix(filepath.Ext(cleanPath), "."))
	if fail := validatePickedVideo(cleanPath, base, ext); fail != nil {
		return *fail
	}

	root := filepath.Clean(s.store.Root())
	if rel, ok := reusableRootVideoRel(root, cleanPath); ok {
		sum, err := hashFileStream(cleanPath)
		if err != nil {
			return pickedVideoFail(localstore.KindFailed, "读取视频校验和失败："+err.Error())
		}
		return PickedVideoOutcome{Outcome: Outcome{OK: true}, Path: rel, Name: base, SHA256: sum}
	}
	if s.store.Moving() {
		return pickedVideoFail(localstore.KindMoving, "正在迁移数据位置，完成前不能导入视频")
	}
	rel, sum, err := copyVideoToReferences(root, cleanPath, ext)
	if err != nil {
		return pickedVideoFail(localstore.KindFailed, fmt.Sprintf("导入视频失败：%v", err))
	}
	return PickedVideoOutcome{Outcome: Outcome{OK: true}, Path: rel, Name: base, SHA256: sum}
}

func validatePickedVideo(cleanPath, base, ext string) *PickedVideoOutcome {
	if !isVideoExt(ext) {
		out := pickedVideoFail(localstore.KindInvalid, "不支持的视频格式："+base)
		return &out
	}
	info, err := os.Stat(cleanPath)
	if err != nil {
		out := statVideoError(err, base)
		return &out
	}
	if info.IsDir() || info.Size() == 0 {
		out := pickedVideoFail(localstore.KindInvalid, "选中的视频文件不可用："+base)
		return &out
	}
	ok, err := hasVideoContainerHeader(cleanPath)
	if err != nil {
		out := pickedVideoFail(localstore.KindFailed, "读取视频文件失败："+err.Error())
		return &out
	}
	if !ok {
		out := pickedVideoFail(localstore.KindInvalid, "选中的文件不是有效的视频格式："+base)
		return &out
	}
	return nil
}

func statVideoError(err error, base string) PickedVideoOutcome {
	if os.IsNotExist(err) {
		return pickedVideoFail(localstore.KindMissing, "选中的视频不存在："+base)
	}
	if os.IsPermission(err) {
		return pickedVideoFail(localstore.KindFailed, "没有权限读取视频文件："+base)
	}
	return pickedVideoFail(localstore.KindFailed, "视频文件读不出来："+base)
}

func pickedVideoFail(kind, message string) PickedVideoOutcome {
	return PickedVideoOutcome{Outcome: Outcome{OK: false, Kind: kind, Message: message}}
}

func hasVideoContainerHeader(path string) (bool, error) {
	f, err := os.Open(path)
	if err != nil {
		return false, err
	}
	defer func() { _ = f.Close() }()
	buf := make([]byte, 64)
	n, err := f.Read(buf)
	if err != nil && err != io.EOF {
		return false, err
	}
	head := buf[:n]
	if len(head) >= 12 && string(head[4:8]) == "ftyp" {
		return true, nil
	}
	if len(head) >= 4 && bytes.HasPrefix(head, ebmlMagicBytes) {
		return true, nil
	}
	return false, nil
}

func reusableRootVideoRel(root, cleanPath string) (string, bool) {
	if !pathguard.Inside(root, cleanPath) {
		return "", false
	}
	if info, err := os.Lstat(cleanPath); err != nil || info.Mode()&os.ModeSymlink != 0 {
		return "", false
	}
	rel, err := filepath.Rel(root, cleanPath)
	if err != nil {
		return "", false
	}
	relSlash := filepath.ToSlash(rel)
	if _, ok := taskref.TaskDirOfRelPath(relSlash); ok {
		return relSlash, true
	}
	parts := strings.Split(relSlash, "/")
	if len(parts) == 2 && parts[0] == importedReferencesDir {
		return relSlash, true
	}
	return "", false
}

func hashFileStream(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	if _, err := io.Copy(h, f); err != nil {
		return "", err
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

func copyVideoToReferences(root, src, ext string) (string, string, error) {
	in, err := os.Open(src)
	if err != nil {
		return "", "", err
	}
	defer func() { _ = in.Close() }()

	refDir := filepath.Join(root, importedReferencesDir)
	if err := os.MkdirAll(refDir, 0o755); err != nil {
		return "", "", err
	}
	tmp, err := os.CreateTemp(refDir, ".kacha-video-*.tmp")
	if err != nil {
		return "", "", err
	}
	tmpPath := tmp.Name()
	done := false
	defer func() {
		_ = tmp.Close()
		if !done {
			_ = os.Remove(tmpPath)
		}
	}()

	h := sha256.New()
	if _, err := io.Copy(io.MultiWriter(tmp, h), in); err != nil {
		return "", "", err
	}
	if err := tmp.Sync(); err != nil {
		return "", "", err
	}
	if err := tmp.Close(); err != nil {
		return "", "", err
	}

	sum := hex.EncodeToString(h.Sum(nil))
	name := sum + "." + ext
	target := filepath.Join(refDir, name)
	if _, err := os.Stat(target); err == nil {
		return importedReferencesDir + "/" + name, sum, nil
	}
	if err := os.Rename(tmpPath, target); err != nil {
		return "", "", err
	}
	done = true
	return importedReferencesDir + "/" + name, sum, nil
}
