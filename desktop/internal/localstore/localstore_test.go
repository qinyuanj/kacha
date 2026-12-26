package localstore

import (
	"crypto/sha256"
	"encoding/hex"
	"os"
	"path/filepath"
	"sync"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
)

func TestBoardCRUDConflictBackupAndBoundary(t *testing.T) {
	root := t.TempDir()
	s := New(root)
	p := filepath.Join(s.BoardDir(), "a.ugcboard.json")

	// 新建、读回与 sha256 版本
	body1 := `{"format_version":2,"title":"a","nodes":[],"edges":[]}`
	r1 := s.WriteBoard(p, body1, WriteOptions{CreateOnly: true})
	if !r1.OK {
		t.Fatalf("create failed: %+v", r1)
	}
	sum := sha256.Sum256([]byte(body1))
	if r1.Version != hex.EncodeToString(sum[:]) {
		t.Fatalf("version = %q, want sha256", r1.Version)
	}
	if r := s.WriteBoard(p, "dup", WriteOptions{CreateOnly: true}); r.OK || r.Kind != KindAlreadyExist {
		t.Fatalf("createOnly dup = %+v", r)
	}
	if r := s.WriteBoard(p, "stale", WriteOptions{Version: "bad"}); r.OK || r.Kind != KindConflict {
		t.Fatalf("stale write = %+v", r)
	}
	if r := s.WriteBoard(filepath.Join(s.BoardDir(), "absent.ugcboard.json"), "x", WriteOptions{Version: "v"}); r.OK || r.Kind != KindMissing {
		t.Fatalf("missing versioned write = %+v", r)
	}

	// 二次写入保留首次 .bak 且三次写入不覆盖 .bak
	r2 := s.WriteBoard(p, `{"v":2}`, WriteOptions{Version: r1.Version})
	if !r2.OK {
		t.Fatalf("second write: %+v", r2)
	}
	r3 := s.WriteBoard(p, `{"v":3}`, WriteOptions{Version: r2.Version})
	if !r3.OK {
		t.Fatalf("third write: %+v", r3)
	}
	texts, err := s.ReadBoard(p)
	if err != nil || texts.Main == nil || *texts.Main != `{"v":3}` || texts.Bak == nil || *texts.Bak != body1 {
		t.Fatalf("ReadBoard = %+v, err=%v", texts, err)
	}

	// 改名、删除与越界拒绝
	p2 := filepath.Join(s.BoardDir(), "b.ugcboard.json")
	if r := s.RenameBoard(p, p2, r3.Version); !r.OK {
		t.Fatalf("rename: %+v", r)
	}
	if r := s.RemoveBoard(p2, r3.Version); !r.OK {
		t.Fatalf("remove: %+v", r)
	}
	outside := filepath.Join(filepath.Dir(root), "escape.ugcboard.json")
	if r := s.WriteBoard(outside, "x", WriteOptions{}); r.OK || r.Kind != KindInvalid {
		t.Fatalf("outside write = %+v", r)
	}
}

func TestSlotsArchiveAndUnarchive(t *testing.T) {
	s := New(t.TempDir())
	var wg sync.WaitGroup
	var mu sync.Mutex
	created := 0
	for i := 0; i < BoardSlots+5; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, r := s.CreateBoard("并发", `{}`); r.OK {
				mu.Lock()
				created++
				mu.Unlock()
			}
		}()
	}
	wg.Wait()
	if created != BoardSlots {
		t.Fatalf("created = %d, want %d", created, BoardSlots)
	}
	listing, err := s.List()
	if err != nil || listing.Slots.Used != BoardSlots {
		t.Fatalf("list = %+v, err=%v", listing, err)
	}
	first := filepath.Join(s.Root(), listing.Boards[0].Path)
	texts, _ := s.ReadBoard(first)
	arch := filepath.Join(s.BoardDir(), ArchiveDir, filepath.Base(first))
	if r := s.ArchiveBoard(first, arch, "wrong"); r.OK || r.Kind != KindConflict {
		t.Fatalf("stale archive = %+v", r)
	}
	if r := s.ArchiveBoard(first, arch, *texts.Version); !r.OK {
		t.Fatalf("archive = %+v", r)
	}
	// 归档画板只读
	if r := s.WriteBoard(arch, "x", WriteOptions{}); r.OK || r.Kind != KindArchived {
		t.Fatalf("write archived = %+v", r)
	}
	// 腾出一位后可新建，再满位时取消归档被拒
	if _, r := s.CreateBoard("补位", `{}`); !r.OK {
		t.Fatalf("create after archive = %+v", r)
	}
	if r := s.UnarchiveBoard(arch, first); r.OK || r.Kind != KindSlotsFull {
		t.Fatalf("unarchive full = %+v", r)
	}
}

