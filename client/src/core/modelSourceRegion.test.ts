import { describe, expect, it } from "vitest";
import { newBoard, type Board, type ResultNode } from "./board";
import { BUILTIN_TABLE, findModel, type CapabilityTable } from "./capabilities";
import { editBoard, regionAutoCreateChange } from "./edit";
import { continueEditing } from "./iterate";
import { regionEntryState } from "./regionEntry";
import type { SourceState } from "./settings";

const FLASH = "doubao-seedream-5-0-flash-260915";
const QWEN = "qwen-image-3.0-pro";
const NO_REGION = { highlight_overlay: "unsupported" as const, marked_image: "unsupported" as const, bbox_tag: "unsupported" as const };

function sourceState(prefix: "lzxsvn" | "openai", ids: string[], keyConfigured = true): SourceState {
  return {
    source: {
      prefix,
      base_url: prefix === "openai" ? "https://api.openai.com/v1" : "http://lzxsvn:3001",
      protocol: "openai-compatible",
    },
    keyConfigured,
    discovery: ids.length > 0 ? { source: "live", ids, fetchedAt: "2026-12-26T00:00:00Z" } : { source: "none" },
  };
}

function resultOf(model: string): ResultNode {
  return {
    id: "res1", type: "result", pos: [0, 0], size: [200, 200], extra: {}, task_id: "old", file: "result.png", path: "2026-12-26/old/result.png", layer_count: 0,
    record: { model, prompt: "猫", negative_prompt: "", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, submitted_at: "2026-12-26T00:00:00Z" },
  };
}

function tableWithoutFlashRegion(): CapabilityTable {
  return {
    ...BUILTIN_TABLE,
    models: BUILTIN_TABLE.models.map((model) => model.model_id === FLASH ? { ...model, region_hint: NO_REGION } : model),
  };
}

describe("多来源与区域编辑融合", () => {
  it("继续编辑继承来源的可用区域模型保留完整前缀", () => {
    const board: Board = { ...newBoard("区域继承"), nodes: [resultOf(`openai/${QWEN}`)], edges: [] };
    const sources = [sourceState("lzxsvn", [FLASH]), sourceState("openai", [QWEN])];
    const outcome = continueEditing(board, BUILTIN_TABLE, { source: "none" }, ["res1"], "res1", { taskId: "t1", promptId: "p1" }, null, null, true, sources);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const task = outcome.board.nodes.find((node) => node.id === "t1");
    expect(task?.type === "task" && task.model).toBe(`openai/${QWEN}`);
  });

  it("继承模型不支持框选时只回退到已配置可用来源的区域模型；全部不可用则明确拒绝", () => {
    const board: Board = { ...newBoard("区域回退"), nodes: [resultOf(`openai/${FLASH}`)], edges: [] };
    const sources = [sourceState("lzxsvn", [FLASH], false), sourceState("openai", [FLASH, QWEN])];
    const table = tableWithoutFlashRegion();
    const outcome = continueEditing(board, table, { source: "none" }, ["res1"], "res1", { taskId: "t1", promptId: "p1" }, null, null, true, sources);
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const task = outcome.board.nodes.find((node) => node.id === "t1");
    expect(task?.type === "task" && task.model).toBe(`openai/${QWEN}`);

    const noneAvailable: CapabilityTable = {
      ...BUILTIN_TABLE,
      models: BUILTIN_TABLE.models.map((model) => ({ ...model, region_hint: NO_REGION })),
    };
    expect(continueEditing(board, noneAvailable, { source: "none" }, ["res1"], "res1", { taskId: "t2", promptId: "p2" }, null, null, true, sources)).toEqual({
      ok: false,
      reason: "上架清单中没有支持框选修改区域的图片模型",
    });
  });

  it("EditEnv 透传来源状态到区域自动创建，写入来源限定模型而非裸 ID", () => {
    const board: Board = { ...newBoard("区域自动创建"), nodes: [{ id: "r1", type: "reference", pos: [0, 0], size: [200, 100], extra: {}, path: "a.png", sha256: "s", display_name: "a.png" }], edges: [] };
    const sources = [sourceState("lzxsvn", [], false), sourceState("openai", [QWEN])];
    const result = editBoard(board, regionAutoCreateChange("r1"), {
      table: BUILTIN_TABLE,
      discovery: { source: "none" },
      locked: new Set(),
      imageSize: () => undefined,
      newId: (() => { let seq = 0; return () => `new${++seq}`; })(),
      sources,
    });
    expect(result.step?.label).toBe("框选修改区域");
    const task = result.board.nodes.find((node) => node.type === "task");
    expect(task?.type === "task" && task.model).toBe(`openai/${QWEN}`);
    expect(task?.type === "task" && findModel(BUILTIN_TABLE, task.model)?.model_id).toBe(QWEN);
  });

  it("区域入口按已配置来源判断能否自动创建，并给出带前缀的回落模型标识", () => {
    const board: Board = { ...newBoard("区域入口"), nodes: [{ id: "r1", type: "reference", pos: [0, 0], size: [200, 100], extra: {}, path: "a.png", sha256: "s", display_name: "a.png" }], edges: [] };
    const available = [sourceState("lzxsvn", [], false), sourceState("openai", [QWEN])];
    expect(regionEntryState(board, BUILTIN_TABLE, { source: "none" }, new Set(), "r1", { sources: available })).toEqual({
      kind: "unconnected",
      canAutoCreate: true,
      fallbackModelId: `openai/${QWEN}`,
    });
    expect(regionEntryState(board, BUILTIN_TABLE, { source: "live", ids: [QWEN], fetchedAt: "0" }, new Set(), "r1", {
      sources: [sourceState("lzxsvn", [QWEN], false)],
    })).toEqual({ kind: "unconnected", canAutoCreate: false });
  });
});
