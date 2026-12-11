package resultsave

import (
	"archive/zip"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"sort"
	"strings"

	"github.com/qinyuanj/kacha/desktop/internal/pathguard"
)

const (
	KindMissing   = "missing"
	KindForbidden = "forbidden"
	KindFailed    = "failed"
)

type Error struct {
	Kind    string
	Message string
}

func (e *Error) Error() string { return e.Message }

func missingf(format string, args ...any) *Error {
	return &Error{Kind: KindMissing, Message: fmt.Sprintf(format, args...)}
}

func failedf(format string, args ...any) *Error {
	return &Error{Kind: KindFailed, Message: fmt.Sprintf(format, args...)}
}

type zipItem struct {
	name string
	path string
}

func isVideoExt(ext string) bool {
	switch strings.ToLower(strings.TrimPrefix(ext, ".")) {
	case "mp4", "mov", "webm", "mkv":
		return true
	default:
		return false
	}
}

func resultNoun(path string) string {
	if isVideoExt(filepath.Ext(path)) {
		return "结果视频"
	}
	return "结果图片"
}

func SaveResult(root, src, target string) *Error {
	if !pathguard.Inside(root, src) {
		return &Error{Kind: KindForbidden, Message: "结果不在数据根内，不能另存"}
	}
	noun := resultNoun(src)
	info, err := os.Lstat(src)
	if err != nil {
		if os.IsPermission(err) {
			return failedf("没有权限读取%s：%s", noun, filepath.Base(src))
		}
		return missingf("%s读不出来：%s", noun, filepath.Base(src))
	}
	if info.IsDir() || info.Mode()&os.ModeSymlink != 0 {
		return missingf("%s读不出来：%s", noun, filepath.Base(src))
	}
	if isVideoExt(filepath.Ext(src)) {
		return copyTo(src, target)
	}
	layers, failure := layerItems(src)
	if failure != nil {
		return failure
	}
	if len(layers) == 0 {
		return copyTo(src, target)
	}
	items := append([]zipItem{{name: filepath.Base(src), path: src}}, layers...)
	return writeZip(target, items)
}

func SuggestedName(root, src string) string {
	if !isVideoExt(filepath.Ext(src)) && pathguard.Inside(root, src) {
		if layers, failure := layerItems(src); failure == nil && len(layers) > 0 {
			return filepath.Base(filepath.Dir(src)) + ".zip"
		}
	}
	return filepath.Base(src)
}

func layerItems(result string) ([]zipItem, *Error) {
	if strings.TrimSuffix(filepath.Base(result), filepath.Ext(result)) != "result" {
		return nil, nil
	}
	dir := filepath.Dir(result)
	items := []zipItem{}
	jsonPath := filepath.Join(dir, "layers.json")
	if info, err := os.Lstat(jsonPath); err == nil && info.Mode().IsRegular() {
		items = append(items, zipItem{name: "layers.json", path: jsonPath})
	}
	layerDir := filepath.Join(dir, "layers")
	entries, err := os.ReadDir(layerDir)
	if err != nil {
		return items, nil
	}
	for _, entry := range entries {
		if entry.IsDir() || strings.HasPrefix(entry.Name(), ".") {
			continue
		}
		info, err := entry.Info()
		if err != nil || !info.Mode().IsRegular() || info.Mode()&os.ModeSymlink != 0 {
			continue
		}
		items = append(items, zipItem{name: "layers/" + entry.Name(), path: filepath.Join(layerDir, entry.Name())})
	}
	sort.Slice(items, func(i, j int) bool { return items[i].name < items[j].name })
	return items, nil
}

func copyTo(src, target string) *Error {
	in, err := os.Open(src)
	if err != nil {
		noun := resultNoun(src)
		if os.IsPermission(err) {
			return failedf("没有权限读取%s：%v", noun, err)
		}
		return missingf("%s读不出来：%v", noun, err)
	}
	defer in.Close()
	out, failure := openTemp(target)
	if failure != nil {
		return failure
	}
	temp := out.Name()
	done := false
	defer func() {
		_ = out.Close()
		if !done {
			_ = os.Remove(temp)
		}
	}()
	_, copyErr := io.Copy(out, in)
	closeErr := out.Close()
	if copyErr != nil {
		return failedf("写目标文件失败：%v", copyErr)
	}
	if closeErr != nil {
		return failedf("写目标文件失败：%v", closeErr)
	}
	return commit(temp, target, &done)
}

func writeZip(target string, items []zipItem) *Error {
	file, failure := openTemp(target)
	if failure != nil {
		return failure
	}
	temp := file.Name()
	done := false
	defer func() {
		_ = file.Close()
		if !done {
			_ = os.Remove(temp)
		}
	}()
	zw := zip.NewWriter(file)
	for _, item := range items {
		if err := writeZipItem(zw, item); err != nil {
			return failedf("写结果包失败：%v", err)
		}
	}
	if err := zw.Close(); err != nil {
		return failedf("结果包没有写完：%v", err)
	}
	if err := file.Close(); err != nil {
		return failedf("结果包没有写好：%v", err)
	}
	return commit(temp, target, &done)
}

func writeZipItem(zw *zip.Writer, item zipItem) error {
	writer, err := zw.CreateHeader(&zip.FileHeader{Name: item.name, Method: zip.Store})
	if err != nil {
		return err
	}
	file, err := os.Open(item.path)
	if err != nil {
		return err
	}
	defer file.Close()
	_, err = io.Copy(writer, file)
	return err
}

func openTemp(target string) (*os.File, *Error) {
	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return nil, failedf("建不了目标目录：%v", err)
	}
	file, err := os.CreateTemp(dir, ".kacha-save-*.tmp")
	if err != nil {
		return nil, failedf("建不了临时文件：%v", err)
	}
	return file, nil
}

func commit(temp, target string, done *bool) *Error {
	if _, err := os.Stat(target); err == nil {
		return failedf("目标已存在，不覆盖：%s", filepath.Base(target))
	}
	if err := os.Rename(temp, target); err != nil {
		return failedf("提交结果失败：%v", err)
	}
	*done = true
	return nil
}
