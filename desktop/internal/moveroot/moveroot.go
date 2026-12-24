package moveroot

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/pathguard"
)

const (
	KindInvalid   = "invalid"
	KindSameRoot  = "sameRoot"
	KindNested    = "nested"
	KindNotEmpty  = "notEmpty"
	KindCancelled = "cancelled"
	KindFailed    = "failed"
)

type Error struct {
	Kind    string `json:"kind"`
	Message string `json:"message"`
}

func (e *Error) Error() string { return e.Message }

func fail(kind, format string, args ...any) *Error {
	return &Error{Kind: kind, Message: fmt.Sprintf(format, args...)}
}

func KindOf(err error) string {
	var e *Error
	if errors.As(err, &e) {
		return e.Kind
	}
	return KindFailed
}

type Progress struct {
	Done    int    `json:"done"`
	Total   int    `json:"total"`
	Bytes   int64  `json:"bytes"`
	Current string `json:"current"`
}

type Options struct {
	Progress   func(Progress)
	Cancelled  func() bool
	LockTarget func(dst string) (unlock func() error, err error)
}

type Report struct {
	Source string `json:"source"`
	Target string `json:"target"`
	Files  int    `json:"files"`
	Bytes  int64  `json:"bytes"`
}

func Migrate(source, target, statePath string, opts *Options) (Report, error) {
	if opts == nil {
		opts = &Options{}
	}
	src, dst, err := prepare(source, target)
	if err != nil {
		return Report{}, err
	}
	files, err := plan(src)
	if err != nil {
		return Report{}, err
	}
	if err := ensureEmpty(dst); err != nil {
		return Report{}, err
	}
	keepTargetLock := false
	if opts.LockTarget != nil {
		unlock, lockErr := opts.LockTarget(dst)
		if lockErr != nil {
			return Report{}, lockErr
		}
		defer func() {
			// 成功时锁所有权随 Report 移交调用方（用于切换后继续持有），失败时在这里释放。
			if !keepTargetLock && unlock != nil {
				_ = unlock()
			}
		}()
		// 加锁后再复查一次空目录，关闭锁前 ensureEmpty → LockTarget 之间的 TOCTOU 窗口。
		if err := ensureEmpty(dst); err != nil {
			return Report{}, err
		}
	}
	// 持有目标锁后才做探测写入，避免在锁拒绝前向另一实例的目标目录或其上级写临时文件。
	if err := writable(dst); err != nil {
		return Report{}, err
	}
	if err := os.MkdirAll(dst, 0o755); err != nil {
		return Report{}, fail(KindInvalid, "建不了目标目录 %s: %v", dst, err)
	}
	report := Report{Source: src, Target: dst, Files: len(files)}
	for i, rel := range files {
		if opts.Cancelled != nil && opts.Cancelled() {
			cleanup(dst)
			return Report{}, fail(KindCancelled, "已取消迁移；旧位置的数据没有改动")
		}
		n, err := copyOne(filepath.Join(src, rel), filepath.Join(dst, rel))
		if err != nil {
			cleanup(dst)
			return Report{}, err
		}
		report.Bytes += n
		if opts.Progress != nil {
			opts.Progress(Progress{Done: i + 1, Total: len(files), Bytes: report.Bytes, Current: rel})
		}
	}
	if err := dataroot.Remember(statePath, dst, src); err != nil {
		cleanup(dst)
		return Report{}, fail(KindFailed, "写数据根记录失败：%v", err)
	}
	keepTargetLock = true
	return report, nil
}

func prepare(source, target string) (string, string, error) {
	if strings.TrimSpace(source) == "" || strings.TrimSpace(target) == "" {
		return "", "", fail(KindInvalid, "源与目标都必须有位置")
	}
	src, err := filepath.Abs(source)
	if err != nil {
		return "", "", fail(KindInvalid, "源位置读不出来：%v", err)
	}
	dst, err := filepath.Abs(target)
	if err != nil {
		return "", "", fail(KindInvalid, "目标位置读不出来：%v", err)
	}
	src, dst = filepath.Clean(src), filepath.Clean(dst)
	if info, err := os.Stat(src); err != nil || !info.IsDir() {
		return "", "", fail(KindInvalid, "当前数据根读不出来：%s", src)
	}
	if strings.EqualFold(src, dst) {
		return "", "", fail(KindSameRoot, "目标就是当前数据根")
	}
	if pathguard.InsideOrSame(src, dst) || pathguard.InsideOrSame(dst, src) {
		return "", "", fail(KindNested, "目标不能与当前数据根互相包含：%s", dst)
	}
	// prepare 阶段保持纯只读：先核验目标及上级路径类型，探测写入延后到持有目标锁之后。
	if _, err := probeTargetDir(dst); err != nil {
		return "", "", err
	}
	return src, dst, nil
}

