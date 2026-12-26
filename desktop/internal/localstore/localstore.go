package localstore

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"

	"github.com/qinyuanj/kacha/desktop/internal/boardmeasure"
	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/pathguard"
)

const (
	BoardsDir         = "画板"
	ArchiveDir        = "归档"
	MetaDir           = ".kacha"
	RecycleDir        = "回收区"
	BoardExt          = ".ugcboard.json"
	BoardSlots        = 20
	DefaultBoardTitle = "未命名画板"
)

var windowsReserved = map[string]bool{
	"con": true, "prn": true, "aux": true, "nul": true,
	"com1": true, "com2": true, "com3": true, "com4": true, "com5": true,
	"com6": true, "com7": true, "com8": true, "com9": true,
	"lpt1": true, "lpt2": true, "lpt3": true, "lpt4": true, "lpt5": true,
	"lpt6": true, "lpt7": true, "lpt8": true, "lpt9": true,
}

func boardFileStem(title string) string {
	stem := strings.Map(func(r rune) rune {
		switch {
		case r < 0x20:
			return -1
		case strings.ContainsRune(`<>:"/\|?*`, r):
			return -1
		default:
			return r
		}
	}, title)
	stem = strings.TrimSpace(stem)
	stem = strings.TrimRight(stem, ". ")
	if stem == "" {
		stem = DefaultBoardTitle
	}
	if windowsReserved[strings.ToLower(stem)] {
		stem += "_"
	}
	return stem
}

func BoardFileName(title string, existing []string) string {
	taken := map[string]bool{}
	for _, n := range existing {
		taken[strings.ToLower(n)] = true
	}
	stem := boardFileStem(title)
	for i := 1; ; i++ {
		name := stem + BoardExt
		if i > 1 {
			name = fmt.Sprintf("%s (%d)%s", stem, i, BoardExt)
		}
		if !taken[strings.ToLower(name)] {
			return name
		}
	}
}

const (
	KindMissing      = "missing"
	KindConflict     = "conflict"
	KindAlreadyExist = "alreadyExists"
	KindSlotsFull    = "slotsFull"
	KindArchived     = "archived"
	KindInvalid      = "invalid"
	KindMoving       = "moving"
	KindFailed       = "failed"
)

type Result struct {
	OK      bool   `json:"ok"`
	Kind    string `json:"kind"`
	Message string `json:"message"`
	Version string `json:"version"`
}

func fail(kind, message string) Result {
	return Result{OK: false, Kind: kind, Message: message}
}

func ok(version string) Result {
	return Result{OK: true, Version: version}
}

type BoardTexts struct {
	Main    *string `json:"main"`
	Bak     *string `json:"bak"`
	Version *string `json:"version"`
}

type BoardEntry struct {
	Name     string `json:"name"`
	Path     string `json:"path"`
	Archived bool   `json:"archived"`
	Bytes    *int64 `json:"bytes"`
}

type BoardListing struct {
	Boards    []BoardEntry `json:"boards"`
	Slots     Slots        `json:"slots"`
	SizeLines SizeLines    `json:"size_lines"`
}

type Slots struct {
	Used  int `json:"used"`
	Total int `json:"total"`
}

type SizeLines struct {
	Warn  int64 `json:"warn"`
	Alert int64 `json:"alert"`
}

type DirEntry struct {
	Name  string `json:"name"`
	IsDir bool   `json:"is_dir"`
}

type Store struct {
	mu    sync.Mutex
	roots *dataroot.Roots
	root  string
}

func New(root string) *Store {
	return &Store{root: root}
}

func NewFollowing(roots *dataroot.Roots) *Store {
	return &Store{roots: roots}
}

func (s *Store) Root() string {
	if s.roots != nil {
		return s.roots.Current()
	}
	return s.root
}

func (s *Store) Moving() bool {
	return s.roots != nil && s.roots.Moving()
}

func (s *Store) movingFailure() (Result, bool) {
	if s.Moving() {
		return fail(KindMoving, "正在迁移数据位置，完成前不能写入"), true
	}
	return Result{}, false
}

