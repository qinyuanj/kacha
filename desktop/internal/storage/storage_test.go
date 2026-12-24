package storage

import (
	"errors"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/moveroot"
)

func TestStorageServiceMoveAndGuards(t *testing.T) {
	src := t.TempDir()
	_ = os.WriteFile(filepath.Join(src, "a.txt"), []byte("hello"), 0o644)
	roots := dataroot.NewRoots(src)
	t.Cleanup(func() { _ = roots.ReleaseGuard() })
	statePath := filepath.Join(t.TempDir(), "shell-state.json")
	busyReason := "有任务在跑"
	svc := NewWithBusy(roots, statePath, func() string { return busyReason })

	if st := svc.Status(); st.Root != src || st.Moving {
		t.Fatalf("Status = %+v", st)
	}
	dst := filepath.Join(t.TempDir(), "dst")
	if o := svc.Move(dst); o.OK || o.Kind != "busy" {
		t.Fatalf("busy Move = %+v", o)
	}
	busyReason = ""
	if o := svc.Move(dst); !o.OK || o.Root != dst || roots.Current() != dst {
		t.Fatalf("Move = %+v, current=%q", o, roots.Current())
	}
	if got, err := os.ReadFile(filepath.Join(dst, "a.txt")); err != nil || string(got) != "hello" {
		t.Fatalf("moved data = %q, %v", got, err)
	}
}