func TestFilesMetaAndFollowRoot(t *testing.T) {
	r1, r2 := t.TempDir(), t.TempDir()
	roots := dataroot.NewRoots(r1)
	s := NewFollowing(roots)

	fp := filepath.Join(r1, "2026-01-01", "a.bin")
	if r := s.WriteNewFile(fp, []byte("abc")); !r.OK {
		t.Fatalf("WriteNewFile: %+v", r)
	}
	if r := s.WriteNewFile(fp, []byte("abc")); r.OK || r.Kind != KindAlreadyExist {
		t.Fatalf("dup file = %+v", r)
	}
	if got, err := s.ReadFile(fp); err != nil || string(got) != "abc" || !s.IsFile(fp) {
		t.Fatalf("ReadFile = %q, err=%v", got, err)
	}
	if r := s.WriteMeta("settings.json", `{"format_version":1}`); !r.OK {
		t.Fatalf("WriteMeta: %+v", r)
	}
	if got, err := s.ReadMeta("settings.json"); err != nil || got != `{"format_version":1}` {
		t.Fatalf("ReadMeta = %q, err=%v", got, err)
	}
	// 迁移中拒绝写入；切换根后指向新位置
	if !roots.BeginMove() {
		t.Fatal("BeginMove failed")
	}
	if r := s.WriteMeta("settings.json", "{}"); r.OK || r.Kind != KindMoving {
		t.Fatalf("write while moving = %+v", r)
	}
	roots.Switch(r2)
	roots.EndMove()
	if s.Root() != r2 {
		t.Fatalf("root = %q, want %q", s.Root(), r2)
	}
	if _, err := os.Stat(filepath.Join(r2, MetaDir)); err != nil && !os.IsNotExist(err) {
		t.Fatal(err)
	}
}

func readBytes(t *testing.T, path string) string {
	t.Helper()
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读 %s 失败: %v", path, err)
	}
	return string(data)
}