func (s *Store) BoardDir() string { return filepath.Join(s.Root(), BoardsDir) }

func (s *Store) MetaPath(name string) string { return filepath.Join(s.Root(), MetaDir, name) }

func (s *Store) Resolve(path string) (string, error) {
	if path == "" {
		return "", errors.New("路径为空")
	}
	abs := path
	if !filepath.IsAbs(abs) {
		abs = filepath.Join(s.Root(), filepath.FromSlash(path))
	}
	abs = filepath.Clean(abs)
	root := filepath.Clean(s.Root())
	if !pathguard.InsideOrSame(root, abs) {
		return "", fmt.Errorf("路径越出数据根：%s", path)
	}
	if err := checkRealContainment(root, abs); err != nil {
		return "", err
	}
	return abs, nil
}

func checkRealContainment(root, abs string) error {
	realRoot, err := filepath.EvalSymlinks(root)
	if err != nil {
		return nil
	}
	realAbs, err := evalExisting(abs)
	if err != nil {
		return err
	}
	if !pathguard.InsideOrSame(filepath.Clean(realRoot), filepath.Clean(realAbs)) {
		return fmt.Errorf("路径经符号链接越出数据根：%s", abs)
	}
	return nil
}

func evalExisting(path string) (string, error) {
	p := filepath.Clean(path)
	var rest []string
	for {
		if _, err := os.Lstat(p); err == nil {
			real, err := filepath.EvalSymlinks(p)
			if err != nil {
				return "", err
			}
			for i := len(rest) - 1; i >= 0; i-- {
				real = filepath.Join(real, rest[i])
			}
			return real, nil
		} else if !os.IsNotExist(err) {
			return "", err
		}
		parent := filepath.Dir(p)
		if parent == p {
			return "", fmt.Errorf("路径不存在：%s", path)
		}
		rest = append(rest, filepath.Base(p))
		p = parent
	}
}

func (s *Store) ReadBoard(path string) (BoardTexts, error) {
	abs, err := s.Resolve(path)
	if err != nil {
		return BoardTexts{}, err
	}
	main, err := os.ReadFile(abs)
	if err != nil {
		if os.IsNotExist(err) {
			return BoardTexts{}, nil
		}
		return BoardTexts{}, err
	}
	texts := BoardTexts{Main: ptr(string(main)), Version: ptr(hashOf(main))}
	if bak, err := os.ReadFile(abs + ".bak"); err == nil {
		texts.Bak = ptr(string(bak))
	}
	return texts, nil
}

type WriteOptions struct {
	Version    string `json:"version"`
	CreateOnly bool   `json:"create_only"`
}

func (s *Store) WriteBoard(path, text string, opts WriteOptions) Result {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.writeBoardLocked(path, text, opts)
}

func (s *Store) writeBoardLocked(path, text string, opts WriteOptions) Result {
	if out, moving := s.movingFailure(); moving {
		return out
	}
	abs, err := s.Resolve(path)
	if err != nil {
		return fail(KindInvalid, err.Error())
	}
	if s.withinArchiveDir(abs) {
		return fail(KindArchived, "归档画板只读，不能写入")
	}
	old, readErr := os.ReadFile(abs)
	exists := readErr == nil
	if readErr != nil && !os.IsNotExist(readErr) {
		return fail(KindFailed, readErr.Error())
	}
	if opts.CreateOnly {
		if exists {
			return fail(KindAlreadyExist, "目标已存在，只新建不覆盖")
		}
		if _, err := os.Stat(abs + ".bak"); err == nil {
			return fail(KindAlreadyExist, "目标已存在，只新建不覆盖")
		}
		used, err := s.editableBoardCount()
		if err != nil {
			return fail(KindFailed, err.Error())
		}
		if used >= BoardSlots {
			return fail(KindSlotsFull, fmt.Sprintf("画板位已满（%d/%d），归档或删掉一块再新建。", used, BoardSlots))
		}
	}
	if opts.Version != "" {
		if !exists {
			return fail(KindMissing, "画板不存在，可能已在别处改名或删除")
		}
		if hashOf(old) != opts.Version {
			return fail(KindConflict, "画板已在别处修改")
		}
	}
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return fail(KindFailed, err.Error())
	}
	if exists && isJSON(old) {
		if _, err := os.Stat(abs + ".bak"); err != nil {
			_ = writeAtomic(abs+".bak", old)
		}
	}
	if err := writeAtomic(abs, []byte(text)); err != nil {
		return fail(KindFailed, err.Error())
	}
	return ok(hashOf([]byte(text)))
}