func TestStorageMoveTargetLockAndHandoffLifecycle(t *testing.T) {
	src := t.TempDir()
	_ = os.WriteFile(filepath.Join(src, "a.txt"), []byte("hello"), 0o644)
	roots := dataroot.NewRoots(src)
	srcGuard, err := dataroot.AcquireRootGuard(src)
	if err != nil {
		t.Fatal(err)
	}
	roots.AttachGuard(srcGuard)
	t.Cleanup(func() { _ = roots.ReleaseGuard() })
	statePath := filepath.Join(t.TempDir(), "shell-state.json")
	svc := NewWithBusy(roots, statePath, nil)

	// 1. 目标根已被另一持有者锁定：返回 busy 冲突，不复制、不切换、不改写源根。
	busyDst := t.TempDir()
	oldTime := time.Now().Add(-2 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(busyDst, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	busyBefore, err := os.Stat(busyDst)
	if err != nil {
		t.Fatal(err)
	}
	holder, err := dataroot.AcquireRootGuard(busyDst)
	if err != nil {
		t.Fatal(err)
	}
	o := svc.Move(busyDst)
	if o.OK || o.Kind != "busy" {
		t.Fatalf("occupied target Move = %+v, want busy conflict", o)
	}
	if roots.Current() != src {
		t.Fatalf("occupied target Move changed current root to %q", roots.Current())
	}
	if _, statErr := os.Stat(filepath.Join(busyDst, "a.txt")); !os.IsNotExist(statErr) {
		t.Fatalf("occupied target should not receive copied files: %v", statErr)
	}
	busyAfter, err := os.Stat(busyDst)
	if err != nil {
		t.Fatal(err)
	}
	if !busyAfter.ModTime().Equal(busyBefore.ModTime()) {
		t.Fatalf("被占用目标锁拒绝前不应探测写入目标目录：mtime 从 %v 变为 %v", busyBefore.ModTime(), busyAfter.ModTime())
	}
	_ = holder.Release()

	// 2. 迁移中途失败（写 state 失败）：释放目标锁、保留源根锁、根指针不切走。
	blocker := filepath.Join(t.TempDir(), "blocker")
	_ = os.WriteFile(blocker, []byte("not a dir"), 0o644)
	badStateSvc := NewWithBusy(roots, filepath.Join(blocker, "shell-state.json"), nil)
	failDst := filepath.Join(t.TempDir(), "fail-dst")
	if o := badStateSvc.Move(failDst); o.OK || o.Kind != moveroot.KindFailed {
		t.Fatalf("mid-migration failure Move = %+v, want failed", o)
	}
	if roots.Current() != src {
		t.Fatalf("failed Move changed current root to %q", roots.Current())
	}
	if _, err := dataroot.AcquireRootGuard(src); !errors.Is(err, dataroot.ErrRootOccupied) {
		t.Fatalf("failed Move must keep source root lock held, got err=%v", err)
	}
	reFailDst, err := dataroot.AcquireRootGuard(failDst)
	if err != nil {
		t.Fatalf("failed Move must release target lock: %v", err)
	}
	_ = reFailDst.Release()

	// 3. 成功切换：目标锁全程持有并随切换移交给 roots，旧根锁释放；退出时释放新根锁。
	goodDst := filepath.Join(t.TempDir(), "good-dst")
	if o := svc.Move(goodDst); !o.OK || roots.Current() != goodDst {
		t.Fatalf("good Move = %+v, current=%q", o, roots.Current())
	}
	reOld, err := dataroot.AcquireRootGuard(src)
	if err != nil {
		t.Fatalf("old root lock should be released after switch: %v", err)
	}
	_ = reOld.Release()
	if _, err := dataroot.AcquireRootGuard(goodDst); !errors.Is(err, dataroot.ErrRootOccupied) {
		t.Fatalf("new root lock must remain held after Move returns, got err=%v", err)
	}
	if err := roots.ReleaseGuard(); err != nil {
		t.Fatalf("ReleaseGuard on quit: %v", err)
	}
	reQuit, err := dataroot.AcquireRootGuard(goodDst)
	if err != nil {
		t.Fatalf("quit must release current (post-switch) root lock: %v", err)
	}
	_ = reQuit.Release()
}

func TestStorageConcurrentMoveIntoSharedTargetOnlyOneWins(t *testing.T) {
	src1 := t.TempDir()
	_ = os.WriteFile(filepath.Join(src1, "one.txt"), []byte("from-one"), 0o644)
	src2 := t.TempDir()
	_ = os.WriteFile(filepath.Join(src2, "two.txt"), []byte("from-two"), 0o644)
	roots1 := dataroot.NewRoots(src1)
	roots2 := dataroot.NewRoots(src2)
	g1, err := dataroot.AcquireRootGuard(src1)
	if err != nil {
		t.Fatal(err)
	}
	g2, err := dataroot.AcquireRootGuard(src2)
	if err != nil {
		t.Fatal(err)
	}
	roots1.AttachGuard(g1)
	roots2.AttachGuard(g2)
	defer roots1.ReleaseGuard()
	defer roots2.ReleaseGuard()
	svc1 := NewWithBusy(roots1, filepath.Join(t.TempDir(), "s1.json"), nil)
	svc2 := NewWithBusy(roots2, filepath.Join(t.TempDir(), "s2.json"), nil)
	sharedDst := filepath.Join(t.TempDir(), "shared-target")

	start := make(chan struct{})
	outcomes := make(chan Outcome, 2)
	var wg sync.WaitGroup
	for _, s := range []*Service{svc1, svc2} {
		wg.Add(1)
		go func(s *Service) {
			defer wg.Done()
			<-start
			outcomes <- s.Move(sharedDst)
		}(s)
	}
	close(start)
	wg.Wait()
	close(outcomes)

	var winners, losers int
	for o := range outcomes {
		if o.OK {
			winners++
		} else {
			losers++
			if o.Kind != "busy" && o.Kind != moveroot.KindNotEmpty {
				t.Fatalf("losing Move kind = %q (%s), want busy or notEmpty", o.Kind, o.Message)
			}
		}
	}
	if winners != 1 || losers != 1 {
		t.Fatalf("concurrent Move winners=%d losers=%d, want 1/1", winners, losers)
	}
	if roots1.Current() == sharedDst && roots2.Current() == sharedDst {
		t.Fatal("both services switched to shared target")
	}
	oneOK, oneErr := os.ReadFile(filepath.Join(sharedDst, "one.txt"))
	twoOK, twoErr := os.ReadFile(filepath.Join(sharedDst, "two.txt"))
	if (oneErr == nil && string(oneOK) == "from-one") == (twoErr == nil && string(twoOK) == "from-two") {
		t.Fatalf("shared target must contain exactly one winner's data: one=(%q,%v) two=(%q,%v)", oneOK, oneErr, twoOK, twoErr)
	}
}