func probeTargetDir(dst string) (string, error) {
	if info, err := os.Stat(dst); err == nil {
		if !info.IsDir() {
			return "", fail(KindInvalid, "目标是一个文件，不是文件夹：%s", dst)
		}
		return dst, nil
	}
	ancestor := filepath.Dir(dst)
	for {
		if info, err := os.Stat(ancestor); err == nil {
			if !info.IsDir() {
				return "", fail(KindInvalid, "目标的上级不是文件夹：%s", ancestor)
			}
			return ancestor, nil
		}
		parent := filepath.Dir(ancestor)
		if parent == ancestor {
			return "", fail(KindInvalid, "目标位置不存在：%s", dst)
		}
		ancestor = parent
	}
}

func writable(dst string) error {
	dir, err := probeTargetDir(dst)
	if err != nil {
		return err
	}
	return probeWrite(dir)
}

func probeWrite(dir string) error {
	f, err := os.CreateTemp(dir, ".kacha-move-probe.*")
	if err != nil {
		return fail(KindInvalid, "目标位置不可写：%s（%v）", dir, err)
	}
	name := f.Name()
	f.Close()
	os.Remove(name)
	return nil
}

func ensureEmpty(dst string) error {
	entries, err := os.ReadDir(dst)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	if err != nil {
		return fail(KindInvalid, "目标位置读不出来：%v", err)
	}
	if len(entries) > 0 {
		return fail(KindNotEmpty, "目标位置已有内容，迁移不覆盖：%s", dst)
	}
	return nil
}

func plan(src string) ([]string, error) {
	var files []string
	err := filepath.WalkDir(src, func(path string, d os.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			return nil
		}
		if d.Type()&os.ModeSymlink != 0 {
			return fail(KindInvalid, "数据根里有符号链接，不能迁移：%s", path)
		}
		if !d.Type().IsRegular() {
			return nil
		}
		rel, err := filepath.Rel(src, path)
		if err != nil {
			return err
		}
		files = append(files, filepath.ToSlash(rel))
		return nil
	})
	if err != nil {
		var e *Error
		if errors.As(err, &e) {
			return nil, e
		}
		return nil, fail(KindInvalid, "读当前数据根失败：%v", err)
	}
	return files, nil
}

type destFile interface {
	io.WriteCloser
	Sync() error
}

var createDest = func(path string) (destFile, error) { return os.Create(path) }

func copyOne(from, to string) (int64, error) {
	if err := os.MkdirAll(filepath.Dir(to), 0o755); err != nil {
		return 0, fail(KindFailed, "建目录失败 %s: %v", filepath.Dir(to), err)
	}
	src, err := os.Open(from)
	if err != nil {
		return 0, fail(KindFailed, "读不了 %s: %v", from, err)
	}
	defer src.Close()
	dst, err := createDest(to)
	if err != nil {
		return 0, fail(KindFailed, "写不了 %s: %v", to, err)
	}
	hash := sha256.New()
	n, copyErr := io.Copy(io.MultiWriter(dst, hash), src)
	syncErr := dst.Sync()
	closeErr := dst.Close()
	if copyErr != nil {
		return 0, fail(KindFailed, "复制 %s 失败：%v", from, copyErr)
	}
	if syncErr != nil {
		return 0, fail(KindFailed, "落盘 %s 失败：%v", to, syncErr)
	}
	if closeErr != nil {
		return 0, fail(KindFailed, "收尾 %s 失败：%v", to, closeErr)
	}
	want := hex.EncodeToString(hash.Sum(nil))
	got, err := digestOf(to)
	if err != nil {
		return 0, err
	}
	if got != want {
		return 0, fail(KindFailed, "校验 %s 不一致：目标内容与源不同", to)
	}
	if info, err := os.Stat(to); err != nil || info.Size() != n {
		return 0, fail(KindFailed, "校验 %s 不一致：长度与源不同", to)
	}
	return n, nil
}

func digestOf(path string) (string, error) {
	f, err := os.Open(path)
	if err != nil {
		return "", fail(KindFailed, "读不了 %s: %v", path, err)
	}
	defer f.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, f); err != nil {
		return "", fail(KindFailed, "读 %s 失败：%v", path, err)
	}
	return hex.EncodeToString(hash.Sum(nil)), nil
}

func cleanup(dst string) {
	entries, err := os.ReadDir(dst)
	if err != nil {
		return
	}
	for _, e := range entries {
		_ = os.RemoveAll(filepath.Join(dst, e.Name()))
	}
}
