//go:build windows

package dataroot

import (
	"encoding/hex"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestRootMutexNameCanonicalAliases(t *testing.T) {
	base := t.TempDir()
	target := filepath.Join(base, "dev-default", "data")
	alias := filepath.Join(base, ".", "dev-default", "..", "dev-default", "data") + string(os.PathSeparator)

	got, err := RootMutexName(target)
	if err != nil {
		t.Fatal(err)
	}
	aliasGot, err := RootMutexName(alias)
	if err != nil {
		t.Fatal(err)
	}
	upperGot, err := RootMutexName(strings.ToUpper(target))
	if err != nil {
		t.Fatal(err)
	}
	const prefix = `Local\kacha-data-root-`
	if !strings.HasPrefix(got, prefix) || len(strings.TrimPrefix(got, prefix)) != 16 {
		t.Fatalf("RootMutexName = %q, want %s<16 hex>", got, prefix)
	}
	if _, err := hex.DecodeString(strings.TrimPrefix(got, prefix)); err != nil {
		t.Fatalf("mutex suffix not hex: %q", got)
	}
	if aliasGot != got || upperGot != got {
		t.Fatalf("aliases produced different mutex names: %q / %q / %q", got, aliasGot, upperGot)
	}
	other, err := RootMutexName(filepath.Join(base, "other-root"))
	if err != nil {
		t.Fatal(err)
	}
	if other == got {
		t.Fatalf("different roots share mutex %q", got)
	}
}

func TestAcquireRootGuardExclusiveAndLifecycle(t *testing.T) {
	root := filepath.Join(t.TempDir(), "not-yet-created-root")
	g1, err := AcquireRootGuard(root)
	if err != nil || g1 == nil {
		t.Fatalf("first AcquireRootGuard = (%v, %v)", g1, err)
	}
	// 锁定本身不得在目标根内创建文件或目录，避免干扰迁移 ensureEmpty 判定。
	if _, statErr := os.Stat(root); !os.IsNotExist(statErr) {
		t.Fatalf("AcquireRootGuard 不应创建目标目录 %s: %v", root, statErr)
	}

	if _, err := AcquireRootGuard(strings.ToUpper(root)); !errors.Is(err, ErrRootOccupied) {
		t.Fatalf("second AcquireRootGuard while held err = %v, want ErrRootOccupied", err)
	}

	other, err := AcquireRootGuard(filepath.Join(t.TempDir(), "other-root"))
	if err != nil {
		t.Fatalf("different root must be acquirable concurrently: %v", err)
	}
	if err := other.Release(); err != nil {
		t.Fatalf("release other guard: %v", err)
	}

	if err := g1.Release(); err != nil {
		t.Fatalf("Release g1: %v", err)
	}
	if err := g1.Release(); err != nil {
		t.Fatalf("idempotent Release g1: %v", err)
	}

	g2, err := AcquireRootGuard(root)
	if err != nil {
		t.Fatalf("AcquireRootGuard after Release must succeed: %v", err)
	}
	_ = g2.Release()
}

func TestAcquirePlatformRootMutexUnknownErrorFailsClosed(t *testing.T) {
	release, exists, err := acquirePlatformRootMutex("invalid\x00mutex-name")
	if err == nil || exists || release != nil {
		t.Fatalf("invalid mutex name = (release=%v, exists=%v, err=%v), want err!=nil and no guard", release != nil, exists, err)
	}
}
