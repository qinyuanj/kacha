import { describe, expect, it } from "vitest";
import { newBoard, type Board, type TaskNode } from "./board";
import { BUILTIN_TABLE } from "./capabilities";
import { editBoard, type BoardChange, type EditEnv } from "./edit";
import { buildGenerationRequest } from "./gateway";
import { canConnect, taskPorts } from "./graph";
import { prepareJob, prepareRegenerate, writeJob, type RunDeps } from "./run";
import { recordParamsSummary, taskParamsSummary } from "./sendSummary";
import type { SourceState } from "./settings";
import { readTaskRecord, taskFilePath } from "./taskDir";
import { sendPlanOf, submissionBlockers, taskView } from "./taskView";
import { PNG_1X1 } from "./testing/png";

const SUNBURST = "gpt-image-2.6-sunburst";
const FLARE = "gpt-image-2.6-flare";

function sources(ids: Record<string, string[]>): Record<string, SourceState> {
  return Object.fromEntries(Object.entries(ids).map(([prefix, models]) => [prefix, {
    source: { prefix, base_url: prefix === "openai" ? "https://api.openai.com/v1" : "https://team.example/v1", protocol: "openai-compatible" },
    keyConfigured: true,
    discovery: { source: "live", ids: models, fetchedAt: "2026-12-26T00:00:00Z" },
  }]));
}

function boardWith(model: string, output_options?: TaskNode["output_options"]): Board {
  return {
    ...newBoard("GPT 全链"),
    nodes: [
      { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "猫" },
      { id: "t1", type: "task", pos: [300, 0], size: [280, 260], extra: {}, model, size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: 0, layer_decomposition: false, transparent_background: false, last_submitted: null, ...(output_options ? { output_options } : {}) },
    ],
    edges: [{ from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} }],
  };
}

function env(withSources: Record<string, SourceState> = sources({ lzxsvn: [], openai: [SUNBURST, FLARE] })): EditEnv {
  let seq = 0;
  return { table: BUILTIN_TABLE, discovery: { source: "none" }, locked: new Set(), imageSize: () => undefined, newId: () => `new${++seq}`, sources: withSources };
}

function apply(board: Board, change: BoardChange, e: EditEnv = env()) {
  return editBoard(board, change, e);
}