func TestRenameBoardTextCommitsTitleAndPathAtomically(t *testing.T) {
	root := t.TempDir()
	s := New(root)
	firstBody := `{"format_version":2,"title":"初版","nodes":[],"edges":[]}`
	oldBody := `{"format_version":2,"title":"旧名","nodes":[],"edges":[]}`
	newBody := `{"format_version":2,"title":"新名","nodes":[],"edges":[]}`
	src := filepath.Join(s.BoardDir(), "旧名.ugcboard.json")
	dst := filepath.Join(s.BoardDir(), "新名.ugcboard.json")

	r1 := s.WriteBoard(src, firstBody, WriteOptions{CreateOnly: true})
	if !r1.OK {
		t.Fatalf("create: %+v", r1)
	}
	r2 := s.WriteBoard(src, oldBody, WriteOptions{Version: r1.Version})
	if !r2.OK {
		t.Fatalf("seed bak: %+v", r2)
	}

	// 旧版本：KindConflict，源正文、源 .bak 原样，目标不存在
	if r := s.RenameBoardText(src, dst, "stale", newBody); r.OK || r.Kind != KindConflict {
		t.Fatalf("stale rename = %+v", r)
	}
	if got := readBytes(t, src); got != oldBody {
		t.Fatalf("stale rename changed src = %q", got)
	}
	if got := readBytes(t, src+".bak"); got != firstBody {
		t.Fatalf("stale rename changed src.bak = %q", got)
	}
	if _, err := os.Stat(dst); !os.IsNotExist(err) {
		t.Fatalf("stale rename left target: err=%v", err)
	}
	if _, err := os.Stat(dst + ".bak"); !os.IsNotExist(err) {
		t.Fatalf("stale rename left target.bak: err=%v", err)
	}

	// 目标已存在（main 或只有 .bak）：KindAlreadyExist，源不动
	other := filepath.Join(s.BoardDir(), "占用.ugcboard.json")
	if r := s.WriteBoard(other, `{"other":true}`, WriteOptions{CreateOnly: true}); !r.OK {
		t.Fatalf("create occupant: %+v", r)
	}
	if r := s.RenameBoardText(src, other, r2.Version, newBody); r.OK || r.Kind != KindAlreadyExist {
		t.Fatalf("rename onto existing = %+v", r)
	}
	if got := readBytes(t, src); got != oldBody {
		t.Fatalf("occupied rename changed src = %q", got)
	}
	if got := readBytes(t, other); got != `{"other":true}` {
		t.Fatalf("occupied rename changed target = %q", got)
	}
	bakOnly := filepath.Join(s.BoardDir(), "只留备份.ugcboard.json")
	if err := os.WriteFile(bakOnly+".bak", []byte("bak"), 0o644); err != nil {
		t.Fatal(err)
	}
	if r := s.RenameBoardText(src, bakOnly, r2.Version, newBody); r.OK || r.Kind != KindAlreadyExist {
		t.Fatalf("rename onto existing bak = %+v", r)
	}
	if _, err := os.Stat(bakOnly); !os.IsNotExist(err) {
		t.Fatalf("rename onto existing bak created target: err=%v", err)
	}

	// 源不存在
	if r := s.RenameBoardText(filepath.Join(s.BoardDir(), "不存在.ugcboard.json"), dst, "", newBody); r.OK || r.Kind != KindMissing {
		t.Fatalf("missing rename = %+v", r)
	}

	// 成功：一次提交新路径与新标题，旧路径消失，.bak 跟随，版本为新正文哈希
	r3 := s.RenameBoardText(src, dst, r2.Version, newBody)
	if !r3.OK || r3.Version != hashOf([]byte(newBody)) {
		t.Fatalf("rename = %+v, want version %s", r3, hashOf([]byte(newBody)))
	}
	if _, err := os.Stat(src); !os.IsNotExist(err) {
		t.Fatalf("old path still exists: err=%v", err)
	}
	if _, err := os.Stat(src + ".bak"); !os.IsNotExist(err) {
		t.Fatalf("old bak still exists: err=%v", err)
	}
	if got := readBytes(t, dst); got != newBody {
		t.Fatalf("new main = %q", got)
	}
	if got := readBytes(t, dst+".bak"); got != firstBody {
		t.Fatalf("new bak = %q, want %q", got, firstBody)
	}
	texts, err := s.ReadBoard(dst)
	if err != nil || texts.Version == nil || *texts.Version != r3.Version || texts.Bak == nil || *texts.Bak != firstBody {
		t.Fatalf("ReadBoard after rename = %+v, err=%v", texts, err)
	}

	// 相对 from → 绝对 to，再 绝对 from → 相对 to
	title2 := `{"format_version":2,"title":"再改","nodes":[],"edges":[]}`
	dst3 := filepath.Join(s.BoardDir(), "再改.ugcboard.json")
	relFrom := BoardsDir + "/新名.ugcboard.json"
	r4 := s.RenameBoardText(relFrom, dst3, r3.Version, title2)
	if !r4.OK {
		t.Fatalf("rename from relative = %+v", r4)
	}
	if _, err := os.Stat(dst); !os.IsNotExist(err) {
		t.Fatalf("relative rename left old path: err=%v", err)
	}
	if got := readBytes(t, dst3); got != title2 {
		t.Fatalf("main after relative rename = %q", got)
	}
	// .bak 是搬过去的旧备份，不随本次正文重写
	if got := readBytes(t, dst3+".bak"); got != firstBody {
		t.Fatalf("bak after relative rename = %q", got)
	}
	title3 := `{"format_version":2,"title":"最终","nodes":[],"edges":[]}`
	finalRel := filepath.Join(BoardsDir, "最终.ugcboard.json")
	r5 := s.RenameBoardText(dst3, finalRel, r4.Version, title3)
	if !r5.OK {
		t.Fatalf("rename to relative = %+v", r5)
	}
	finalAbs := filepath.Join(s.BoardDir(), "最终.ugcboard.json")
	if _, err := os.Stat(dst3); !os.IsNotExist(err) {
		t.Fatalf("rename to relative left old path: err=%v", err)
	}
	if got := readBytes(t, finalAbs); got != title3 {
		t.Fatalf("main after rename to relative = %q", got)
	}
	if got := readBytes(t, finalAbs+".bak"); got != firstBody {
		t.Fatalf("bak after rename to relative = %q", got)
	}
}

