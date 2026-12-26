import { describe, expect, it } from "vitest";
import { newBoard, type Board, type ReferenceNode, type ResultNode } from "./board";
import { BUILTIN_TABLE, findModel, RETIRED_LITE_MODEL, type CapabilityTable } from "./capabilities";
import { continueEditing } from "./iterate";
import type { SizeSpec } from "./size";

const FLASH = "doubao-seedream-5-0-flash-260915";
const QWEN = "qwen-image-3.0-pro";
const DISCOVERY = { source: "live" as const, ids: [FLASH, QWEN], fetchedAt: "0" };
const ALL_REGION_UNSUPPORTED = { highlight_overlay: "unsupported" as const, marked_image: "unsupported" as const, bbox_tag: "unsupported" as const };

function refNode(id: string): ReferenceNode {
  return { id, type: "reference", pos: [0, 0], size: [200, 200], extra: {}, path: `references/${id}.png`, sha256: id, display_name: `${id}.png` };
}

function resultNode(id: string, model: string, size_spec: SizeSpec): ResultNode {
  return {
    id, type: "result", pos: [300, 0], size: [200, 200], extra: {},
    task_id: `sub_${id}`, file: "result.png", path: `2026-12-25/${id}/result.png`, layer_count: 0,
    record: { model, prompt: "p", negative_prompt: "", size_spec, submitted_at: "0" },
  };
}

describe("continueEditing 的模型选择与参考图上限校验", () => {
  it("普通继续编辑保留退役模型继承契约；区域编辑路径回退到支持区域指示的可用模型或先说明原因", () => {
    const spec: SizeSpec = {
      tier: "1K", ratio: "16:9", width: null, height: null,
      auto_ratio: { ratio: "16:9", image: 1, source: [1600, 900] },
    };
    const board: Board = { ...newBoard("退役"), nodes: [resultNode("res1", RETIRED_LITE_MODEL, spec)], edges: [] };
    // 普通「以此继续编辑」保留退役模型
    const plain = continueEditing(board, BUILTIN_TABLE, DISCOVERY, ["res1"], "res1", { taskId: "t2", promptId: "p2" });
    expect(plain.ok).toBe(true);
    if (!plain.ok) return;
    const task = plain.board.nodes.find((n) => n.id === "t2");
    expect(task?.type).toBe("task");
    if (task?.type !== "task") return;
    expect(task.model).toBe(RETIRED_LITE_MODEL);
    expect(task.size_spec).toEqual({
      tier: "1K", ratio: "16:9", width: null, height: null,
      auto_ratio: { ratio: "16:9", image: null, source: null },
    });

    // 区域编辑路径必须选用支持框选的模型，不把退役模型写入任务
    const regionEd = continueEditing(board, BUILTIN_TABLE, DISCOVERY, ["res1"], "res1", { taskId: "t_reg", promptId: "p_reg" }, null, null, true);
    expect(regionEd.ok).toBe(true);
    if (!regionEd.ok) return;
    const regTask = regionEd.board.nodes.find((n) => n.id === "t_reg");
    expect(regTask?.type).toBe("task");
    if (regTask?.type === "task") expect(regTask.model).toBe(FLASH);

    // 退役模型且清单无支持区域模型时，变更前拒绝并说明原因
    const noRegionTable: CapabilityTable = {
      format_version: BUILTIN_TABLE.format_version,
      models: BUILTIN_TABLE.models.map((m) => ({ ...m, region_hint: ALL_REGION_UNSUPPORTED })),
    };
    expect(continueEditing(board, noRegionTable, DISCOVERY, ["res1"], "res1", { taskId: "t_no", promptId: "p_no" }, null, null, true)).toEqual({
      ok: false,
      reason: "上架清单中没有支持框选修改区域的图片模型",
    });

    const noRatio: Board = {
      ...newBoard("退役无比例"),
      nodes: [resultNode("res2", RETIRED_LITE_MODEL, { tier: "1K", ratio: null, width: null, height: null })],
      edges: [],
    };
    const continued = continueEditing(noRatio, BUILTIN_TABLE, DISCOVERY, ["res2"], "res2", { taskId: "t3", promptId: "p3" });
    expect(continued.ok).toBe(true);
    if (!continued.ok) return;
    const task2 = continued.board.nodes.find((n) => n.id === "t3");
    expect(task2?.type).toBe("task");
    if (task2?.type === "task") expect(task2.size_spec.auto_ratio).toEqual({ ratio: "1:1", image: null, source: null });
  });

  it("上架清单没有图片编辑模型时拒绝，并给出明确原因", () => {
    const board: Board = { ...newBoard("空清单"), nodes: [refNode("r1")], edges: [] };
    const empty: CapabilityTable = { format_version: BUILTIN_TABLE.format_version, models: [] };
    expect(continueEditing(board, empty, DISCOVERY, ["r1"], "r1", { taskId: "t1", promptId: "p1" })).toEqual({
      ok: false,
      reason: "上架清单中没有支持图片编辑的模型",
    });
  });

  it("要求区域编辑但上架清单没有支持区域指示的图片模型时拒绝", () => {
    const flash = findModel(BUILTIN_TABLE, FLASH)!;
    const table: CapabilityTable = {
      format_version: BUILTIN_TABLE.format_version,
      models: [{ ...flash, region_hint: ALL_REGION_UNSUPPORTED }],
    };
    const board: Board = { ...newBoard("无区域模型"), nodes: [refNode("r1")], edges: [] };
    expect(continueEditing(board, table, DISCOVERY, ["r1"], "r1", { taskId: "t1", promptId: "p1" }, null, null, true)).toEqual({
      ok: false,
      reason: "上架清单中没有支持框选修改区域的图片模型",
    });
  });

  it("要求区域编辑且默认模型不支持时回退到支持区域指示的编辑模型", () => {
    const flash = findModel(BUILTIN_TABLE, FLASH)!;
    const qwen = findModel(BUILTIN_TABLE, QWEN)!;
    const table: CapabilityTable = {
      format_version: BUILTIN_TABLE.format_version,
      models: [{ ...flash, region_hint: ALL_REGION_UNSUPPORTED }, qwen],
    };
    const board: Board = { ...newBoard("回退区域模型"), nodes: [refNode("r1")], edges: [] };
    const res = continueEditing(board, table, DISCOVERY, ["r1"], "r1", { taskId: "t1", promptId: "p1" }, null, null, true);
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const task = res.board.nodes.find((n) => n.id === "t1");
    expect(task?.type === "task" && task.model).toBe(QWEN);
  });

  it("选中参考图数超过模型上限时拒绝，恰好等于上限时允许", () => {
    const board: Board = {
      ...newBoard("上限"),
      last_model: QWEN,
      nodes: [refNode("r1"), refNode("r2"), refNode("r3"), refNode("r4")],
      edges: [],
    };
    expect(continueEditing(board, BUILTIN_TABLE, DISCOVERY, ["r1", "r2", "r3", "r4"], "r1", { taskId: "t1", promptId: "p1" })).toEqual({
      ok: false,
      reason: "qwen-image-3.0-pro 最多接 3 张参考图，选中了 4 张",
    });
    const three = continueEditing(board, BUILTIN_TABLE, DISCOVERY, ["r1", "r2", "r3"], "r1", { taskId: "t2", promptId: "p2" });
    expect(three.ok).toBe(true);
  });
});
