// @vitest-environment jsdom
// 画布与弹窗的发送设置与调试详情：白话模型参数、按需出现的白话提示词补充 + 纯文本预览、默认折叠的调试详情与发送弹窗一致性。
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskNode } from "../core/board";
import { BUILTIN_TABLE, findModel } from "../core/capabilities";
import type { BoardChange } from "../core/edit";
import { DEFAULT_PROMPT_OPTIONS, RAW_PROMPT_OPTIONS, type SendPlan } from "../core/sendPlan";
import type { ConfirmItem } from "../core/submission";
import { SendTextBody } from "./SendTextDialog";
import {
  CollapsiblePayloadPreview,
  RequestPayloadPreview,
  TaskDebugDetails,
  TaskPromptAssembly,
  TaskRequestParams,
} from "./TaskSendDetails";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

async function show(ui: ReactElement): Promise<void> {
  await act(async () => root.render(ui));
}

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

function makePlan(text: string, nativeNegativePrompt: string | null = null): SendPlan {
  return {
    text,
    nativeNegativePrompt,
    workflow: "image_edit",
    negativeInlined: false,
    referenceCount: 1,
    referenceProblems: { issues: [], warnings: [], unreferenced: [] },
  };
}

function selectValue(select: HTMLSelectElement, value: string): void {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(select, value);
  select.dispatchEvent(new Event("change", { bubbles: true }));
}

describe("TaskRequestParams（美术白话模型参数）", () => {
  it("Seedream 5.0 pro 只显示保存格式、AI 水印与提示词润色（全白话），不暴露返回格式等协议字段", async () => {
    const apply = vi.fn<(c: BoardChange) => void>();
    await show(createElement(TaskRequestParams, { node: makeTask({ model: pro.model_id }), model: pro, locked: false, apply }));

    const format = container.querySelector<HTMLSelectElement>('select[aria-label="保存格式"]')!;
    const optimize = container.querySelector<HTMLSelectElement>('select[aria-label="提示词润色"]')!;
    const watermark = container.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    expect(format.value).toBe("png");
    expect(optimize.value).toBe("standard");
    expect([...optimize.options].map((o) => o.textContent)).toEqual(["标准（默认）", "快速"]);
    expect(watermark.checked).toBe(false);
    expect(container.textContent).toContain("AI 水印");
    expect(container.querySelector('select[aria-label="返回格式"]')).toBeNull();
    expect(container.textContent).not.toContain("b64_json");
    expect(container.textContent).not.toContain("standard");

    await act(async () => watermark.click());
    expect(apply).toHaveBeenCalledWith({
      kind: "setOutputOptions",
      taskId: "t1",
      options: { output_format: "png", response_format: "url", watermark: true },
    });

    await act(async () => selectValue(format, "jpeg"));
    expect(apply).toHaveBeenCalledWith({
      kind: "setOutputOptions",
      taskId: "t1",
      options: { output_format: "jpeg", response_format: "url", watermark: false },
    });

    await act(async () => selectValue(optimize, "fast"));
    expect(apply).toHaveBeenCalledWith({ kind: "setOptimizePromptMode", taskId: "t1", mode: "fast" });
  });

  it("Seedream 5.0 Flash / 5.5 仅支持 standard（无可切换档位），不显示提示词润色也不显示返回格式", async () => {
    const apply = vi.fn<(c: BoardChange) => void>();
    for (const model of [flash, five]) {
      await show(createElement(TaskRequestParams, { node: makeTask({ model: model.model_id }), model, locked: false, apply }));
      expect(container.querySelector('select[aria-label="保存格式"]')).not.toBeNull();
      expect(container.querySelector('select[aria-label="提示词润色"]')).toBeNull();
      expect(container.querySelector('select[aria-label="返回格式"]')).toBeNull();
    }
  });

  it("Qwen 只暴露 AI 水印开关；未知模型不渲染", async () => {
    const apply = vi.fn<(c: BoardChange) => void>();
    await show(createElement(TaskRequestParams, { node: makeTask({ model: qwen.model_id }), model: qwen, locked: false, apply }));
    expect(container.querySelector('select[aria-label="保存格式"]')).toBeNull();
    expect(container.querySelector('select[aria-label="提示词润色"]')).toBeNull();
    expect(container.querySelector<HTMLInputElement>('input[type="checkbox"]')!.checked).toBe(false);

    await show(createElement(TaskRequestParams, { node: makeTask(), model: undefined, locked: false, apply }));
    expect(container.innerHTML).toBe("");
  });
});

