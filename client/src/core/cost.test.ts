import { describe, expect, it } from "vitest";
import { newBoard, type Board, type TaskNode } from "./board";
import {
  BUILTIN_TABLE,
  CAPABILITY_FORMAT_VERSION,
  effectiveTable,
  findModel,
  parseCapabilityTable,
  type ModelCapability,
} from "./capabilities";
import {
  estimateBoardTaskCost,
  estimateTaskCost,
  formatCny,
  formatCnyRange,
  HIGH_COST_CNY,
  modelPricingLines,
  summarizeCheckedCosts,
  videoSpeedCostCompare,
} from "./cost";
import { editBoard } from "./edit";
import { defaultSizeSpec } from "./size";

const ALL_IDS = BUILTIN_TABLE.models.map((m) => m.model_id);
const DISCOVERY = { source: "live" as const, ids: ALL_IDS, fetchedAt: "2026-12-12T00:00:00Z" };

function makeTask(modelId: string, overrides: Partial<TaskNode> = {}): { task: TaskNode; model: ModelCapability } {
  const model = findModel(BUILTIN_TABLE, modelId)!;
  const sizeSpec = defaultSizeSpec(model.workflows.text_to_image.size_rule);
  const task: TaskNode = {
    id: "t1",
    type: "task",
    pos: [0, 0],
    size: [260, 220],
    extra: {},
    model: modelId,
    size_spec: sizeSpec,
    image_ports: 0,
    layer_decomposition: false,
    transparent_background: false,
    last_submitted: null,
    ...overrides,
  };
  return { task, model };
}

