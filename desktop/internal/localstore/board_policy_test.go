package localstore

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

// 共享画板策略契约（contracts/board-policy.json）由 TS 前端直接 import，
// Go 本地存储常量无法编译期引用 JSON；这里直接比对编译后的常量值，
// 任一端单独修改 archive_dir 或 default_board_title 都会使本测试失败。
func TestBoardPolicyMatchesSharedContract(t *testing.T) {
	path := filepath.Join("..", "..", "..", "contracts", "board-policy.json")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读共享画板策略契约失败: %v", err)
	}
	var policy struct {
		ArchiveDir        string `json:"archive_dir"`
		DefaultBoardTitle string `json:"default_board_title"`
	}
	if err := json.Unmarshal(data, &policy); err != nil {
		t.Fatalf("解析共享画板策略契约失败: %v", err)
	}
	if policy.ArchiveDir == "" || policy.DefaultBoardTitle == "" {
		t.Fatalf("共享画板策略契约字段为空: %+v", policy)
	}
	if ArchiveDir != policy.ArchiveDir {
		t.Errorf("ArchiveDir = %q，与 board-policy.json archive_dir %q 不一致", ArchiveDir, policy.ArchiveDir)
	}
	if DefaultBoardTitle != policy.DefaultBoardTitle {
		t.Errorf("DefaultBoardTitle = %q，与 board-policy.json default_board_title %q 不一致", DefaultBoardTitle, policy.DefaultBoardTitle)
	}
}