func (s *Store) CreateBoard(title, text string) (string, Result) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if out, moving := s.movingFailure(); moving {
		return "", out
	}
	existing, err := s.ListBoardNames(s.BoardDir())
	if err != nil {
		return "", fail(KindFailed, err.Error())
	}
	path := filepath.Join(s.BoardDir(), BoardFileName(title, existing))
	result := s.writeBoardLocked(path, text, WriteOptions{CreateOnly: true})
	if !result.OK {
		return "", result
	}
	return path, result
}

func (s *Store) ListBoardNames(dir string) ([]string, error) {
	abs, err := s.Resolve(dir)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(abs)
	if err != nil {
		if os.IsNotExist(err) {
			return []string{}, nil
		}
		return nil, err
	}
	names := []string{}
	for _, e := range entries {
		if e.IsDir() {
			continue
		}
		main := strings.TrimSuffix(e.Name(), ".bak")
		if strings.HasSuffix(main, BoardExt) {
			names = append(names, main)
		}
	}
	sort.Strings(names)
	return dedupe(names), nil
}

func (s *Store) List() (BoardListing, error) {
	listing := BoardListing{
		Boards:    []BoardEntry{},
		Slots:     Slots{Total: BoardSlots},
		SizeLines: SizeLines{Warn: 500 << 20, Alert: 1024 << 20},
	}
	for _, spec := range []struct {
		dir      string
		archived bool
	}{
		{s.BoardDir(), false},
		{filepath.Join(s.BoardDir(), ArchiveDir), true},
	} {
		names, err := s.ListBoardNames(spec.dir)
		if err != nil {
			continue
		}
		for _, name := range names {
			full := filepath.Join(spec.dir, name)
			listing.Boards = append(listing.Boards, BoardEntry{
				Name:     name,
				Path:     s.rel(full),
				Archived: spec.archived,
				Bytes:    s.bodySize(full),
			})
			if !spec.archived {
				listing.Slots.Used++
			}
		}
	}
	return listing, nil
}

func (s *Store) bodySize(abs string) *int64 {
	root := s.Root()
	if data, err := os.ReadFile(abs); err == nil {
		mainText := string(data)
		if size := boardmeasure.BoardBytes(root, &mainText, nil); size != nil {
			return size
		}
	}
	bakData, err := os.ReadFile(abs + ".bak")
	if err != nil {
		return nil
	}
	bakText := string(bakData)
	return boardmeasure.BoardBytes(root, nil, &bakText)
}

func (s *Store) RenameBoard(from, to string, version string) Result {
	s.mu.Lock()
	defer s.mu.Unlock()
	if out, moving := s.movingFailure(); moving {
		return out
	}
	src, err := s.Resolve(from)
	if err != nil {
		return fail(KindInvalid, err.Error())
	}
	dst, err := s.Resolve(to)
	if err != nil {
		return fail(KindInvalid, err.Error())
	}
	if s.withinArchiveDir(src) {
		return fail(KindArchived, "归档画板只读，不能改名")
	}
	if s.withinArchiveDir(dst) {
		return fail(KindInvalid, "改名目标不能在归档目录里")
	}
	if !s.exists(src) {
		return fail(KindMissing, "画板不存在")
	}
	if version != "" {
		if got := s.checkVersion(src, version); !got.OK {
			return got
		}
	}
	if s.exists(dst) {
		return fail(KindAlreadyExist, "目标已存在")
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return fail(KindFailed, err.Error())
	}
	if err := moveBoard(src, dst); err != nil {
		return fail(KindFailed, err.Error())
	}
	return ok("")
}