describe("TaskPromptAssembly（按需白话开关 + 纯文本预览）", () => {
  it("无参考图、非链式、无框选时不渲染无关项", async () => {
    const apply = vi.fn<(c: BoardChange) => void>();
    await show(
      createElement(TaskPromptAssembly, {
        node: makeTask(),
        model: five,
        locked: false,
        chained: false,
        imageCount: 0,
        hasRegions: false,
        sendPlan: makePlan("一只橘猫"),
        previewOpen: false,
        onTogglePreview: vi.fn(),
        apply,
      }),
    );
    expect(container.innerHTML).toBe("");
  });

  it("只在对应规则生效时显示白话开关，支持只发原词 / 恢复默认与纯文本预览", async () => {
    const apply = vi.fn<(c: BoardChange) => void>();
    const onTogglePreview = vi.fn();
    await show(
      createElement(TaskPromptAssembly, {
        node: makeTask(),
        model: five,
        locked: false,
        chained: true,
        imageCount: 1,
        hasRegions: true,
        sendPlan: makePlan("本次提供一张参考图…\n把图1变成美少女\n保持未编辑区域完全不变。", "模糊"),
        previewOpen: false,
        onTogglePreview,
        apply,
      }),
    );

    const labels = [...container.querySelectorAll("label")].map((l) => l.textContent?.trim());
    expect(labels).toEqual(["附带参考图说明", "保持原图未改部分", "附带框选区域说明"]);
    expect(container.textContent).not.toContain("background: opaque");
    expect(container.textContent).not.toContain("Image N");
    expect(container.querySelector(".prompt-preview-body")).toBeNull();

    const boxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    await act(async () => boxes[0].click());
    expect(apply).toHaveBeenLastCalledWith({ kind: "setPromptOptions", taskId: "t1", options: { ...DEFAULT_PROMPT_OPTIONS, reference_note: false } });
    await act(async () => boxes[1].click());
    expect(apply).toHaveBeenLastCalledWith({ kind: "setPromptOptions", taskId: "t1", options: { ...DEFAULT_PROMPT_OPTIONS, chain_phrase: false } });
    await act(async () => boxes[2].click());
    expect(apply).toHaveBeenLastCalledWith({ kind: "setPromptOptions", taskId: "t1", options: { ...DEFAULT_PROMPT_OPTIONS, region_phrases: false } });

    const buttons = [...container.querySelectorAll<HTMLButtonElement>("button")];
    expect(buttons.map((b) => b.textContent)).toEqual(["预览文本", "只发原词"]);
    await act(async () => buttons[0].click());
    expect(onTogglePreview).toHaveBeenCalledTimes(1);
    await act(async () => buttons[1].click());
    expect(apply).toHaveBeenLastCalledWith({ kind: "setPromptOptions", taskId: "t1", options: RAW_PROMPT_OPTIONS });

    // 预览展开 + 已关闭所有生效开关：展示纯文本预览与「恢复默认」
    await show(
      createElement(TaskPromptAssembly, {
        node: makeTask({ prompt_options: RAW_PROMPT_OPTIONS }),
        model: five,
        locked: false,
        chained: false,
        imageCount: 1,
        hasRegions: false,
        sendPlan: makePlan("把图1变成美少女", "模糊"),
        previewOpen: true,
        onTogglePreview,
        apply,
      }),
    );
    expect(container.querySelectorAll('input[type="checkbox"]')).toHaveLength(1);
    expect(container.querySelector(".prompt-preview-body")?.textContent).toContain("把图1变成美少女");
    expect(container.querySelector(".prompt-preview-body")?.textContent).toContain("负向：模糊");
    const openButtons = [...container.querySelectorAll<HTMLButtonElement>("button")];
    expect(openButtons.map((b) => b.textContent)).toEqual(["收起预览", "恢复默认"]);
    await act(async () => openButtons[1].click());
    expect(apply).toHaveBeenLastCalledWith({ kind: "setPromptOptions", taskId: "t1", options: DEFAULT_PROMPT_OPTIONS });

    // 无发送计划时预览展示明确提示
    await show(
      createElement(TaskPromptAssembly, {
        node: makeTask(),
        model: undefined,
        locked: true,
        chained: false,
        imageCount: 1,
        hasRegions: false,
        sendPlan: null,
        previewOpen: true,
        onTogglePreview,
        apply,
      }),
    );
    expect(container.querySelector(".prompt-preview-body")?.textContent).toContain("模型不可用");
  });
});

