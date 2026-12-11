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

func TestBoardBytesVideoTaskDirDedup(t *testing.T) {
	root := t.TempDir()
	td1 := "2026-12-11/20261211T120000Z-vid00001"
	td2 := "2026-12-11/20261211T120500Z-vid00002"
	_ = os.MkdirAll(filepath.Join(root, filepath.FromSlash(td1)), 0o755)
	_ = os.MkdirAll(filepath.Join(root, filepath.FromSlash(td2)), 0o755)
	_ = os.MkdirAll(filepath.Join(root, "导入参考图"), 0o755)

	// td1 包含完整视频任务目录：task.json + remote.json + 输入快照 + result.mp4 + poster.jpg
	_ = os.WriteFile(filepath.Join(root, filepath.FromSlash(td1), "task.json"), make([]byte, 100), 0o644)
	_ = os.WriteFile(filepath.Join(root, filepath.FromSlash(td1), "remote.json"), make([]byte, 80), 0o644)
	_ = os.WriteFile(filepath.Join(root, filepath.FromSlash(td1), "reference-1.png"), make([]byte, 200), 0o644)
	_ = os.WriteFile(filepath.Join(root, filepath.FromSlash(td1), "result.mp4"), make([]byte, 1000), 0o644)
	_ = os.WriteFile(filepath.Join(root, filepath.FromSlash(td1), "poster.jpg"), make([]byte, 120), 0o644)
	// td1 总计 = 1500

	// td2 作为 copy_task_ids 指向的视频任务目录
	_ = os.WriteFile(filepath.Join(root, filepath.FromSlash(td2), "task.json"), make([]byte, 50), 0o644)
	_ = os.WriteFile(filepath.Join(root, filepath.FromSlash(td2), "result.mp4"), make([]byte, 400), 0o644)
	// td2 总计 = 450

	// 导入参考图目录中的重定位外部视频
	_ = os.WriteFile(filepath.Join(root, "导入参考图", "relocated.mp4"), make([]byte, 300), 0o644)
	// 未被画板引用的无关任务目录不应计入
	tdUnused := "2026-12-11/20261211T121000Z-unused01"
	_ = os.MkdirAll(filepath.Join(root, filepath.FromSlash(tdUnused)), 0o755)
	_ = os.WriteFile(filepath.Join(root, filepath.FromSlash(tdUnused), "result.mp4"), make([]byte, 9999), 0o644)

	board := `{
		"format_version": 2,
		"nodes": [
			{"id":"t1","type":"task","last_submitted":{"task_id":"20261211T120000Z-vid00001","copy_task_ids":["20261211T120000Z-vid00001","20261211T120500Z-vid00002"]}},
			{"id":"r1","type":"result","media_type":"video","task_id":"20261211T120000Z-vid00001","path":"` + td1 + `/result.mp4","poster":"` + td1 + `/poster.jpg"},
			{"id":"r2","type":"result","media_type":"video","task_id":"20261211T120000Z-vid00001","path":"` + td1 + `/result.mp4","poster":"` + td1 + `/poster.jpg"},
			{"id":"r3","type":"result","media_type":"video","task_id":"20261211T120000Z-vid00001","path":"导入参考图/relocated.mp4","poster":"` + td1 + `/poster.jpg"}
		]
	}`
	// 期望：td1(1500, 只计一次) + td2(450) + 导入参考图/relocated.mp4(300) = 2250
	got := BoardBytes(root, &board, nil)
	if got == nil || *got != 2250 {
		t.Fatalf("BoardBytes(video dedup) = %v, want 2250", got)
	}
}