describe("内置模型链接校准、计费规则 schema 与运行前成本预估契约", () => {
  it("全部 12 个内置模型具备官方 help_url；其余 10 个有结构化 CNY pricing，GPT Image 2.6 只展示官方美元 token 提示", () => {
    expect(BUILTIN_TABLE.models).toHaveLength(12);
    for (const model of BUILTIN_TABLE.models) {
      expect(model.help_url, model.model_id).toMatch(/^https:\/\//);
      expect(model.help_url, model.model_id).not.toContain("/docs/82379/");
      expect(model.help_url, model.model_id).not.toContain("ark.volcengine.com/region:");
      expect(model.help_url, model.model_id).not.toContain("/image-generation-api");
      expect(model.help_url, model.model_id).not.toMatch(/\/video-generation$/);
      expect(model.help_url, model.model_id).not.toContain("help.aliyun.com");
      if (model.model_id === "qwen-image-3.5") {
        expect(model.help_url).toBe("https://platform.qianwenai.com/docs/models/qwen-image-3-5");
      } else if (model.model_id.startsWith("doubao-seedream-")) {
        expect(model.help_url).toMatch(/^https:\/\/docs\.volcengine\.com\/docs\/ark\/seedream-/);
      } else if (model.model_id.startsWith("happywan")) {
        expect(model.help_url).toBe("https://docs.bailian.console.aliyun.com/zh/model-studio/happywan-guide");
      } else if (model.model_id.startsWith("moss-image-")) {
        expect(model.help_url).toMatch(/^https:\/\/platform\.moss\.cn\/docs\/models\/moss-image-(base|sft)-1\.0$/);
      } else if (model.model_id.startsWith("gpt-image-2.6-")) {
        expect(model.help_url).toBe("https://platform.openai.com/docs/guides/image-generation");
        expect(model.pricing, model.model_id).toBeUndefined();
        expect(modelPricingLines(model).join("\\n")).toContain("$30 / 百万 token");
        expect(modelPricingLines(model).join("\\n")).toContain("缓存输入 $1.25");
        const { task } = makeTask(model.model_id);
        expect(estimateTaskCost({ task, model, workflow: "text_to_image", size: { width: 1024, height: 1024 }, sentImageCount: 0, concurrency: 3 })).toBeNull();
        continue;
      } else {
        expect(model.help_url).toMatch(/^https:\/\/docs\.bailian\.console\.aliyun\.com\/zh\/model-studio\/qwen-image-/);
      }
      expect(model.pricing, model.model_id).toBeTruthy();
      expect(modelPricingLines(model).length, model.model_id).toBeGreaterThan(0);
    }
  });

  it("Qwen-Image-3.5 计费展示与 2,250,000 像素边界：输入 ¥0.05，1K ¥0.08，2K ¥0.16（#375）", () => {
    const model = findModel(BUILTIN_TABLE, "qwen-image-3.5")!;
    expect(model.tier).toBe("economy");
    const lines = modelPricingLines(model).join("\n");
    expect(lines).toContain("1K ¥0.08/张");
    expect(lines).toContain("2K ¥0.16/张");
    expect(lines).toContain("参考图输入：+¥0.05/张（含叠加图）");
    const { task } = makeTask("qwen-image-3.5");
    const estimate = (width: number, height: number, inputs: number, workflow: "text_to_image" | "image_edit") =>
      estimateTaskCost({ task, model, workflow, size: { width, height }, sentImageCount: inputs, concurrency: 1 });
    // 2,250,000 像素（含）在 1K 档；高 1 像素进入 2K 档
    expect(estimate(1500, 1500, 0, "text_to_image")?.singleMinCny).toBe(0.08);
    expect(estimate(1500, 1501, 0, "text_to_image")?.singleMinCny).toBe(0.16);
    // 网关实测的两个点
    expect(estimate(1024, 1024, 0, "text_to_image")?.singleMinCny).toBe(0.08);
    expect(estimate(1536, 1536, 0, "text_to_image")?.singleMinCny).toBe(0.16);
    // 10 张参考图：0.08 + 10×0.05 = 0.58
    const withInputs = estimate(1024, 1024, 10, "image_edit")!;
    expect(withInputs.singleMinCny).toBe(0.58);
    expect(withInputs.formula).toBe("1K ¥0.08/张 + 输入 10×¥0.05 = ¥0.58");
  });

  it("能力表覆盖文件向后兼容：未写 pricing 继承同类型内置计费，显式 null 关闭计费，非法 pricing 整份拒绝", () => {
    const rawFlash = JSON.parse(JSON.stringify(findModel(BUILTIN_TABLE, "doubao-seedream-5-0-flash-260915")));
    delete rawFlash.pricing;
    rawFlash.display_name = "自定义 Flash";
    const inherited = effectiveTable(JSON.stringify({ format_version: CAPABILITY_FORMAT_VERSION, models: [rawFlash] }));
    expect(inherited.error).toBeNull();
    const mergedFlash = findModel(inherited.table, rawFlash.model_id)!;
    expect(mergedFlash.display_name).toBe("自定义 Flash");
    expect(mergedFlash.pricing).toEqual({
      kind: "image",
      input_per_image: 0,
      output_tiers: [{ max_pixels: null, per_image: 0.12 }],
      layer_split_max_images: 17,
    });

    const rawVideo = JSON.parse(JSON.stringify(findModel(BUILTIN_TABLE, "happywan")));
    delete rawVideo.pricing;
    const inheritedVideo = effectiveTable(JSON.stringify({ format_version: CAPABILITY_FORMAT_VERSION, models: [rawVideo] }));
    expect(findModel(inheritedVideo.table, "happywan")?.pricing).toEqual({
      kind: "video",
      per_second: { "480P": 0.3, "720P": 0.6, "1080P": 1.2 },
    });

    const disabledRaw = { ...rawFlash, pricing: null };
    const disabled = effectiveTable(JSON.stringify({ format_version: CAPABILITY_FORMAT_VERSION, models: [disabledRaw] }));
    const disabledModel = findModel(disabled.table, rawFlash.model_id)!;
    expect(disabledModel.pricing).toBeNull();
    expect(modelPricingLines(disabledModel)).toEqual([]);
    const { task } = makeTask(rawFlash.model_id);
    expect(
      estimateTaskCost({ task, model: disabledModel, workflow: "text_to_image", size: { width: 1024, height: 1024 }, sentImageCount: 0, concurrency: 3 }),
    ).toBeNull();

    // 覆盖模型若改成不同媒体类型，不盲目继承原类型计费
    const switchedToVideo = {
      ...JSON.parse(JSON.stringify(rawVideo)),
      model_id: rawFlash.model_id,
    };
    const crossType = effectiveTable(JSON.stringify({ format_version: CAPABILITY_FORMAT_VERSION, models: [switchedToVideo] }));
    expect(findModel(crossType.table, rawFlash.model_id)?.pricing).toBeUndefined();

    // schema 拒绝各类损坏的 pricing 声明
    const badCases: unknown[] = [
      "bad-string",
      { kind: "video", per_second: { "720P": 0.6 } },
      { kind: "image", input_per_image: -1, output_tiers: [{ max_pixels: null, per_image: 0.1 }] },
      { kind: "image", input_per_image: 0, output_tiers: [] },
      { kind: "image", input_per_image: 0, output_tiers: ["not-obj"] },
      { kind: "image", input_per_image: 0, output_tiers: [{ max_pixels: 1000, per_image: 0.1 }] },
      { kind: "image", input_per_image: 0, output_tiers: [{ max_pixels: 2000, per_image: 0.1 }, { max_pixels: 1000, per_image: 0.2 }, { max_pixels: null, per_image: 0.3 }] },
      { kind: "image", input_per_image: 0, output_tiers: [{ max_pixels: null, per_image: -0.1, label: " " }], layer_split_max_images: 1 },
    ];
    for (const badPricing of badCases) {
      const parsed = parseCapabilityTable({ format_version: 1, models: [{ ...rawFlash, pricing: badPricing }] });
      expect(parsed.ok).toBe(false);
    }

    const badVideoCases: unknown[] = [
      { kind: "image", input_per_image: 0, output_tiers: [{ max_pixels: null, per_image: 0.1 }] },
      { kind: "video", per_second: "not-obj" },
      { kind: "video", per_second: { "480P": 0.3, "720P": -1, "1080P": 1.2, "4K": 2.0 } },
      { kind: "video", per_second: { "720P": 0.6 } },
    ];
    for (const badVideoPricing of badVideoCases) {
      const parsed = parseCapabilityTable({ format_version: 1, models: [{ ...rawVideo, pricing: badVideoPricing }] });
      expect(parsed.ok).toBe(false);
    }
  });

  it("图片模型成本公式：单档固定价、像素分段档、参考图与区域叠加图附加费、图层拆分闭区间", () => {
    expect(formatCny(0.38 * 3)).toBe("¥1.14");
    expect(formatCnyRange(1.2, 1.2, false)).toBe("¥1.20");
    expect(formatCnyRange(0.31, 6.95)).toBe("¥0.31–¥6.95");

    // 1. Seedream 5.0 Flash：输入图免费，单张固定 ¥0.12；图层拆分 2–17 张 -> ¥0.24–¥2.04
    const flash = makeTask("doubao-seedream-5-0-flash-260915");
    const flashStd = estimateTaskCost({
      task: flash.task,
      model: flash.model,
      workflow: "image_edit",
      size: { width: 2048, height: 2048 },
      sentImageCount: 3,
      concurrency: 4,
    })!;
    expect(flashStd.minCny).toBe(0.12);
    expect(flashStd.nodeMeta).toBeNull();
    const flashSplit = estimateTaskCost({
      task: { ...flash.task, layer_decomposition: true },
      model: flash.model,
      workflow: "image_edit",
      size: null,
      sentImageCount: 1,
      concurrency: 4,
    })!;
    expect([flashSplit.minCny, flashSplit.maxCny]).toEqual([0.24, 2.04]);
    expect(flashSplit.nodeMeta).toBe("实拆 2–17 张");

    // 2. Qwen 3.0 与 3.0 Pro：1K 自定义宽高比落在 ≤1.6M px 档（¥0.25），2K 落在 ¥0.50 档，输入 +¥0.02/张
    const qwenStd = makeTask("qwen-image-3.0");
    expect(
      estimateTaskCost({ task: qwenStd.task, model: qwenStd.model, workflow: "image_edit", size: { width: 2048, height: 2048 }, sentImageCount: 2, concurrency: 3 })?.minCny,
    ).toBe(0.22);

    const qwenPro = makeTask("qwen-image-3.0-pro", { size_spec: { tier: "1K", ratio: "21:9", width: null, height: null }, count: 2 });
    const qwenPro1K = estimateTaskCost({
      task: qwenPro.task,
      model: qwenPro.model,
      workflow: "text_to_image",
      size: null,
      sentImageCount: 0,
      concurrency: 4,
    })!;
    expect(qwenPro1K.singleMinCny).toBe(0.25);
    expect(qwenPro1K.minCny).toBe(0.5);
    expect(qwenPro1K.nodeMeta).toBe("单份 ¥0.25 × 2");

    const qwenPro2K = estimateTaskCost({
      task: { ...qwenPro.task, size_spec: { tier: "2K", ratio: "16:9", width: null, height: null } },
      model: qwenPro.model,
      workflow: "image_edit",
      size: null,
      sentImageCount: 2,
      concurrency: 4,
    })!;
    expect(qwenPro2K.singleMinCny).toBe(0.54);
    expect(qwenPro2K.minCny).toBe(1.08);
    expect(qwenPro2K.formula).toBe("(2K ¥0.50/张 + 输入 2×¥0.02) × 2份 = ¥1.08");

    // 3. Seedream 5.5 画板级联动：连接 1 张参考图并框选区域后，自动生成的叠加图计入输入张数（1 原图 + 1 叠加图 = +¥0.10）
    let seq = 0;
    const env = { table: BUILTIN_TABLE, discovery: DISCOVERY, locked: new Set<string>(), imageSize: () => undefined, newId: () => `n${++seq}` };
    let board: Board = newBoard("成本测试");
    board = editBoard(board, { kind: "newPrompt", at: [0, 0] }, env).board;
    const pId = board.nodes[0].id;
    board = editBoard(board, { kind: "newTask", at: [240, 0], promptId: pId }, env).board;
    const tId = board.nodes[1].id;
    board = editBoard(board, { kind: "setModel", taskId: tId, model: "doubao-seedream-5-5-261028" }, env).board;
    board = editBoard(board, { kind: "setTier", taskId: tId, tier: "1.5K" }, env).board;
    expect(estimateBoardTaskCost(board, BUILTIN_TABLE, tId, 4)?.minCny).toBe(0.13);

    board = editBoard(
      board,
      { kind: "addReferences", images: [{ path: "refs/a.png", sha256: "s1", display_name: "a.png", width: 1024, height: 1024 }], at: [0, 120], attach: null },
      env,
    ).board;
    const refId = board.nodes[board.nodes.length - 1].id;
    board = editBoard(board, { kind: "connect", connection: { source: refId, sourceHandle: "out", target: tId, targetHandle: "image:0" } }, env).board;
    expect(estimateBoardTaskCost(board, BUILTIN_TABLE, tId, 4)?.minCny).toBe(0.18);

    const imgEdge = board.edges.find((e) => e.from[0] === refId && e.to[0] === tId)!;
    board = editBoard(
      board,
      { kind: "setRegion", edge: { from: imgEdge.from, to: imgEdge.to }, region: { rects: [[0.1, 0.1, 0.5, 0.5]], render: "highlight_overlay" } },
      env,
    ).board;
    expect(estimateBoardTaskCost(board, BUILTIN_TABLE, tId, 4)?.minCny).toBe(0.23);

    // 4. Seedream 5.5 图层拆分：默认 auto 30 张 -> ¥0.31–¥6.95；锁定 1K -> 上界按 ¥0.13 封顶；调整张数与份数实时缩放
    const s55 = makeTask("doubao-seedream-5-5-261028", { layer_decomposition: true });
    const splitAuto = estimateTaskCost({ task: s55.task, model: s55.model, workflow: "image_edit", size: null, sentImageCount: 1, concurrency: 4 })!;
    expect([splitAuto.minCny, splitAuto.maxCny]).toEqual([0.31, 6.95]);
    const split1K = estimateTaskCost({
      task: { ...s55.task, layer_size: "1K", layer_max_images: 10, count: 2 },
      model: s55.model,
      workflow: "image_edit",
      size: null,
      sentImageCount: 1,
      concurrency: 4,
    })!;
    expect([split1K.minCny, split1K.maxCny]).toEqual([0.62, 2.7]);
    expect(split1K.nodeMeta).toBe("实拆 2–10 张 × 2");

    // 非法尺寸返回 null，不编造金额
    const invalidSize = makeTask("qwen-image-3.0", { size_spec: { tier: "9K", ratio: "99:1", width: null, height: null } });
    expect(estimateTaskCost({ task: invalidSize.task, model: invalidSize.model, workflow: "text_to_image", size: null, sentImageCount: 0, concurrency: 4 })).toBeNull();
  });

  it("MOSS 参考计费像素阈值：1048576（含）低档、1048577 起高档，单价与网关 tiered_expr 一致（#300）", () => {
    // 期望值来自 2026-12-23 网关 /api/pricing 的 tiered_expr（单价按 8 位小数，见 #300），撤条目或改错阈值/单价即红。
    for (const id of ["moss-image-base-1.0", "moss-image-sft-1.0"]) {
      const { task, model } = makeTask(id);
      expect(model.pricing).toEqual({
        kind: "image",
        input_per_image: 0,
        output_tiers: [
          { max_pixels: 1048576, per_image: 0.02739726, label: "≤1M 像素" },
          { max_pixels: null, per_image: 0.04109589, label: ">1M 像素" },
        ],
      });

      // 显式传 size 绕开 16 倍数尺寸预设，直测 cost.ts 的像素分段闭区间边界（1,048,576 与 1,048,577）。
      const atBoundary = estimateTaskCost({ task, model, workflow: "text_to_image", size: { width: 1024, height: 1024 }, sentImageCount: 0, concurrency: 4 })!;
      expect(atBoundary.singleMinCny).toBe(0.03);
      expect(atBoundary.maxCny).toBe(0.03);
      expect(atBoundary.formula).toBe("≤1M 像素 ¥0.03/张 = ¥0.03");

      const aboveBoundary = estimateTaskCost({ task, model, workflow: "text_to_image", size: { width: 1048577, height: 1 }, sentImageCount: 0, concurrency: 4 })!;
      expect(aboveBoundary.singleMinCny).toBe(0.04);
      expect(aboveBoundary.maxCny).toBe(0.04);
      expect(aboveBoundary.formula).toBe(">1M 像素 ¥0.04/张 = ¥0.04");

      // 内置实测尺寸预设经 resolveSize 解析后分别命中低档与高档
      expect(estimateTaskCost({ task, model, workflow: "text_to_image", size: null, sentImageCount: 0, concurrency: 4 })?.singleMinCny).toBe(0.03);
      const largeTask = makeTask(id, { size_spec: { tier: "2K", ratio: "2:1", width: null, height: null } }).task;
      expect(estimateTaskCost({ task: largeTask, model, workflow: "text_to_image", size: null, sentImageCount: 0, concurrency: 4 })?.singleMinCny).toBe(0.04);
    }
  });

  it("视频模型成本公式：标准/极速 1.5× 倍率、分辨率档 × 秒数 × 并发截断份数、自动时长区间与批量勾选汇总", () => {
    const base = findModel(BUILTIN_TABLE, "happywan")!;
    const prime = findModel(BUILTIN_TABLE, "happywan-prime")!;
    expect(videoSpeedCostCompare(base, prime, "1080P")).toEqual({
      multiplierLabel: "1.5×",
      baseRateLabel: "¥1.20/秒",
      fastRateLabel: "¥1.80/秒",
    });
    expect(videoSpeedCostCompare(base, base, "720P").multiplierLabel).toBeNull();

    const primeTask = makeTask("happywan-prime", {
      count: 4,
      video: { mode: "keyframe", resolution: "1080P", aspect_ratio: "16:9", duration: 45, audio: false },
    }).task;
    const high = estimateTaskCost({
      task: primeTask,
      model: prime,
      workflow: "text_to_image",
      size: null,
      sentImageCount: 0,
      concurrency: 3,
    })!;
    expect(high.copiesSet).toBe(4);
    expect(high.copiesActual).toBe(3);
    expect(high.minCny).toBe(243);
    expect(high.maxCny).toBeGreaterThanOrEqual(HIGH_COST_CNY);
    expect(high.isHighCost).toBe(true);
    expect(high.nodeMeta).toBe("高消耗 · 3份");
    expect(high.formula).toBe("1080P ¥1.80/秒 × 45秒 × 3份 = ¥243.00");

    // 自动时长（duration: "auto"）按模型声明的 [min, max] 秒输出预估区间
    const autoEst = estimateTaskCost({
      task: { ...primeTask, count: 1, video: { ...primeTask.video!, resolution: "720P", duration: "auto" } },
      model: base,
      workflow: "text_to_image",
      size: null,
      sentImageCount: 0,
      concurrency: 3,
    })!;
    expect([autoEst.minCny, autoEst.maxCny]).toEqual([1.2, 27]);
    expect(autoEst.formula).toBe("720P ¥0.60/秒 × 2–45秒 = ¥1.20–¥27.00");

    // 批量汇总只累计已勾选且无阻断原因的任务，识别不可远端取消的大额视频
    const lowImg = estimateTaskCost({
      task: makeTask("doubao-seedream-5-0-flash-260915").task,
      model: findModel(BUILTIN_TABLE, "doubao-seedream-5-0-flash-260915"),
      workflow: "text_to_image",
      size: { width: 1024, height: 1024 },
      sentImageCount: 0,
      concurrency: 3,
    })!;
    const items = [
      { taskId: "img1", reasons: [], cost: lowImg },
      { taskId: "vid1", reasons: [], cost: high },
      { taskId: "bad1", reasons: [{ kind: "noPrompt" }], cost: high },
    ];
    const allChecked = summarizeCheckedCosts(items, new Set(["img1", "vid1", "bad1"]))!;
    expect(allChecked.minCny).toBe(243.12);
    expect(allChecked.hasHighCostNonCancellableVideo).toBe(true);

    const onlyImg = summarizeCheckedCosts(items, new Set(["img1"]))!;
    expect(onlyImg.minCny).toBe(0.12);
    expect(onlyImg.hasHighCostNonCancellableVideo).toBe(false);
    expect(summarizeCheckedCosts(items, new Set())).toBeNull();
  });
});
