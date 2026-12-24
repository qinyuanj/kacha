//go:build windows

package startupadmission

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestIsPendingRollbackRespectsHeldStartedLock(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	installDir := filepath.Dir(exe)
	prev := filepath.Join(installDir, ".mygo-previous")
	_ = os.RemoveAll(prev)
	if err := os.MkdirAll(prev, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(prev) })

	if err := os.WriteFile(filepath.Join(prev, "update"), []byte("1.6.0\nfrom 1.5.0\nstarted\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	lockPath := filepath.Join(prev, "started.lock")
	f, err := os.OpenFile(lockPath, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var ol windows.Overlapped
	if err := windows.LockFileEx(windows.Handle(f.Fd()), 1|2, 0, 1, 0, &ol); err != nil {
		t.Fatal(err)
	}
	defer windows.UnlockFileEx(windows.Handle(f.Fd()), 0, 1, 0, &ol)

	// started.lock 正被首启进程持有（首启仍存活）→ 不判为待回滚，走分支 A 转发拒启。
	if IsPendingRollback("1.6.0", false) {
		t.Fatal("started.lock 仍被存活首启持有时不得判为待回滚")
	}
}
