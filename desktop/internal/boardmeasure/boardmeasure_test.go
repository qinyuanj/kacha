package boardmeasure

import (
	"os"
	"path/filepath"
	"testing"
)

func TestNodeRefsAndBoardBytes(t *testing.T) {
	root := t.TempDir()
	td := "2026-01-01/20260101T000000Z-aaaa1111"
	_ = os.MkdirAll(filepath.Join(root, filepath.FromSlash(td)), 0o755)
	_ = os.WriteFile(filepath.Join(root, filepath.FromSlash(td), "result.png"), make([]byte, 300), 0o644)
	_ = os.MkdirAll(filepath.Join(root, "导入参考图"), 0o755)
	_ = os.WriteFile(filepath.Join(root, "导入参考图", "r.png"), make([]byte, 200), 0o644)

	board := `{"format_version":2,"nodes":[{"id":"1","type":"result","path":"` + td + `/result.png"},{"id":"2","type":"reference","path":"导入参考图/r.png"},{"id":"3","type":"reference","path":"../outside.png"}]}`
	refs, ok := NodeRefs(board)
	if !ok || len(refs) < 2 {
		t.Fatalf("NodeRefs = %+v, %v", refs, ok)
	}
	if got := BoardBytes(root, &board, nil); got == nil || *got != 500 {
		t.Fatalf("BoardBytes = %v, want 500", got)
	}
	bad := "{bad"
	if got := BoardBytes(root, &bad, &board); got == nil || *got != 500 {
		t.Fatalf("BoardBytes fallback = %v", got)
	}
	if got := BoardBytes(root, &bad, nil); got != nil {
		t.Fatalf("BoardBytes unreadable = %v", *got)
	}
}
