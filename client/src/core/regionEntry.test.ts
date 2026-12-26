import { describe, expect, it } from "vitest";
import { newBoard, type Board, type ReferenceNode, type ResultNode, type TaskNode } from "../core/board";
import { BUILTIN_TABLE } from "../core/capabilities";
import { editBoard, regionAutoCreateChange } from "../core/edit";
import { regionEntryState, regionMarksOf, regionTargetViewsOf } from "./regionEntry";

const FLASH = "doubao-seedream-5-0-flash-260915";
const MOSS = "moss-image-base-1.0";
const DISCOVERY = { source: "live" as const, ids: [FLASH, MOSS], fetchedAt: "0" };

function refNode(id = "r1"): ReferenceNode {
  return { id, type: "reference", pos: [0, 0], size: [200, 200], extra: {}, path: "references/a.png", sha256: "abc", display_name: "a.png" };
}

function taskNode(id: string, model: string): TaskNode {
  return {
    id, type: "task", pos: [300, 0], size: [240, 200], extra: {},
    model, size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
    image_ports: 1, layer_decomposition: false, transparent_background: false, count: 1, last_submitted: null,
  };
}

describe("regionEntry 7 种前置状态解析器与未连线自动建模", () => {
  it("视频结果 / 归档只读 / 缺图占位均返回 hidden", () => {
    const video: ResultNode = {
      id: "v1", type: "result", pos: [0, 0], size: [200, 200], extra: {},
      task_id: "t1", file: "out.mp4", path: "2026-12-12/t1/out.mp4", layer_count: 0,
      media_type: "video",
      record: { model: "happywan", prompt: "p", negative_prompt: "", size_spec: { tier: "1K", ratio: "16:9", width: null, height: null }, submitted_at: "0", layers: [] },
    };
    const board: Board = { ...newBoard("t"), nodes: [refNode("r1"), video], edges: [] };
    expect(regionEntryState(board, BUILTIN_TABLE, DISCOVERY, new Set(), "v1")).toEqual({ kind: "hidden" });
    expect(regionEntryState(board, BUILTIN_TABLE, DISCOVERY, new Set(), "r1", { readOnly: true })).toEqual({ kind: "hidden" });
    expect(regionEntryState(board, BUILTIN_TABLE, DISCOVERY, new Set(), "r1", { missing: true })).toEqual({ kind: "hidden" });
  });

  it("未连线、单下游可编辑、多下游扇出、全不支持、全锁定全分支覆盖", () => {
    const base: Board = { ...newBoard("t"), nodes: [refNode("r1"), taskNode("t1", FLASH), taskNode("t2", MOSS)], edges: [] };

    // 1. 未连线
    const unc = regionEntryState(base, BUILTIN_TABLE, DISCOVERY, new Set(), "r1");
    expect(unc).toEqual({ kind: "unconnected", canAutoCreate: true, fallbackModelId: FLASH });

    // 2. 单下游可编辑
    const single: Board = {
      ...base,
      edges: [{ from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null, region: { rects: [[0.1, 0.1, 0.3, 0.3]], render: "highlight_overlay" }, system: false, extra: {} }],
    };
    expect(regionEntryState(single, BUILTIN_TABLE, DISCOVERY, new Set(), "r1")).toEqual({ kind: "single_editable", targetKey: "r1:out->t1:image:0" });
    expect(regionMarksOf(single, "r1")).toEqual([0]);

    // 3. 全锁定
    expect(regionEntryState(single, BUILTIN_TABLE, DISCOVERY, new Set(["t1"]), "r1").kind).toBe("locked");

    // 4. 多下游扇出（混合可编辑与不支持）
    const fanout: Board = {
      ...base,
      edges: [
        { from: ["r1", "out"], to: ["t2", "image:0"], source_layer: null, region: { rects: [[0.1, 0.1, 0.2, 0.2]], render: "highlight_overlay" }, system: false, extra: {} },
        { from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null, region: null, system: false, extra: {} },
      ],
    };
    const fan = regionEntryState(fanout, BUILTIN_TABLE, DISCOVERY, new Set(), "r1");
    expect(fan.kind).toBe("fanout");
    if (fan.kind === "fanout") {
      expect(fan.targets).toHaveLength(2);
      expect(fan.defaultTargetKey).toBe("r1:out->t1:image:0");
      expect(fan.targets[0].status).toBe("unsupported");
      expect(fan.targets[1].status).toBe("editable");
    }

    // 5. 全不支持（保留暂存计数）
    const onlyUnsup: Board = {
      ...base,
      edges: [{ from: ["r1", "out"], to: ["t2", "image:0"], source_layer: null, region: { rects: [[0.1, 0.1, 0.2, 0.2]], render: "highlight_overlay" }, system: false, extra: {} }],
    };
    expect(regionEntryState(onlyUnsup, BUILTIN_TABLE, DISCOVERY, new Set(), "r1")).toEqual({
      kind: "unsupported",
      modelName: "MOSS Base 1.0",
      stashedCount: 1,
    });
    expect(regionTargetViewsOf(onlyUnsup, BUILTIN_TABLE, new Set(), "r1")[0].disabledReason).toContain("不支持");
  });

  it("未连线图片直达局部修改：默认模型为 MOSS 时自动选用支持区域指示的图片模型", () => {
    const board: Board = { ...newBoard("t"), last_model: MOSS, nodes: [refNode("r1")], edges: [] };
    let seq = 0;
    const res = editBoard(board, regionAutoCreateChange("r1"), {
      table: BUILTIN_TABLE,
      discovery: DISCOVERY,
      locked: new Set(),
      imageSize: () => [512, 512],
      newId: () => `id_${++seq}`,
    });
    expect(res.step?.label).toBe("框选修改区域");
    const task = res.board.nodes.find((n) => n.type === "task");
    expect(task?.type).toBe("task");
    if (task?.type === "task") expect(task.model).toBe(FLASH);
  });

  it("缺失节点与非图片节点返回 hidden", () => {
    const board: Board = { ...newBoard("t"), nodes: [refNode("r1"), taskNode("t1", FLASH)], edges: [] };
    expect(regionEntryState(board, BUILTIN_TABLE, DISCOVERY, new Set(), "missing")).toEqual({ kind: "hidden" });
    expect(regionEntryState(board, BUILTIN_TABLE, DISCOVERY, new Set(), "t1")).toEqual({ kind: "hidden" });
  });

  it("上架清单没有可用区域编辑模型时未连线入口不可自动创建", () => {
    const board: Board = { ...newBoard("t"), nodes: [refNode("r1")], edges: [] };
    const empty = { format_version: BUILTIN_TABLE.format_version, models: [] };
    expect(regionEntryState(board, empty, DISCOVERY, new Set(), "r1")).toEqual({ kind: "unconnected", canAutoCreate: false });
  });

  it("多下游均可编辑时扇出默认目标取首个可编辑下游", () => {
    const QWEN = "qwen-image-3.0-pro";
    const board: Board = {
      ...newBoard("t"),
      nodes: [refNode("r1"), taskNode("t1", FLASH), taskNode("t2", QWEN)],
      edges: [
        { from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null, region: null, system: false, extra: {} },
        { from: ["r1", "out"], to: ["t2", "image:0"], source_layer: null, region: { rects: [[0.1, 0.1, 0.2, 0.2]], render: "highlight_overlay" }, system: false, extra: {} },
      ],
    };
    expect(regionEntryState(board, BUILTIN_TABLE, DISCOVERY, new Set(), "r1")).toEqual({
      kind: "fanout",
      targets: [
        { key: "r1:out->t1:image:0", label: "Seedream 5.0 Flash 的图1", rectCount: 0, status: "editable", disabledReason: null },
        { key: "r1:out->t2:image:0", label: "qwen-image-3.0-pro 的图1", rectCount: 1, status: "editable", disabledReason: null },
      ],
      defaultTargetKey: "r1:out->t1:image:0",
    });
  });

  it("全不支持且目标模型不在能力表时回落到任务模型 id 并汇总暂存区域数", () => {
    const board: Board = {
      ...newBoard("t"),
      nodes: [refNode("r1"), taskNode("t1", "ghost-model")],
      edges: [{ from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null, region: { rects: [[0.1, 0.1, 0.2, 0.2], [0.2, 0.2, 0.3, 0.3]], render: "highlight_overlay" }, system: false, extra: {} }],
    };
    expect(regionEntryState(board, BUILTIN_TABLE, DISCOVERY, new Set(), "r1")).toEqual({ kind: "unsupported", modelName: "ghost-model", stashedCount: 2 });
  });

  it("视频首帧/尾帧关键帧下游列入不支持框选，不再误判为未连线", () => {
    const videoTask = taskNode("tv", "happywan");
    const onlyKeyframe: Board = {
      ...newBoard("t"),
      nodes: [refNode("r1"), videoTask],
      edges: [{ from: ["r1", "out"], to: ["tv", "first_frame"], source_layer: null, region: null, system: false, extra: {} }],
    };
    const onlyState = regionEntryState(onlyKeyframe, BUILTIN_TABLE, DISCOVERY, new Set(), "r1");
    expect(onlyState.kind).toBe("unsupported");
    const kfViews = regionTargetViewsOf(onlyKeyframe, BUILTIN_TABLE, new Set(), "r1");
    expect(kfViews).toHaveLength(1);
    expect(kfViews[0]).toMatchObject({ status: "unsupported", label: expect.stringContaining("首帧") });

    const mixed: Board = {
      ...newBoard("t"),
      nodes: [refNode("r1"), taskNode("t1", FLASH), videoTask],
      edges: [
        { from: ["r1", "out"], to: ["tv", "last_frame"], source_layer: null, region: null, system: false, extra: {} },
        { from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null, region: null, system: false, extra: {} },
      ],
    };
    const mixedState = regionEntryState(mixed, BUILTIN_TABLE, DISCOVERY, new Set(), "r1");
    expect(mixedState.kind).toBe("fanout");
    if (mixedState.kind === "fanout") {
      expect(mixedState.targets).toHaveLength(2);
      expect(mixedState.targets[0]).toMatchObject({ status: "unsupported", label: expect.stringContaining("尾帧") });
      expect(mixedState.targets[1]).toMatchObject({ status: "editable" });
      expect(mixedState.defaultTargetKey).toBe("r1:out->t1:image:0");
    }
  });
});
