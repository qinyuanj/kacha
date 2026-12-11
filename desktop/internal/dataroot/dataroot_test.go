package dataroot

import (
	"os"
	"path/filepath"
	"testing"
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
}
