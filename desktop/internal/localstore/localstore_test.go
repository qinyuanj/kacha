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