func (s *Store) RenameBoardText(from, to, version, text string) Result {
	s.mu.Lock()
	defer s.mu.Unlock()
	if out, moving := s.movingFailure(); moving {
		return out
	}
	src, err := s.Resolve(from)
	if err != nil {
		return fail(KindInvalid, err.Error())
	}
	dst, err := s.Resolve(to)
	if err != nil {
		return fail(KindInvalid, err.Error())
	}
	if s.withinArchiveDir(src) {
		return fail(KindArchived, "归档画板只读，不能改名")
	}
	if s.withinArchiveDir(dst) {
		return fail(KindInvalid, "改名目标不能在归档目录里")
	}
	// 同一路径只改标题正文，仍走受版本约束的写入并保留 .bak
	if filepath.Clean(src) == filepath.Clean(dst) {
		return s.writeBoardLocked(to, text, WriteOptions{Version: version})
	}
	if !s.exists(src) {
		return fail(KindMissing, "画板不存在")
	}
	if version != "" {
		if got := s.checkVersion(src, version); !got.OK {
			return got
		}
	}
	if s.exists(dst) {
		return fail(KindAlreadyExist, "目标已存在")
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return fail(KindFailed, err.Error())
	}
	// 保留旧正文与旧 .bak 的原始字节，失败回滚时按原样恢复
	hadMain := isRegularFile(src)
	var oldMain []byte
	if hadMain {
		data, err := os.ReadFile(src)
		if err != nil {
			return fail(KindFailed, err.Error())
		}
		oldMain = data
	}
	hadBak := isRegularFile(src + ".bak")
	var oldBak []byte
	if hadBak {
		bak, err := os.ReadFile(src + ".bak")
		if err != nil {
			return fail(KindFailed, err.Error())
		}
		oldBak = bak
	}
	// 先写新路径正文；失败时源完全未动
	newText := []byte(text)
	if err := writeAtomic(dst, newText); err != nil {
		return fail(KindFailed, err.Error())
	}
	// 旧 .bak 跟着画板走；失败就撤掉刚写的新正文
	if hadBak {
		if err := os.Rename(src+".bak", dst+".bak"); err != nil {
			_ = os.Remove(dst)
			return fail(KindFailed, err.Error())
		}
	}
	// 删除旧正文；失败则把 .bak 与新正文一并撤回
	if hadMain {
		if err := os.Remove(src); err != nil {
			if hadBak {
				if renameErr := os.Rename(dst+".bak", src+".bak"); renameErr != nil {
					_ = writeAtomic(src+".bak", oldBak)
				}
			}
			_ = os.Remove(dst)
			if !isRegularFile(src) {
				_ = writeAtomic(src, oldMain)
			}
			return fail(KindFailed, err.Error())
		}
	}
	return ok(hashOf(newText))
}

func (s *Store) ArchiveBoard(from, to, version string) Result {
	s.mu.Lock()
	defer s.mu.Unlock()
	if out, moving := s.movingFailure(); moving {
		return out
	}
	src, err := s.Resolve(from)
	if err != nil {
		return fail(KindInvalid, err.Error())
	}
	dst, err := s.Resolve(to)
	if err != nil {
		return fail(KindInvalid, err.Error())
	}
	if s.withinArchiveDir(src) {
		return fail(KindArchived, "画板已归档")
	}
	if !s.withinArchiveDir(dst) {
		return fail(KindInvalid, "归档目标必须在归档目录里")
	}
	if !s.exists(src) {
		return fail(KindMissing, "画板不存在")
	}
	if version != "" {
		if got := s.checkVersion(src, version); !got.OK {
			return got
		}
	}
	if s.exists(dst) {
		return fail(KindAlreadyExist, "归档目标已存在")
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return fail(KindFailed, err.Error())
	}
	if err := moveBoard(src, dst); err != nil {
		return fail(KindFailed, err.Error())
	}
	return ok("")
}

