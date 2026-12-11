package usageservice

import (
	"os"
	"path/filepath"
	"testing"
	"time"

	"github.com/qinyuanj/kacha/desktop/internal/localstore"
)

func TestUsageCleanupRecycleAndRestore(t *testing.T) {
	root := t.TempDir()
	store := localstore.New(root)
	now := time.Date(2026, 2, 1, 0, 0, 0, 0, time.UTC)
	svc := NewWithClock(store, func() time.Time { return now })

	refDir := "2026-01-01/20260101T000000Z-aaaa1111"
	unrefDir := "2026-01-01/20260101T000000Z-bbbb2222"
	for _, d := range []string{refDir, unrefDir} {
		full := filepath.Join(root, filepath.FromSlash(d))
		_ = os.MkdirAll(full, 0o755)
		_ = os.WriteFile(filepath.Join(full, "result.png"), make([]byte, 1024), 0o644)
	}
	boardJSON := `{"format_version":2,"title":"b","nodes":[{"id":"n1","type":"result","path":"` + refDir + `/result.png"}],"edges":[]}`
	if _, r := store.CreateBoard("b", boardJSON); !r.OK {
		t.Fatal(r)
	}

	if o := svc.SetLimit(500); !o.OK {
		t.Fatalf("SetLimit = %+v", o)
	}
	u, err := svc.Usage()
	if err != nil || u.TotalBytes < 2048 || u.LimitBytes == nil || *u.LimitBytes != 500 || u.LimitLevel != "alert" || len(u.Unreferenced) != 1 {
		t.Fatalf("Usage = %+v, %v", u, err)
	}

	// 清理未引用目录（被引用的目录即使传入也必须跳过）
	clean := svc.Cleanup([]string{refDir, unrefDir})
	if !clean.OK || len(clean.Moved) != 1 || len(clean.Skipped) != 1 {
		t.Fatalf("Cleanup = %+v", clean)
	}
	rec := svc.Recycle()
	if len(rec) != 1 {
		t.Fatalf("Recycle = %+v", rec)
	}
	if o := svc.Restore(rec[0].ID); !o.OK {
		t.Fatalf("Restore = %+v", o)
	}
	if _, err := os.Stat(filepath.Join(root, filepath.FromSlash(unrefDir), "result.png")); err != nil {
		t.Fatalf("restored file missing: %v", err)
	}
	// 再次清理并过期清除
	_ = svc.Cleanup([]string{unrefDir})
	now = now.Add(40 * 24 * time.Hour)
	if o := svc.PurgeExpired(); !o.OK || len(svc.Recycle()) != 0 {
		t.Fatalf("PurgeExpired = %+v, recycle=%+v", o, svc.Recycle())
	}
}