describe("GPT Image 2.6 参数贯穿画板、摘要、重新生成", () => {
  it("setImageQuality / setImageComplexity 只对 GPT 生效，保存完整输出选项并保留来源模型", () => {
    const initial = boardWith(`openai/${SUNBURST}`);
    const q = apply(initial, { kind: "setImageQuality", taskId: "t1", quality: "max" });
    expect(q.step?.label).toBe("修改输出质量");
    expect((q.board.nodes.find((n) => n.id === "t1") as TaskNode).output_options).toEqual({ output_format: "png", response_format: "b64_json", watermark: false, quality: "max", complexity: "high" });
    const c = apply(q.board, { kind: "setImageComplexity", taskId: "t1", complexity: "low" });
    expect(c.step?.label).toBe("修改输出复杂度");
    const task = c.board.nodes.find((n) => n.id === "t1") as TaskNode;
    expect(task.model).toBe(`openai/${SUNBURST}`);
    expect(task.output_options).toEqual({ output_format: "png", response_format: "b64_json", watermark: false, quality: "max", complexity: "low" });
    expect(apply(c.board, { kind: "setImageQuality", taskId: "t1", quality: "max" }).step).toBeNull();
    expect(apply(c.board, { kind: "setImageQuality", taskId: "t1", quality: "ultra" as never }).step).toBeNull();
    // 非 GPT 形态（Seedream Flash）不写入这两个参数。
    const flashId = "doubao-seedream-5-0-flash-260915";
    expect(apply(boardWith(flashId), { kind: "setImageQuality", taskId: "t1", quality: "high" }).step).toBeNull();
  });

  it("EditEnv.sources 透传：newTask 与 continueEditing 在可用来源里选默认编辑模型并写入完整来源标识", () => {
    const e = env();
    const board: Board = { ...newBoard("来源"), last_model: `openai/${FLARE}` };
    const created = apply(board, { kind: "newTask", at: [100, 100], promptId: null }, e);
    expect(created.step?.label).toBe("新建生成任务");
    const task = created.board.nodes.find((n) => n.type === "task") as TaskNode;
    expect(task.model).toBe(`openai/${FLARE}`);
    expect(created.board.last_model).toBe(`openai/${FLARE}`);

    const refBoard: Board = {
      ...newBoard("继续"), last_model: `openai/${SUNBURST}`,
      nodes: [{ id: "r1", type: "reference", pos: [0, 0], size: [200, 100], extra: {}, path: "a.png", sha256: "s", display_name: "a.png" }],
    };
    const continued = apply(refBoard, { kind: "continueEditing", sources: ["r1"], trigger: "r1", sourceLayer: null, at: null }, e);
    const editTask = continued.board.nodes.find((n) => n.type === "task") as TaskNode | undefined;
    expect(editTask?.model).toBe(`openai/${SUNBURST}`);
    // 从 openai 结果继续编辑时，哪怕团队模型可用，openai 不可用也不改投团队。
    const resultBoard: Board = {
      ...newBoard("继续"), last_model: `lzxsvn/doubao-seedream-5-0-flash-260915`,
      nodes: [{ id: "res1", type: "result", pos: [0, 0], size: [200, 100], extra: {}, task_id: "old", file: "result.png", path: "2026-01-01/old/result.png", layer_count: 0, record: { model: `openai/${SUNBURST}`, prompt: "猫", negative_prompt: "", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, submitted_at: "2026-12-26T00:00:00Z" } }],
    };
    const unavailable = editBoard(resultBoard, { kind: "continueEditing", sources: ["res1"], trigger: "res1", sourceLayer: null, at: null }, env(sources({ lzxsvn: ["doubao-seedream-5-0-flash-260915"], openai: [] })));
    expect(unavailable.hint).toBe("上架清单中没有支持图片编辑的模型");
    expect(unavailable.board).toBe(resultBoard);
  });

  it("摘要全链展示 WebP / quality / complexity，与结果记录口径一致；默认 GPT 不堆默认标签", () => {
    const opts = { output_format: "webp" as const, response_format: "b64_json" as const, watermark: false, quality: "max" as const, complexity: "low" as const };
    const task = boardWith(`openai/${SUNBURST}`, opts).nodes[1] as TaskNode;
    const model = BUILTIN_TABLE.models.find((m) => m.model_id === SUNBURST);
    expect(taskParamsSummary(task, model)).toBe("WebP · 质量：最高 · 复杂度：低");
    expect(recordParamsSummary({ model: `openai/${SUNBURST}`, prompt: "猫", negative_prompt: "", size_spec: task.size_spec, submitted_at: "2026-12-26T00:00:00Z", output_options: opts })).toBe("WebP · 质量：最高 · 复杂度：低");
    const defaults: TaskNode = { ...task };
    delete defaults.output_options;
    expect(taskParamsSummary(defaults, model)).toBeNull();
    expect(taskParamsSummary({ ...defaults, output_options: { ...opts, output_format: "jpeg" } }, model)).toBe("JPEG · 质量：最高 · 复杂度：低");
    const recordBase = { model: `openai/${SUNBURST}`, prompt: "猫", negative_prompt: "", size_spec: task.size_spec, submitted_at: "2026-12-26T00:00:00Z" };
    expect(recordParamsSummary({ ...recordBase, output_options: { output_format: "png", response_format: "url", watermark: true } })).toBe("AI 水印");
    expect(recordParamsSummary({ ...recordBase, output_options: { output_format: "png", response_format: "url", watermark: false } })).toBe("无水印");
    expect(recordParamsSummary({ ...recordBase, output_options: { output_format: "jpeg", response_format: "b64_json", watermark: false, quality: "invalid" as never, complexity: "invalid" as never } })).toBe("JPEG");
    expect(recordParamsSummary({ ...recordBase, output_options: null as never })).toBeNull();
  });

  it("重新生成保留 WebP / quality / complexity 与完整 openai 来源标识", async () => {
    const files = new Map<string, Uint8Array>();
    const deps: RunDeps = {
      readFile: async (p) => { const b = files.get(p); if (!b) throw new Error("missing"); return b; },
      writeNewFile: async (p, b) => { files.set(p, b); },
      fetch: async () => { throw new Error("no network"); },
      now: () => new Date("2026-12-26T00:00:00Z"), schedule: () => () => undefined,
    };
    const board = boardWith(`openai/${SUNBURST}`, { output_format: "webp", response_format: "b64_json", watermark: false, quality: "xhigh", complexity: "medium" });
    const original = await prepareJob(deps, { board, table: BUILTIN_TABLE, tableSha256: "digest", userRoot: "/root", taskNodeId: "t1" });
    const written = await writeJob(deps, "/root", original.job);
    const regen = await prepareRegenerate(deps, { board, table: BUILTIN_TABLE, tableSha256: "digest", userRoot: "/root", taskNodeId: "t1", fromTaskId: written.taskId });
    expect(regen.job.plan.model).toBe(`openai/${SUNBURST}`);
    expect(regen.job.plan.outputOptions).toEqual({ output_format: "webp", response_format: "b64_json", watermark: false, quality: "xhigh", complexity: "medium" });
    expect(regen.job.record.model).toBe(`openai/${SUNBURST}`);
    expect(regen.job.record.output_options).toEqual(regen.job.plan.outputOptions);
  });

  it("旧任务 task.json 的裸模型 ID 重新生成时转 canonical lzxsvn/... 写入 plan 与 ResultRecord", async () => {
    const files = new Map<string, Uint8Array>();
    const deps: RunDeps = {
      readFile: async (p) => { const b = files.get(p); if (!b) throw new Error("missing"); return b; },
      writeNewFile: async (p, b) => { files.set(p, b); },
      fetch: async () => { throw new Error("no network"); }, now: () => new Date("2026-12-26T00:00:00Z"), schedule: () => () => undefined,
    };
    const original = await prepareJob(deps, { board: boardWith(SUNBURST), table: BUILTIN_TABLE, tableSha256: "digest", userRoot: "/root", taskNodeId: "t1" });
    const written = await writeJob(deps, "/root", original.job);
    const path = taskFilePath("/root", written.taskId, "task.json")!;
    // 模拟历史任务记录（裸 ID，没有来源前缀）。
    files.set(path, new TextEncoder().encode(new TextDecoder().decode(files.get(path)!).replace(`"model": "lzxsvn/${SUNBURST}"`, `"model": "${SUNBURST}"`)));
    expect(JSON.parse(new TextDecoder().decode(files.get(path)!)).model).toBe(SUNBURST);
    const regen = await prepareRegenerate(deps, { board: boardWith(SUNBURST), table: BUILTIN_TABLE, tableSha256: "digest", userRoot: "/root", taskNodeId: "t1", fromTaskId: written.taskId });
    expect(regen.job.plan.model).toBe(`lzxsvn/${SUNBURST}`);
    expect(regen.job.record.model).toBe(`lzxsvn/${SUNBURST}`);
  });

  it("task.json 的 GPT 输出选项只接受受控枚举；损坏记录在重新生成前被拒绝", async () => {
    const files = new Map<string, Uint8Array>();
    const deps: RunDeps = {
      readFile: async (p) => { const b = files.get(p); if (!b) throw new Error("missing"); return b; },
      writeNewFile: async (p, b) => { files.set(p, b); },
      fetch: async () => { throw new Error("no network"); }, now: () => new Date("2026-12-26T00:00:00Z"), schedule: () => () => undefined,
    };
    const board = boardWith(`openai/${SUNBURST}`, { output_format: "webp", response_format: "b64_json", watermark: false, quality: "xhigh", complexity: "medium" });
    const original = await prepareJob(deps, { board, table: BUILTIN_TABLE, tableSha256: "digest", userRoot: "/root", taskNodeId: "t1" });
    const written = await writeJob(deps, "/root", original.job);
    const path = taskFilePath("/root", written.taskId, "task.json")!;
    const raw = JSON.parse(new TextDecoder().decode(files.get(path)!));
    expect((await readTaskRecord(deps, "/root", written.taskId)).output_options).toEqual({ output_format: "webp", response_format: "b64_json", watermark: false, quality: "xhigh", complexity: "medium" });
    for (const corrupt of [{ ...raw, output_options: { ...raw.output_options, quality: "ultra" } }, { ...raw, output_options: { ...raw.output_options, complexity: "extreme" } }, { ...raw, output_options: { ...raw.output_options, output_format: "gif" } }]) {
      files.set(path, new TextEncoder().encode(JSON.stringify(corrupt)));
      await expect(readTaskRecord(deps, "/root", written.taskId)).rejects.toThrow("上次任务的任务记录已损坏");
    }
  });

  it("GPT Image 2.6 支持画板负向端口连线与提交内联拼接，请求体不发送原生 negative_prompt", async () => {
    for (const modelId of [`openai/${SUNBURST}`, `openai/${FLARE}`]) {
      const base = boardWith(modelId);
      const withNegNode: Board = {
        ...base,
        nodes: [...base.nodes, { id: "neg1", type: "prompt", pos: [0, 140], size: [200, 100], extra: {}, text: "水印、模糊" }],
      };
      expect(taskPorts(withNegNode, BUILTIN_TABLE, "t1").negative).toBe(true);
      expect(canConnect(withNegNode, BUILTIN_TABLE, { source: "neg1", sourceHandle: "out", target: "t1", targetHandle: "negative" })).toEqual({ ok: true });

      const connected = apply(withNegNode, { kind: "connect", connection: { source: "neg1", sourceHandle: "out", target: "t1", targetHandle: "negative" } });
      expect(connected.hint).toBeUndefined();
      const facts = { missingNodes: new Set<string>(), alphaByNode: new Map<string, boolean>(), discovery: { source: "none" as const }, sources: sources({ openai: [SUNBURST, FLARE] }), concurrency: 2 };
      const view = taskView(connected.board, BUILTIN_TABLE, "t1", facts)!;
      expect(view.reasons).toEqual([]);
      const plan = sendPlanOf(connected.board, BUILTIN_TABLE, "t1");
      expect(plan?.negativeInlined).toBe(true);
      expect(plan?.nativeNegativePrompt).toBeNull();
      expect(plan?.text).toContain("避免出现：水印、模糊");
      expect(submissionBlockers(connected.board, BUILTIN_TABLE, "t1")).toEqual([]);

      const files = new Map<string, Uint8Array>();
      const deps: RunDeps = {
        readFile: async (p) => { const b = files.get(p); if (!b) throw new Error("missing"); return b; },
        writeNewFile: async (p, b) => { files.set(p, b); },
        fetch: async () => { throw new Error("no network"); },
        now: () => new Date("2026-12-26T00:00:00Z"), schedule: () => () => undefined,
      };
      const prepared = await prepareJob(deps, { board: connected.board, table: BUILTIN_TABLE, tableSha256: "digest", userRoot: "/root", taskNodeId: "t1" });
      const written = await writeJob(deps, "/root", prepared.job);
      const req = buildGenerationRequest(written.input);
      expect(req.path).toBe("/v1/images/generations");
      expect(req.body.prompt).toContain("避免出现：水印、模糊");
      expect(req.body).not.toHaveProperty("negative_prompt");
      expect(written.input.nativeNegativePrompt).toBeNull();

      // 图片编辑工作流同样支持负向连线与内联拼接
      const editBoardState: Board = {
        ...connected.board,
        nodes: [...connected.board.nodes, { id: "r1", type: "reference", pos: [0, 280], size: [200, 100], extra: {}, path: "ref.png", sha256: "s", display_name: "ref.png" }],
        edges: [...connected.board.edges, { from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null, region: null, system: false, extra: {} }],
      };
      expect(taskPorts(editBoardState, BUILTIN_TABLE, "t1").negative).toBe(true);
      expect(taskView(editBoardState, BUILTIN_TABLE, "t1", facts)!.reasons).toEqual([]);
      files.set("/root/ref.png", PNG_1X1);
      const editPrep = await prepareJob(deps, { board: editBoardState, table: BUILTIN_TABLE, tableSha256: "digest", userRoot: "/root", taskNodeId: "t1" });
      const editWritten = await writeJob(deps, "/root", editPrep.job);
      const editReq = buildGenerationRequest(editWritten.input);
      expect(editReq.path).toBe("/v1/images/edits");
      expect(editReq.body.prompt).toContain("避免出现：水印、模糊");
      expect(editReq.body).not.toHaveProperty("negative_prompt");
    }
  });

  it("图片模型双向切换清理目标不支持参数，同时保留目标仍适用的输出设置", () => {
    const flashId = "lzxsvn/doubao-seedream-5-0-flash-260915";
    const gptId = `openai/${SUNBURST}`;
    const bothSources = sources({ lzxsvn: ["doubao-seedream-5-0-flash-260915"], openai: [SUNBURST] });
    const e = env(bothSources);
    const facts = { missingNodes: new Set<string>(), alphaByNode: new Map<string, boolean>(), discovery: { source: "none" as const }, sources: bothSources, concurrency: 2 };

    // 方向 1：GPT（含 quality/complexity + JPEG）切到 Seedream Flash -> 清除 quality/complexity，保留适用的 JPEG，不留 b64_json
    const gptJpeg = boardWith(gptId, { output_format: "jpeg", response_format: "b64_json", watermark: false, quality: "max", complexity: "low" });
    const toFlashJpeg = apply(gptJpeg, { kind: "setModel", taskId: "t1", model: flashId }, e);
    const flashTaskJpeg = toFlashJpeg.board.nodes.find((n) => n.id === "t1") as TaskNode;
    expect(flashTaskJpeg.output_options).toEqual({ output_format: "jpeg", response_format: "url", watermark: false });
    expect(flashTaskJpeg.output_options).not.toHaveProperty("quality");
    expect(flashTaskJpeg.output_options).not.toHaveProperty("complexity");

    // GPT（WebP + quality/complexity）切到 Flash -> WebP 回落为默认 PNG，整体等价默认而省略 output_options
    const gptWebp = boardWith(gptId, { output_format: "webp", response_format: "b64_json", watermark: false, quality: "xhigh", complexity: "medium" });
    const toFlashWebp = apply(gptWebp, { kind: "setModel", taskId: "t1", model: flashId }, e);
    const flashTaskWebp = toFlashWebp.board.nodes.find((n) => n.id === "t1") as TaskNode;
    expect(flashTaskWebp.output_options).toBeUndefined();

    // 方向 2：启用拆层与相关字段 + JPEG 的 Flash 切到 GPT -> 清理拆层开关与拆层字段，保留适用的 JPEG，且画板不再露出拆层或阻断运行
    const flashLayerBase = boardWith(flashId, { output_format: "jpeg", response_format: "url", watermark: true });
    const flashLayerBoard: Board = {
      ...flashLayerBase,
      nodes: flashLayerBase.nodes.map((n) =>
        n.id === "t1" && n.type === "task"
          ? { ...n, layer_decomposition: true, layer_size: "1K", layer_max_images: 4, layer_text_recognition: true, optimize_prompt_mode: "standard" }
          : n,
      ),
    };
    const toGpt = apply(flashLayerBoard, { kind: "setModel", taskId: "t1", model: gptId }, e);
    const gptTask = toGpt.board.nodes.find((n) => n.id === "t1") as TaskNode;
    expect(gptTask.layer_decomposition).toBe(false);
    expect(gptTask.layer_size).toBeUndefined();
    expect(gptTask.layer_max_images).toBeUndefined();
    expect(gptTask.layer_text_recognition).toBeUndefined();
    expect(gptTask.optimize_prompt_mode).toBeUndefined();
    expect(gptTask.output_options).toEqual({ output_format: "jpeg", response_format: "b64_json", watermark: false, quality: "auto", complexity: "high" });
    expect(taskPorts(toGpt.board, BUILTIN_TABLE, "t1").layerDecomposition).toBe(false);
    expect(taskView(toGpt.board, BUILTIN_TABLE, "t1", facts)!.reasons).toEqual([]);
  });
});
