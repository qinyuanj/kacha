package dataroot

import (
	"bytes"
	"os"
	"path/filepath"
	"testing"
	"time"
)

func TestResolveRememberAndRoots(t *testing.T) {
	base := t.TempDir()
	state := StatePath(base)
	def := filepath.Join(base, "data")
	got, err := Resolve(state, def)
	if err != nil || got != def {
		t.Fatalf("Resolve = %q, %v", got, err)
	}
	alt := filepath.Join(base, "alt")
	_ = os.MkdirAll(alt, 0o755)
	if err := Remember(state, alt, def); err != nil {
		t.Fatal(err)
	}
	if got, err := Resolve(state, def); err != nil || got != alt {
		t.Fatalf("Resolve remembered = %q, %v", got, err)
	}
	// 损坏的状态文件自动修复回默认目录
	_ = os.WriteFile(state, []byte("{bad"), 0o644)
	if got, err := Resolve(state, def); err != nil || got != def {
		t.Fatalf("Resolve broken = %q, %v", got, err)
	}
	roots := NewRoots(def)
	roots.Switch(alt)
	if roots.Current() != alt || !roots.BeginMove() || !roots.Moving() {
		t.Fatalf("Roots state mismatch")
	}
	roots.EndMove()

	// TryUse 与 BeginMoveOrBusy 双向原子互斥，释放幂等。
	gotRoot, release := roots.TryUse("正在更新")
	if gotRoot != alt || release == nil {
		t.Fatalf("TryUse = (%q, nil=%v), want (%q, non-nil)", gotRoot, release == nil, alt)
	}
	if reason := roots.BeginMoveOrBusy(); reason != "正在更新" {
		t.Fatalf("BeginMoveOrBusy while in use = %q, want 正在更新", reason)
	}
	if _, second := roots.TryUse("并发占用"); second != nil {
		t.Fatal("并发二次 TryUse 必须拒绝")
	}
	release()
	release() // 幂等
	if reason := roots.BeginMoveOrBusy(); reason != "" {
		t.Fatalf("释放后 BeginMoveOrBusy = %q, want empty", reason)
	}
	if _, duringMove := roots.TryUse("迁移期间占用"); duringMove != nil {
		t.Fatal("迁移期间 TryUse 必须拒绝")
	}
	roots.EndMove()
}

func TestPlanIsReadOnlyAndPreservesFallbackSemantics(t *testing.T) {
	// 1. 尚无状态文件且默认根不存在：Plan 只读返回默认根，不建目录不写状态；Commit 后落盘。
	base1 := t.TempDir()
	state1 := StatePath(filepath.Join(base1, "Kacha Dev"))
	def1 := filepath.Join(base1, "Kacha Dev", "data")
	plan1, err := Plan(state1, def1)
	if err != nil || plan1.Root != def1 {
		t.Fatalf("Plan fresh = (%+v, %v), want %q", plan1, err, def1)
	}
	if _, err := os.Stat(state1); !os.IsNotExist(err) {
		t.Fatalf("Plan 不得创建状态文件 %s: %v", state1, err)
	}
	if _, err := os.Stat(filepath.Dir(state1)); !os.IsNotExist(err) {
		t.Fatalf("Plan 不得创建应用数据目录 %s: %v", filepath.Dir(state1), err)
	}
	if _, err := os.Stat(def1); !os.IsNotExist(err) {
		t.Fatalf("Plan 不得创建默认根 %s: %v", def1, err)
	}
	if err := plan1.Commit(); err != nil {
		t.Fatalf("Commit fresh: %v", err)
	}
	if info, err := os.Stat(def1); err != nil || !info.IsDir() {
		t.Fatalf("Commit 应创建数据根 %s: %v", def1, err)
	}
	if _, err := os.Stat(state1); err != nil {
		t.Fatalf("Commit 应写入状态文件 %s: %v", state1, err)
	}

	// 2. 既有回退语义：保存的 root 不存在而 previous 存在时，Plan 返回 previous 且不改写状态文件内容或 mtime。
	base2 := t.TempDir()
	state2 := StatePath(base2)
	prevDir := filepath.Join(base2, "prev-data")
	missingDir := filepath.Join(base2, "missing-data")
	if err := os.MkdirAll(prevDir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := Remember(state2, missingDir, prevDir); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Now().Add(-2 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(state2, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	beforeBytes, err := os.ReadFile(state2)
	if err != nil {
		t.Fatal(err)
	}
	beforeInfo, err := os.Stat(state2)
	if err != nil {
		t.Fatal(err)
	}

	plan2, err := Plan(state2, filepath.Join(base2, "default-data"))
	if err != nil || plan2.Root != prevDir {
		t.Fatalf("Plan fallback = (%+v, %v), want %q", plan2, err, prevDir)
	}
	afterBytes, err := os.ReadFile(state2)
	if err != nil {
		t.Fatal(err)
	}
	afterInfo, err := os.Stat(state2)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(afterBytes, beforeBytes) || !afterInfo.ModTime().Equal(beforeInfo.ModTime()) {
		t.Fatalf("Plan 不得改写回退前 shell-state.json：bytesEqual=%v mtime=%v vs %v",
			bytes.Equal(afterBytes, beforeBytes), afterInfo.ModTime(), beforeInfo.ModTime())
	}
	if _, err := os.Stat(missingDir); !os.IsNotExist(err) {
		t.Fatalf("Plan 不得创建已缺失的目标根 %s: %v", missingDir, err)
	}
	if err := plan2.Commit(); err != nil {
		t.Fatalf("Commit fallback: %v", err)
	}
	committedBytes, err := os.ReadFile(state2)
	if err != nil {
		t.Fatal(err)
	}
	if bytes.Contains(committedBytes, []byte("previous")) {
		t.Fatalf("Commit 回退后应清除 previous 字段，实际 %s", committedBytes)
	}
}
