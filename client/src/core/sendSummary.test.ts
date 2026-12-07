import { describe, expect, it } from "vitest";
import type { ResultRecord, TaskNode } from "./board";
import { BUILTIN_TABLE, findModel } from "./capabilities";
import { DEFAULT_PROMPT_OPTIONS, RAW_PROMPT_OPTIONS } from "./sendPlan";
import {
  activePromptToggles,
  applicablePromptKeys,
  areActivePromptTogglesOff,
  hasCustomDebugOptions,
  optimizePromptOptionLabel,
  rawPromptOptionsFor,
  recordParamsSummary,
  taskParamsSummary,
} from "./sendSummary";

const flash = findModel(BUILTIN_TABLE, "doubao-seedream-5-0-flash-260915")!;
const pro = findModel(BUILTIN_TABLE, "doubao-seedream-5-0-pro-260628")!;
const five = findModel(BUILTIN_TABLE, "doubao-seedream-5-5-261028")!;
const qwen = findModel(BUILTIN_TABLE, "qwen-image-3.0-pro")!;

function makeTask(patch: Partial<TaskNode> = {}): TaskNode {
  return {
    id: "t1",
    type: "task",
    pos: [0, 0],
    size: [260, 220],
    extra: {},
    model: five.model_id,
    size_spec: { tier: "2K", ratio: "1:1", width: null, height: null },
    image_ports: 1,
    layer_decomposition: false,
    transparent_background: false,
    last_submitted: null,
    ...patch,
  };
}

function makeRecord(patch: Partial<ResultRecord> = {}): ResultRecord {
  return {
    model: five.model_id,
    prompt: "一只橘猫",
    negative_prompt: "",
    size_spec: { tier: "2K", ratio: "1:1", width: null, height: null },
    submitted_at: "2026-12-07T00:00:00.000Z",
    ...patch,
  };
}

describe("sendSummary 白话标签与生效开关", () => {
  it("提示词润色选项全部使用白话并标明默认项", () => {
    expect(optimizePromptOptionLabel("standard", "standard")).toBe("标准（默认）");
    expect(optimizePromptOptionLabel("fast", "standard")).toBe("快速");
  });

  it("activePromptToggles 只在对应规则实际生效时返回白话开关", () => {
    expect(activePromptToggles({ hasImages: false, chained: false, hasRegions: false })).toEqual([]);
    expect(activePromptToggles({ hasImages: true, chained: false, hasRegions: false })).toEqual([
      { key: "reference_note", label: "附带参考图说明" },
    ]);
    expect(activePromptToggles({ hasImages: true, chained: true, hasRegions: true })).toEqual([
      { key: "reference_note", label: "附带参考图说明" },
      { key: "chain_phrase", label: "保持原图未改部分" },
      { key: "region_phrases", label: "附带框选区域说明" },
    ]);
  });

  it("applicablePromptKeys 与 rawPromptOptionsFor 按模型形态关闭全部适用规则", () => {
    expect(applicablePromptKeys(five)).toEqual([
      "reference_note",
      "chain_phrase",
      "region_phrases",
      "chained_opaque_background",
      "normalize_image_ref",
    ]);
    expect(applicablePromptKeys(pro)).toEqual([
      "reference_note",
      "chain_phrase",
      "region_phrases",
      "chained_opaque_background",
    ]);
    expect(applicablePromptKeys(qwen)).toEqual(["reference_note", "chain_phrase", "region_phrases"]);

    expect(rawPromptOptionsFor(flash)).toEqual(RAW_PROMPT_OPTIONS);
    expect(rawPromptOptionsFor(pro)).toEqual({ ...RAW_PROMPT_OPTIONS, normalize_image_ref: true });
    expect(rawPromptOptionsFor(qwen)).toEqual({
      ...DEFAULT_PROMPT_OPTIONS,
      reference_note: false,
      chain_phrase: false,
      region_phrases: false,
    });
  });

  it("areActivePromptTogglesOff 只在存在生效项且全部关闭时为真", () => {
    const noCtx = { hasImages: false, chained: false, hasRegions: false };
    const imgCtx = { hasImages: true, chained: false, hasRegions: false };
    const chainCtx = { hasImages: true, chained: true, hasRegions: false };

    expect(areActivePromptTogglesOff(RAW_PROMPT_OPTIONS, noCtx)).toBe(false);
    expect(areActivePromptTogglesOff(DEFAULT_PROMPT_OPTIONS, imgCtx)).toBe(false);
    expect(areActivePromptTogglesOff({ ...DEFAULT_PROMPT_OPTIONS, reference_note: false }, imgCtx)).toBe(true);
    expect(areActivePromptTogglesOff({ ...DEFAULT_PROMPT_OPTIONS, reference_note: false }, chainCtx)).toBe(false);
    expect(areActivePromptTogglesOff({ ...DEFAULT_PROMPT_OPTIONS, reference_note: false, chain_phrase: false }, chainCtx)).toBe(true);
  });

  it("hasCustomDebugOptions 准确检测协议与工程细节是否偏离默认", () => {
    expect(hasCustomDebugOptions(makeTask(), undefined)).toBe(false);
    expect(hasCustomDebugOptions(makeTask({ model: five.model_id }), five)).toBe(false);
    expect(
      hasCustomDebugOptions(
        makeTask({ model: five.model_id, output_options: { output_format: "png", response_format: "b64_json", watermark: false } }),
        five,
      ),
    ).toBe(true);
    expect(
      hasCustomDebugOptions(
        makeTask({ model: pro.model_id, prompt_options: { ...DEFAULT_PROMPT_OPTIONS, chained_opaque_background: false } }),
        pro,
        false,
      ),
    ).toBe(false);
    expect(
      hasCustomDebugOptions(
        makeTask({ model: pro.model_id, prompt_options: { ...DEFAULT_PROMPT_OPTIONS, chained_opaque_background: false } }),
        pro,
        true,
      ),
    ).toBe(true);
    expect(
      hasCustomDebugOptions(
        makeTask({ model: five.model_id, prompt_options: { ...DEFAULT_PROMPT_OPTIONS, normalize_image_ref: false } }),
        five,
      ),
    ).toBe(true);
    expect(
      hasCustomDebugOptions(
        makeTask({ model: qwen.model_id, prompt_options: RAW_PROMPT_OPTIONS }),
        qwen,
      ),
    ).toBe(false);
  });
});