func (s *Store) UnarchiveBoard(from, to string) Result {
	s.mu.Lock()
	defer s.mu.Unlock()
	if out, moving := s.movingFailure(); moving {
		return out
	}
	src, err := s.Resolve(from)
	if err != nil {
		return fail(KindInvalid, err.Error())
	}
	dst, err := s.Resolve(to)
	if err != nil {
		return fail(KindInvalid, err.Error())
	}
	if !s.withinArchiveDir(src) {
		return fail(KindInvalid, "源画板不在归档目录里")
	}
	if !s.withinBoardDir(dst) {
		return fail(KindInvalid, "取消归档目标必须在画板目录里")
	}
	if !s.exists(src) {
		return fail(KindMissing, "归档画板不存在")
	}
	used, err := s.editableBoardCount()
	if err != nil {
		return fail(KindFailed, err.Error())
	}
	if used >= BoardSlots {
		return fail(KindSlotsFull, fmt.Sprintf("画板位已满（%d/%d），先归档或删掉一块再取消归档。", used, BoardSlots))
	}
	if s.exists(dst) {
		return fail(KindAlreadyExist, "目标已存在")
	}
	if err := os.MkdirAll(filepath.Dir(dst), 0o755); err != nil {
		return fail(KindFailed, err.Error())
	}
	if err := moveBoard(src, dst); err != nil {
		return fail(KindFailed, err.Error())
	}
	return ok("")
}

func (s *Store) RemoveBoard(path string, version string) Result {
	s.mu.Lock()
	defer s.mu.Unlock()
	if out, moving := s.movingFailure(); moving {
		return out
	}
	abs, err := s.Resolve(path)
	if err != nil {
		return fail(KindInvalid, err.Error())
	}
	if !s.exists(abs) {
		return fail(KindMissing, "画板不存在")
	}
	if version != "" {
		if got := s.checkVersion(abs, version); !got.OK {
			return got
		}
	}
	recycle := filepath.Join(s.Root(), RecycleDir)
	if err := os.MkdirAll(recycle, 0o755); err != nil {
		return fail(KindFailed, err.Error())
	}
	base := filepath.Base(abs)
	target := filepath.Join(recycle, base)
	for i := 2; ; i++ {
		if _, err := os.Stat(target); err != nil {
			break
		}
		target = filepath.Join(recycle, fmt.Sprintf("%s (%d)", base, i))
	}
	if err := os.Rename(abs, target); err != nil {
		return fail(KindFailed, err.Error())
	}
	if bak, err := os.Stat(abs + ".bak"); err == nil && !bak.IsDir() {
		_ = os.Rename(abs+".bak", target+".bak")
	}
	return ok("")
}

func (s *Store) ReadFile(path string) ([]byte, error) {
	abs, err := s.Resolve(path)
	if err != nil {
		return nil, err
	}
	return os.ReadFile(abs)
}

func (s *Store) WriteNewFile(path string, data []byte) Result {
	s.mu.Lock()
	defer s.mu.Unlock()
	if out, moving := s.movingFailure(); moving {
		return out
	}
	abs, err := s.Resolve(path)
	if err != nil {
		return fail(KindInvalid, err.Error())
	}
	if _, err := os.Stat(abs); err == nil {
		return fail(KindAlreadyExist, "目标已存在，只新建不覆盖")
	}
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		return fail(KindFailed, err.Error())
	}
	if err := writeAtomic(abs, data); err != nil {
		return fail(KindFailed, err.Error())
	}
	return ok("")
}

func (s *Store) IsFile(path string) bool {
	abs, err := s.Resolve(path)
	if err != nil {
		return false
	}
	info, err := os.Stat(abs)
	return err == nil && !info.IsDir()
}

func (s *Store) ListDir(path string) ([]DirEntry, error) {
	abs, err := s.Resolve(path)
	if err != nil {
		return nil, err
	}
	entries, err := os.ReadDir(abs)
	if err != nil {
		if os.IsNotExist(err) {
			return []DirEntry{}, nil
		}
		return nil, err
	}
	out := []DirEntry{}
	for _, e := range entries {
		out = append(out, DirEntry{Name: e.Name(), IsDir: e.IsDir()})
	}
	return out, nil
}

