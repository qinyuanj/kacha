import { describe, expect, it } from "vitest";
import {
  confirmTextOf,
  DATA_ROOT_BLOCKED_TOAST,
  DATA_ROOT_UNSAVED_MESSAGE,
  moveBlockedReason,
  moveMessageOf,
  remapPath,
  remapUiState,
} from "./rules";

describe("数据根迁移纯规则", () => {
  it("阻断判定按迁移中、在途任务、画板包忙碌排序，并给出对应说明", () => {
    expect(moveBlockedReason({ moving: true, pending: 3, packBusy: true })).toBe("正在迁移数据位置");
    expect(moveBlockedReason({ moving: false, pending: 3, packBusy: true })).toContain("3 个任务");
    expect(moveBlockedReason({ moving: false, pending: 0, packBusy: true })).toContain("画板包");
    expect(moveBlockedReason({ moving: false, pending: 0, packBusy: false })).toBeNull();
    expect(DATA_ROOT_BLOCKED_TOAST).toBe("正在迁移数据位置，请等它结束");
    expect(DATA_ROOT_UNSAVED_MESSAGE).toContain("未保存");
  });

  it("只重映射数据根内的路径，根外路径原样保留，Windows 目标使用反斜杠", () => {
    expect(remapPath("C:/old/a.png", "C:/old", "D:/new").replace(/\\/g, "/")).toBe("D:/new/a.png");
    expect(remapPath("c:\\OLD\\sub\\b.png", "C:/old", "D:/new").replace(/\\/g, "/")).toBe("D:/new/sub/b.png");
    expect(remapPath("C:/old", "C:/old", "D:/new")).toBe("D:/new");
    expect(remapPath("C:/older/a.png", "C:/old", "D:/new")).toBe("C:/older/a.png");
    expect(remapPath("E:/other/a.png", "C:/old", "D:/new")).toBe("E:/other/a.png");
    expect(remapPath("/old/a.png", "/old", "/new")).toBe("/new/a.png");
  });

  it("重映射界面状态只动打开画板与当前画板，收藏、已读版本和未知顶层字段原样保留", () => {
    const next = remapUiState({
      open_boards: ["C:/old/a.ugcboard.json", "E:/outside/b.ugcboard.json"],
      active_board: "C:/old/a.ugcboard.json",
      favorite_models: ["lzxsvn/qwen-image-3.0-pro"],
      last_seen_version: "1.9.18",
      extra: { future_toggle: true, nested_pref: { density: "compact" } },
    }, "C:/old", "D:/new");
    expect(next.open_boards.map((p) => p.replace(/\\/g, "/"))).toEqual(["D:/new/a.ugcboard.json", "E:/outside/b.ugcboard.json"]);
    expect(next.active_board?.replace(/\\/g, "/")).toBe("D:/new/a.ugcboard.json");
    expect(next.favorite_models).toEqual(["lzxsvn/qwen-image-3.0-pro"]);
    expect(next.last_seen_version).toBe("1.9.18");
    expect(next.extra).toEqual({ future_toggle: true, nested_pref: { density: "compact" } });
    expect(remapUiState({ open_boards: [], active_board: null }, "C:/old", "D:/new").active_board).toBeNull();
  });

  it("给出一致的中文结局与确认文案", () => {
    expect(moveMessageOf({ kind: "moved", root: "D:/new", files: 4 })).toBe("已迁移 4 个文件到 D:/new");
    expect(moveMessageOf({ kind: "cancelled" })).toBe("已取消迁移；数据仍在原来的位置");
    expect(moveMessageOf({ kind: "failed", message: "磁盘已满" })).toBe("磁盘已满");
    expect(confirmTextOf("D:/new")).toContain("D:/new");
    expect(confirmTextOf("D:/new")).toContain("旧位置会保留不动");
  });
});