describe("taskParamsSummary 与 recordParamsSummary", () => {
  it("taskParamsSummary 默认克制、只用白话，按生效上下文判断只发原词与自定义补充", () => {
    const imgCtx = { hasImages: true, chained: false, hasRegions: false };
    const chainCtx = { hasImages: true, chained: true, hasRegions: false };

    expect(taskParamsSummary(makeTask(), undefined)).toBeNull();
    expect(taskParamsSummary(makeTask({ model: qwen.model_id }), qwen)).toBeNull();
    expect(taskParamsSummary(makeTask({ model: five.model_id }), five)).toBeNull();
    expect(taskParamsSummary(makeTask({ model: pro.model_id }), pro)).toBe("润色：标准");

    expect(
      taskParamsSummary(
        makeTask({
          model: pro.model_id,
          output_options: { output_format: "jpeg", response_format: "url", watermark: true },
          optimize_prompt_mode: "fast",
          prompt_options: RAW_PROMPT_OPTIONS,
        }),
        pro,
        imgCtx,
      ),
    ).toBe("JPEG · AI 水印 · 润色：快速 · 只发原词");

    // 只有参考图生效时，关掉附带参考图说明即视为「只发原词」
    expect(
      taskParamsSummary(
        makeTask({
          model: qwen.model_id,
          output_options: { output_format: "png", response_format: "url", watermark: true },
          prompt_options: { ...DEFAULT_PROMPT_OPTIONS, reference_note: false },
        }),
        qwen,
        imgCtx,
      ),
    ).toBe("AI 水印 · 只发原词");

    // 参考图 + 链式编辑同时生效时，只关其中一项显示「自定义补充」；5.5 不显示不可切换的润色档
    expect(
      taskParamsSummary(
        makeTask({
          model: five.model_id,
          optimize_prompt_mode: "fast",
          prompt_options: { ...DEFAULT_PROMPT_OPTIONS, chain_phrase: false },
        }),
        five,
        chainCtx,
      ),
    ).toBe("自定义补充");

    // 纯文生图上下文（无生效项）但曾点过只发原词时仍提示「只发原词」
    expect(
      taskParamsSummary(
        makeTask({ model: qwen.model_id, prompt_options: RAW_PROMPT_OPTIONS }),
        qwen,
        { hasImages: false, chained: false, hasRegions: false },
      ),
    ).toBe("只发原词");

    // 模型默认开水印而用户显式关闭时，明确标注「无水印」
    const defaultWatermarkModel = { ...qwen, fixed_params: { ...qwen.fixed_params, watermark: true } };
    expect(
      taskParamsSummary(
        makeTask({
          model: qwen.model_id,
          output_options: { output_format: "png", response_format: "url", watermark: false },
        }),
        defaultWatermarkModel,
      ),
    ).toBe("无水印");
  });

  it("recordParamsSummary 与任务摘要口径一致", () => {
    expect(recordParamsSummary(makeRecord())).toBeNull();
    expect(
      recordParamsSummary(
        makeRecord({
          output_options: { output_format: "jpeg", response_format: "url", watermark: true },
          optimize_prompt_mode: "standard",
          prompt_options: RAW_PROMPT_OPTIONS,
        }),
      ),
    ).toBe("JPEG · AI 水印 · 润色：标准 · 只发原词");
    expect(
      recordParamsSummary(
        makeRecord({
          output_options: { output_format: "png", response_format: "url", watermark: false },
          optimize_prompt_mode: "fast",
          prompt_options: { ...DEFAULT_PROMPT_OPTIONS, chain_phrase: false },
        }),
      ),
    ).toBe("无水印 · 润色：快速 · 自定义补充");
    expect(recordParamsSummary(makeRecord({ prompt_options: DEFAULT_PROMPT_OPTIONS }))).toBeNull();
  });
});