func TestRenameBoardTextSamePathVersionedTitleEdit(t *testing.T) {
	s := New(t.TempDir())
	path := filepath.Join(s.BoardDir(), "同路径.ugcboard.json")
	body1 := `{"format_version":2,"title":"同路径","nodes":[],"edges":[]}`
	body2 := `{"format_version":2,"title":"同路径-改","nodes":[],"edges":[]}`
	r1 := s.WriteBoard(path, body1, WriteOptions{CreateOnly: true})
	if !r1.OK {
		t.Fatalf("create: %+v", r1)
	}
	// 同路径旧版本仍冲突
	if r := s.RenameBoardText(path, path, "stale", body2); r.OK || r.Kind != KindConflict {
		t.Fatalf("stale same-path = %+v", r)
	}
	if got := readBytes(t, path); got != body1 {
		t.Fatalf("stale same-path changed main = %q", got)
	}
	// 正确版本：受版本约束地改标题并留下 .bak
	r2 := s.RenameBoardText(path, path, r1.Version, body2)
	if !r2.OK || r2.Version != hashOf([]byte(body2)) {
		t.Fatalf("same-path rename = %+v", r2)
	}
	if got := readBytes(t, path); got != body2 {
		t.Fatalf("same-path main = %q", got)
	}
	if got := readBytes(t, path+".bak"); got != body1 {
		t.Fatalf("same-path bak = %q, want %q", got, body1)
	}
	// 相对路径与绝对路径指向同一文件也算同路径，且不再覆盖已有 .bak
	body3 := `{"format_version":2,"title":"同路径-再改","nodes":[],"edges":[]}`
	r3 := s.RenameBoardText(BoardsDir+"/同路径.ugcboard.json", path, r2.Version, body3)
	if !r3.OK {
		t.Fatalf("relative same-path = %+v", r3)
	}
	if got := readBytes(t, path); got != body3 {
		t.Fatalf("relative same-path main = %q", got)
	}
	if got := readBytes(t, path+".bak"); got != body1 {
		t.Fatalf("relative same-path bak = %q, want %q", got, body1)
	}
}

func TestRenameBoardTextBakOnlySource(t *testing.T) {
	s := New(t.TempDir())
	bak := `{"format_version":2,"title":"从备份恢复","nodes":[],"edges":[]}`
	src := filepath.Join(s.BoardDir(), "只剩备份.ugcboard.json")
	dst := filepath.Join(s.BoardDir(), "改名后.ugcboard.json")
	if err := os.MkdirAll(s.BoardDir(), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(src+".bak", []byte(bak), 0o644); err != nil {
		t.Fatal(err)
	}
	text := `{"format_version":2,"title":"改名后","nodes":[],"edges":[]}`
	r := s.RenameBoardText(src, dst, "", text)
	if !r.OK || r.Version != hashOf([]byte(text)) {
		t.Fatalf("bak-only rename = %+v", r)
	}
	if _, err := os.Stat(src); !os.IsNotExist(err) {
		t.Fatalf("old main unexpectedly exists: err=%v", err)
	}
	if _, err := os.Stat(src + ".bak"); !os.IsNotExist(err) {
		t.Fatalf("old bak still exists: err=%v", err)
	}
	if got := readBytes(t, dst); got != text {
		t.Fatalf("new main = %q", got)
	}
	if got := readBytes(t, dst+".bak"); got != bak {
		t.Fatalf("new bak = %q", got)
	}
}

func TestReadMetaIfExistsDistinguishesMissingFromZeroByte(t *testing.T) {
	s := New(t.TempDir())

	// Missing file: ReadMetaIfExists returns (nil, nil); legacy ReadMeta stays ("", nil).
	if got, err := s.ReadMetaIfExists("settings.json"); err != nil || got != nil {
		t.Fatalf("ReadMetaIfExists(missing) = %v, %v; want nil, nil", got, err)
	}
	if got, err := s.ReadMeta("settings.json"); err != nil || got != "" {
		t.Fatalf("ReadMeta(missing) = %q, %v; want empty string, nil", got, err)
	}

	// Existing 0-byte file: ReadMetaIfExists returns non-nil pointer to "".
	if r := s.WriteMeta("settings.json", ""); !r.OK {
		t.Fatalf("WriteMeta empty: %+v", r)
	}
	gotEmpty, err := s.ReadMetaIfExists("settings.json")
	if err != nil || gotEmpty == nil || *gotEmpty != "" {
		t.Fatalf("ReadMetaIfExists(0-byte) = %v, %v; want &\"\", nil", gotEmpty, err)
	}

	// Populated file returns pointer to exact text.
	const body = `{"format_version":1}`
	if r := s.WriteMeta("settings.json", body); !r.OK {
		t.Fatalf("WriteMeta body: %+v", r)
	}
	gotBody, err := s.ReadMetaIfExists("settings.json")
	if err != nil || gotBody == nil || *gotBody != body {
		t.Fatalf("ReadMetaIfExists(body) = %v, %v; want %q", gotBody, err, body)
	}
}
