package storage

import (
	"os"
	"path/filepath"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
)

func TestStorageServiceMoveAndGuards(t *testing.T) {
	src := t.TempDir()
	_ = os.WriteFile(filepath.Join(src, "a.txt"), []byte("hello"), 0o644)
	roots := dataroot.NewRoots(src)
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
