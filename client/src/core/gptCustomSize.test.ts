import { describe, expect, it } from "vitest";
import { newBoard, parseBoard, serializeBoard, type Board, type TaskNode } from "./board";
import { BUILTIN_TABLE, findModel, type SizeRule } from "./capabilities";
import { editBoard, type BoardChange, type EditEnv } from "./edit";
import { buildGenerationRequest, type GenerationInput } from "./gateway";
import { prepareJob, type RunDeps } from "./run";
import { isDirty, snapshotOf } from "./submission";
import { taskSizeText } from "./hoverInfo";
import { resolveSize, unsupportedSizeText, customSizeProblem, type SizeSpec } from "./size";
import { requestPreviewOf, submissionBlockers, taskView } from "./taskView";

const GPT = "gpt-image-2.6-sunburst";
const FLARE = "gpt-image-2.6-flare";
const FLASH = "doubao-seedream-5-0-flash-260915";
const QWEN = "qwen-image-3.0";

function gptRule(modelId = GPT, workflow: "text_to_image" | "image_edit" = "text_to_image"): SizeRule {
  return findModel(BUILTIN_TABLE, modelId)!.workflows[workflow].size_rule;
}

function boardWith(modelId: string, sizeSpec: SizeSpec = { tier: "1K", ratio: "1:1", width: null, height: null }): Board {
  return {
    ...newBoard("GPT 自定义像素"),
    nodes: [
      { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "猫" },
      {
        id: "t1",
        type: "task",
        pos: [300, 0],
        size: [280, 260],
        extra: {},
        model: modelId,
        size_spec: sizeSpec,
        image_ports: 0,
        layer_decomposition: false,
        transparent_background: false,
        last_submitted: null,
      },
    ],
    edges: [{ from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} }],
  };
}

function editEnv(): EditEnv {
  let seq = 0;
  return { table: BUILTIN_TABLE, discovery: { source: "none" }, locked: new Set(), imageSize: () => undefined, newId: () => `new${++seq}` };
}

function apply(board: Board, change: BoardChange) {
  return editBoard(board, change, editEnv());
}

function taskOf(board: Board): TaskNode {
  return board.nodes.find((n): n is TaskNode => n.type === "task" && n.id === "t1")!;
}

const FACTS = {
  missingNodes: new Set<string>(),
  alphaByNode: new Map<string, boolean>(),
  discovery: { source: "live" as const, ids: [GPT, FLARE], fetchedAt: "2026-12-26T00:00:00Z" },
  concurrency: 2,
};

function deps(): RunDeps {
  return {
    readFile: async () => {
      throw new Error("missing");
    },
    writeNewFile: async () => undefined,
    fetch: async () => {
      throw new Error("no network");
    },
    now: () => new Date("2026-12-26T00:00:00Z"),
    schedule: () => () => undefined,
  };
}

function gptInput(size: { width: number; height: number }): GenerationInput {
  return { model: findModel(BUILTIN_TABLE, GPT)!, text: "猫", nativeNegativePrompt: null, size, references: [] };
}