func (s *Store) Sha256(path string) (string, error) {
	data, err := s.ReadFile(path)
	if err != nil {
		return "", err
	}
	return hashOf(data), nil
}

func (s *Store) ReadMeta(name string) (string, error) {
	data, err := os.ReadFile(s.MetaPath(name))
	if err != nil {
		if os.IsNotExist(err) {
			return "", nil
		}
		return "", err
	}
	return string(data), nil
}

// ReadMetaIfExists distinguishes a missing meta file (nil) from an existing
// zero-byte file (pointer to ""). ReadMeta keeps its historical missing-as-""
// behavior for internal callers such as usageservice.
func (s *Store) ReadMetaIfExists(name string) (*string, error) {
	data, err := os.ReadFile(s.MetaPath(name))
	if err != nil {
		if os.IsNotExist(err) {
			return nil, nil
		}
		return nil, err
	}
	text := string(data)
	return &text, nil
}

func (s *Store) WriteMeta(name, text string) Result {
	if out, moving := s.movingFailure(); moving {
		return out
	}
	path := s.MetaPath(name)
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return fail(KindFailed, err.Error())
	}
	if err := writeAtomic(path, []byte(text)); err != nil {
		return fail(KindFailed, err.Error())
	}
	return ok("")
}

func (s *Store) editableBoardCount() (int, error) {
	names, err := s.ListBoardNames(s.BoardDir())
	if err != nil {
		return 0, err
	}
	return len(names), nil
}

func (s *Store) withinArchiveDir(abs string) bool {
	return pathguard.InsideOrSame(filepath.Join(s.BoardDir(), ArchiveDir), filepath.Clean(abs))
}

func (s *Store) withinBoardDir(abs string) bool {
	return pathguard.InsideOrSame(s.BoardDir(), filepath.Clean(abs)) && !s.withinArchiveDir(abs)
}

func moveBoard(src, dst string) error {
	hadMain := isRegularFile(src)
	if hadMain {
		if err := os.Rename(src, dst); err != nil {
			return err
		}
	}
	if isRegularFile(src + ".bak") {
		if err := os.Rename(src+".bak", dst+".bak"); err != nil {
			if hadMain {
				_ = os.Rename(dst, src)
			}
			return err
		}
	}
	return nil
}

func isRegularFile(path string) bool {
	info, err := os.Stat(path)
	return err == nil && !info.IsDir()
}

func (s *Store) exists(abs string) bool {
	if _, err := os.Stat(abs); err == nil {
		return true
	}
	if _, err := os.Stat(abs + ".bak"); err == nil {
		return true
	}
	return false
}

func (s *Store) checkVersion(abs, version string) Result {
	old, err := os.ReadFile(abs)
	if err != nil {
		return fail(KindConflict, "画板已在别处修改")
	}
	if hashOf(old) != version {
		return fail(KindConflict, "画板已在别处修改")
	}
	return ok("")
}

func dedupe(names []string) []string {
	out := names[:0]
	for i, n := range names {
		if i > 0 && n == names[i-1] {
			continue
		}
		out = append(out, n)
	}
	return out
}

func (s *Store) rel(abs string) string {
	root := filepath.Clean(s.Root())
	if strings.HasPrefix(strings.ToLower(abs), strings.ToLower(root)+string(os.PathSeparator)) {
		return filepath.ToSlash(strings.TrimPrefix(abs, root+string(os.PathSeparator)))
	}
	return filepath.ToSlash(abs)
}

func writeAtomic(path string, data []byte) error {
	dir := filepath.Dir(path)
	tmp, err := os.CreateTemp(dir, filepath.Base(path)+".*.tmp")
	if err != nil {
		return err
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(data); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Sync(); err != nil {
		tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmp.Name(), path)
}

func hashOf(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

func isJSON(data []byte) bool {
	var v any
	return json.Unmarshal(data, &v) == nil
}

func ptr[T any](v T) *T { return &v }