describe("TaskDebugDetails、RequestPayloadPreview 与弹窗一致性", () => {
  it("TaskDebugDetails 默认折叠；展开后收纳返回格式、background: opaque、Image N 转写与原始 JSON", async () => {
    const apply = vi.fn<(c: BoardChange) => void>();
    const onToggle = vi.fn();
    const onCopy = vi.fn();
    const preview = { path: "/v1/images/generations", body: { model: five.model_id, watermark: false }, error: null };

    // 折叠态：看不到协议控件和 JSON
    await show(
      createElement(TaskDebugDetails, {
        node: makeTask({ model: five.model_id }),
        model: five,
        locked: false,
        chained: true,
        preview,
        open: false,
        onToggle,
        onCopy,
        apply,
      }),
    );
    expect(container.textContent).toContain("调试详情");
    expect(container.textContent).not.toContain("已调整");
    expect(container.querySelector('select[aria-label="返回格式"]')).toBeNull();
    expect(container.querySelector(".request-preview-body")).toBeNull();
    await act(async () => container.querySelector<HTMLButtonElement>(".debug-toggle")!.click());
    expect(onToggle).toHaveBeenCalledTimes(1);

    // 展开态：露出全部底层协议控件与原始 JSON
    await show(
      createElement(TaskDebugDetails, {
        node: makeTask({
          model: five.model_id,
          output_options: { output_format: "png", response_format: "b64_json", watermark: false },
        }),
        model: five,
        locked: false,
        chained: true,
        preview,
        open: true,
        onToggle,
        onCopy,
        apply,
      }),
    );
    expect(container.textContent).toContain("已调整");
    expect(container.textContent).toContain("background: opaque");
    const response = container.querySelector<HTMLSelectElement>('select[aria-label="返回格式"]')!;
    expect(response.value).toBe("b64_json");
    await act(async () => selectValue(response, "url"));
    expect(apply).toHaveBeenLastCalledWith({
      kind: "setOutputOptions",
      taskId: "t1",
      options: { output_format: "png", response_format: "url", watermark: false },
    });

    const boxes = [...container.querySelectorAll<HTMLInputElement>('input[type="checkbox"]')];
    expect(boxes).toHaveLength(2);
    await act(async () => boxes[0].click());
    expect(apply).toHaveBeenLastCalledWith({
      kind: "setPromptOptions",
      taskId: "t1",
      options: { ...DEFAULT_PROMPT_OPTIONS, chained_opaque_background: false },
    });
    await act(async () => boxes[1].click());
    expect(apply).toHaveBeenLastCalledWith({
      kind: "setPromptOptions",
      taskId: "t1",
      options: { ...DEFAULT_PROMPT_OPTIONS, normalize_image_ref: false },
    });

    // 非链式或拆分图层时不显示 background: opaque；Qwen 无协议开关，只显示原始 JSON
    await show(
      createElement(TaskDebugDetails, {
        node: makeTask({ model: pro.model_id }),
        model: pro,
        locked: false,
        chained: false,
        preview,
        open: true,
        onToggle,
        onCopy,
        apply,
      }),
    );
    expect(container.querySelector(".debug-controls")).toBeNull();

    await show(
      createElement(TaskDebugDetails, {
        node: makeTask({ model: qwen.model_id }),
        model: qwen,
        locked: false,
        chained: false,
        preview,
        open: true,
        onToggle,
        onCopy,
        apply,
      }),
    );
    expect(container.querySelector(".debug-controls")).toBeNull();
    expect(container.querySelector(".request-preview-body")).not.toBeNull();

    await show(
      createElement(TaskDebugDetails, {
        node: makeTask(),
        model: undefined,
        locked: false,
        chained: false,
        preview: null,
        open: false,
        onToggle,
        apply,
      }),
    );
    expect(container.innerHTML).toBe("");
  });

  it("RequestPayloadPreview 正常预览渲染完整 JSON 与复制反馈，错误态与空值行为正确", async () => {
    const onCopy = vi.fn();
    await show(
      createElement(RequestPayloadPreview, {
        preview: { path: "/v1/images/generations", body: { model: five.model_id, watermark: true }, error: null },
        onCopy,
      }),
    );
    expect(container.textContent).toContain("POST /v1/images/generations");
    expect(container.querySelector("pre")?.textContent).toContain('"watermark": true');
    const copyBtn = container.querySelector<HTMLButtonElement>("button")!;
    expect(copyBtn.textContent).toBe("复制 JSON");
    await act(async () => copyBtn.click());
    expect(onCopy).toHaveBeenCalledWith(JSON.stringify({ model: five.model_id, watermark: true }, null, 2));
    expect(copyBtn.textContent).toBe("已复制");

    await show(createElement(RequestPayloadPreview, { preview: { path: "/v1/images/generations", body: null, error: "当前尺寸无效" }, onCopy }));
    expect(container.textContent).toContain("当前尺寸无效");
    expect(container.querySelector("button")).toBeNull();

    await show(createElement(RequestPayloadPreview, { preview: null }));
    expect(container.innerHTML).toBe("");
  });

  it("SendTextBody 与 CollapsiblePayloadPreview 默认只展示纯文本和白话参数，点击调试详情才展开 JSON", async () => {
    const onCopy = vi.fn();
    const item: ConfirmItem = {
      taskId: "t1",
      modelName: "Seedream 5.5",
      firstLine: "把图1变成美少女",
      send: makePlan("把图1变成美少女", "水印"),
      paramsSummary: "JPEG · AI 水印 · 润色：快速 · 只发原词",
      requestPreview: { path: "/v1/images/generations", body: { model: five.model_id, prompt: "把图1变成美少女" }, error: null },
      reasons: [],
      warnings: [],
    };
    await show(createElement(SendTextBody, { item, onCopy }));
    expect(container.textContent).toContain("参数：JPEG · AI 水印 · 润色：快速 · 只发原词");
    expect(container.textContent).toContain("把图1变成美少女");
    expect(container.textContent).toContain("负向：水印");
    expect(container.querySelector(".request-preview-body")).toBeNull();

    await act(async () => container.querySelector<HTMLButtonElement>(".debug-toggle")!.click());
    expect(container.querySelector(".request-preview-body")?.textContent).toContain('"prompt": "把图1变成美少女"');

    await show(createElement(CollapsiblePayloadPreview, { preview: null }));
    expect(container.innerHTML).toBe("");
  });
});