describe("GPT Image 2.6 自定义像素尺寸", () => {
  it("两个 GPT 模型的两个工作流都声明 step=16 与完整自定义范围，预设档位仍保留", () => {
    for (const id of [GPT, FLARE]) {
      for (const workflow of ["text_to_image", "image_edit"] as const) {
        const rule = gptRule(id, workflow);
        expect(rule.tiers["1K"]).toMatchObject({ "1:1": [1024, 1024], "3:2": [1536, 1024], "2:3": [1024, 1536] });
        expect(rule.custom).toMatchObject({
          min_total_pixels: 655360,
          max_total_pixels: 8294400,
          min_aspect_ratio: 1 / 3,
          max_aspect_ratio: 3,
          max_edge: 3840,
          step: 16,
        });
      }
    }
  });

  it("有效自定义宽高经 setCustomSize 保存、进入脏判据与摘要显示，并能构造请求；切回档位清理 width/height", async () => {
    const rule = gptRule();
    const initial = boardWith(GPT);
    const custom = apply(initial, { kind: "setCustomSize", taskId: "t1", width: 1536, height: 1024 });
    expect(custom.step?.label).toBe("修改自定义尺寸");
    const task = taskOf(custom.board);
    expect(task.size_spec).toEqual({ tier: null, ratio: null, width: 1536, height: 1024 });
    expect(task.size_spec).not.toHaveProperty("auto_ratio");
    expect(resolveSize(rule, task.size_spec)).toEqual({ width: 1536, height: 1024 });
    expect(taskSizeText(task.size_spec, null)).toBe("1536×1024");

    const snapshot = snapshotOf(custom.board, BUILTIN_TABLE, "t1")!;
    expect(snapshot.size_spec).toEqual({ tier: null, ratio: null, width: 1536, height: 1024 });
    const savedBoard: Board = {
      ...custom.board,
      nodes: custom.board.nodes.map((n) => (n.id === "t1" && n.type === "task" ? { ...n, last_submitted: { task_id: "previous", ...snapshot } } : n)),
    };
    expect(isDirty(savedBoard, BUILTIN_TABLE, "t1")).toBe(false);
    const changed = apply(savedBoard, { kind: "setCustomSize", taskId: "t1", width: 2048, height: 2048 });
    expect(changed.step?.label).toBe("修改自定义尺寸");
    expect(taskOf(changed.board).size_spec).toEqual({ tier: null, ratio: null, width: 2048, height: 2048 });
    expect(isDirty(changed.board, BUILTIN_TABLE, "t1")).toBe(true);

    const prepared = await prepareJob(deps(), { board: custom.board, table: BUILTIN_TABLE, tableSha256: "digest", userRoot: "/root", taskNodeId: "t1" });
    expect(prepared.job.plan.size).toEqual({ width: 1536, height: 1024 });
    expect(prepared.job.input.size).toEqual({ width: 1536, height: 1024 });
    const req = buildGenerationRequest(prepared.job.input);
    expect(req.path).toBe("/v1/images/generations");
    expect(req.body.size).toBe("1536x1024");
    expect(requestPreviewOf(custom.board, BUILTIN_TABLE, "t1")?.body?.size).toBe("1536x1024");
    expect(taskView(custom.board, BUILTIN_TABLE, "t1", FACTS)).toMatchObject({ size: { width: 1536, height: 1024 }, reasons: [] });

    const back = apply(custom.board, { kind: "setTier", taskId: "t1", tier: "1K" });
    expect(back.step?.label).toBe("修改尺寸");
    const backTask = taskOf(back.board);
    expect(backTask.size_spec.width).toBeNull();
    expect(backTask.size_spec.height).toBeNull();
    expect(backTask.size_spec.tier).toBe("1K");
    expect(backTask.size_spec.ratio).toBe("1:1");
    expect(resolveSize(rule, backTask.size_spec)).toEqual({ width: 1024, height: 1024 });
  });

  it("setCustomSize 只对 GPT 形态生效；旧画板像素宽高仍可读，Qwen 等未声明步长的历史像素不被收紧", () => {
    const flashBoard = boardWith(FLASH);
    const refused = apply(flashBoard, { kind: "setCustomSize", taskId: "t1", width: 1536, height: 1024 });
    expect(refused.board).toBe(flashBoard);
    expect(refused.step).toBeNull();

    const historical = boardWith(GPT, { tier: null, ratio: null, width: 3840, height: 1280 });
    const parsed = parseBoard(serializeBoard(historical));
    expect(parsed.kind).toBe("ok");
    if (parsed.kind !== "ok") return;
    const historicalTask = taskOf(parsed.board);
    expect(historicalTask.size_spec).toEqual({ tier: null, ratio: null, width: 3840, height: 1280 });
    expect(resolveSize(gptRule(), historicalTask.size_spec)).toEqual({ width: 3840, height: 1280 });
    expect(customSizeProblem(gptRule().custom, 3840, 1280)).toBeNull();

    // Qwen 没有 step 声明：历史任意像素宽高仍按自己的范围判，不受 GPT 的 16 倍数约束影响。
    const qwenRule = findModel(BUILTIN_TABLE, QWEN)!.workflows.text_to_image.size_rule;
    expect(qwenRule.custom?.step ?? null).toBeNull();
    expect(resolveSize(qwenRule, { tier: null, ratio: null, width: 1000, height: 1000 })).toEqual({ width: 1000, height: 1000 });
  });

  it.each([
    ["宽度非 16 的倍数", 1000, 1024, "16 的倍数"],
    ["高度非 16 的倍数", 1024, 1025, "16 的倍数"],
    ["非整数", 1024.5, 1024, "正整数"],
    ["零宽", 0, 1024, "正整数"],
    ["负高", 1024, -16, "正整数"],
    ["空宽", null, 1024, "正整数"],
    ["单边超过 3840", 3856, 1024, "3840"],
    ["16 倍数但超过总像素", 3840, 2304, "总像素"],
    ["16 倍数但宽高比超过 3:1", 3840, 1024, "宽高比"],
    ["16 倍数但宽高比低于 1:3", 1024, 3840, "宽高比"],
    ["低于总像素下限", 512, 512, "总像素"],
  ] as const)("%s：resolveSize 判无效并给出具体原因", (_name, width, height, expectedText) => {
    const rule = gptRule();
    const spec: SizeSpec = { tier: null, ratio: null, width, height };
    expect(resolveSize(rule, spec)).toBeNull();
    expect(customSizeProblem(rule.custom, width, height)).not.toBeNull();
    const text = unsupportedSizeText(rule, spec);
    expect(text).toContain("自定义尺寸");
    expect(text).toContain(expectedText);
  });

  it("合法边界：1:3–3:1、总像素上下限恰好在边界上的 16 倍数宽高可解析", () => {
    const rule = gptRule();
    for (const [width, height] of [[1536, 1024], [1024, 1536], [3840, 1280], [1280, 3840], [3840, 2160], [1280, 512]]) {
      const spec: SizeSpec = { tier: null, ratio: null, width, height };
      expect(resolveSize(rule, spec), `${width}x${height}`).toEqual({ width, height });
      expect(customSizeProblem(rule.custom, width, height), `${width}x${height}`).toBeNull();
      expect(buildGenerationRequest(gptInput({ width, height })).body.size).toBe(`${width}x${height}`);
    }
  });

  it("P6：16 倍数但超总像素或超宽高比范围的宽高在构造请求时抛 GatewayError；无效自定义被任务视图标红并阻止提交", async () => {
    for (const size of [{ width: 3840, height: 2304 }, { width: 3840, height: 1024 }, { width: 1024, height: 3840 }]) {
      expect(() => buildGenerationRequest(gptInput(size)), `${size.width}x${size.height}`).toThrow("GPT Image 生成尺寸超出模型允许范围");
    }

    const invalidRule = gptRule();
    const invalidBoard = boardWith(GPT, { tier: null, ratio: null, width: 3840, height: 1024 });
    const view = taskView(invalidBoard, BUILTIN_TABLE, "t1", FACTS)!;
    expect(view.size).toBeNull();
    const reason = view.reasons.find((r) => r.kind === "sizeUnsupported");
    expect(reason).toMatchObject({ kind: "sizeUnsupported", category: "error", text: unsupportedSizeText(invalidRule, { tier: null, ratio: null, width: 3840, height: 1024 }) });
    expect(reason?.text).toContain("宽高比");
    expect(submissionBlockers(invalidBoard, BUILTIN_TABLE, "t1").some((r) => r.kind === "sizeUnsupported" && r.category === "error")).toBe(true);
    expect(requestPreviewOf(invalidBoard, BUILTIN_TABLE, "t1")).toMatchObject({ body: null });
    const prepared = prepareJob(deps(), { board: invalidBoard, table: BUILTIN_TABLE, tableSha256: "digest", userRoot: "/root", taskNodeId: "t1" });
    await expect(prepared).rejects.toThrow("生成尺寸不在模型尺寸表内");
  });
});
