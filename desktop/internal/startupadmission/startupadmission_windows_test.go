//go:build windows

package startupadmission

import (
	"os"
	"path/filepath"
	"testing"

	"golang.org/x/sys/windows"
)

func TestReadRollbackMarkNeverProbesOrLocksStartedLock(t *testing.T) {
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

	// started.lock 即使被存活首启持有，准入模块也不再自行探测它：
	// 版本匹配且 started 已置位时一律交给无正式锁分支，由框架在 App.Run 内原子判定 started.lock。
	if got := readRollbackMark("1.6.0", false); got != markPendingRollback {
		t.Fatalf("started=true 且版本匹配时 readRollbackMark 应为 markPendingRollback（不探测 started.lock），实际 %v", got)
	}
}
