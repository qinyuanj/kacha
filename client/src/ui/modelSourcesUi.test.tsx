// @vitest-environment jsdom
// #309 多来源界面契约：GPT Image 2.6 参数、来源/计费说明与草稿可测性。
// 来源模型候选、搜索/分组与收藏契约的主 owner 是 slices/modelSources/modelPickerUi.test.tsx / modelChoices.test.ts。
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskNode } from "../core/board";
import { BUILTIN_TABLE, findModel } from "../core/capabilities";
import { effectiveOutputOptions, GPT_IMAGE_COMPLEXITIES, GPT_IMAGE_QUALITIES } from "../core/gateway";
import { createFakePort } from "../shell/testing/fakePort";
import { BoardContext } from "./context";
import { ModelInfo } from "./nodes";
import { ShellProvider } from "./shell";
import { TaskRequestParams } from "./TaskSendDetails";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@xyflow/react", async () => {
  const { createElement: h } = await import("react");
  return {
    NodeResizer: () => h("div"), Handle: () => h("div"),
    Position: { Left: "left", Right: "right", Top: "top", Bottom: "bottom" },
    SelectionMode: { Partial: "partial", Full: "full" }, useNodeId: () => "t1", useUpdateNodeInternals: () => () => {},
  };
});

const UPSTREAM = "gpt-image-2.6-sunburst";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });
const show = (el: ReactElement, port = createFakePort()) => act(async () => root.render(createElement(ShellProvider, { port, children: el })));
describe("#309 多来源模型参数、说明与草稿校验", () => {
  it("GPT Image 2.6 显示 PNG/JPEG/WebP、质量与复杂度，不显示水印；修改写回 setOutputOptions", async () => {
    const model = findModel(BUILTIN_TABLE, UPSTREAM)!;
    const node = { id: "t1", type: "task", model: `openai/${UPSTREAM}` } as TaskNode;
    const apply = vi.fn();
    await show(createElement(TaskRequestParams, { node, model, locked: false, apply }));
    const labels = [...container.querySelectorAll("label")].map((l) => l.textContent ?? "");
    expect(labels.some((t) => t.includes("保存格式"))).toBe(true);
    expect(labels.some((t) => t.includes("质量"))).toBe(true);
    expect(labels.some((t) => t.includes("复杂度"))).toBe(true);
    expect(container.textContent).not.toContain("AI 水印");
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    const format = container.querySelector('select[aria-label="保存格式"]') as HTMLSelectElement;
    const quality = container.querySelector('select[aria-label="质量"]') as HTMLSelectElement;
    const complexity = container.querySelector('select[aria-label="复杂度"]') as HTMLSelectElement;
    expect([...format.options].map((o) => [o.value, o.textContent])).toEqual([["png", "PNG"], ["jpeg", "JPEG"], ["webp", "WebP"]]);
    expect([...quality.options].map((o) => [o.value, o.textContent])).toEqual([["auto", "自动"], ["low", "低"], ["medium", "中"], ["high", "高"], ["xhigh", "超高"], ["max", "最高"]]);
    expect([...quality.options].map((o) => o.value)).toEqual([...GPT_IMAGE_QUALITIES]);
    expect([...complexity.options].map((o) => [o.value, o.textContent])).toEqual([["low", "低"], ["medium", "中"], ["high", "高"]]);
    expect([...complexity.options].map((o) => o.value)).toEqual([...GPT_IMAGE_COMPLEXITIES]);
    const defaults = effectiveOutputOptions(model, node.output_options);
    expect(defaults.response_format).toBe("b64_json");
    expect(format.value).toBe(defaults.output_format);
    expect(quality.value).toBe(defaults.quality);
    expect(complexity.value).toBe(defaults.complexity);
    const change = async (el: HTMLSelectElement, value: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(el, value);
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
    };
    await change(format, "webp");
    expect(apply).toHaveBeenLastCalledWith({ kind: "setOutputOptions", taskId: "t1", options: { ...defaults, output_format: "webp" } });
    await change(quality, "xhigh");
    expect(apply).toHaveBeenLastCalledWith({ kind: "setImageQuality", taskId: "t1", quality: "xhigh" });
    await change(complexity, "medium");
    expect(apply).toHaveBeenLastCalledWith({ kind: "setImageComplexity", taskId: "t1", complexity: "medium" });
    expect([...container.querySelectorAll(".field-label")].map((el) => el.textContent)).toEqual(["保存格式", "质量", "复杂度"]);
    // 质量与复杂度带面向美术的白话说明，且不暴露协议字段名。
    const hintOf = (label: string) => {
      const select = container.querySelector(`select[aria-label="${label}"]`) as HTMLSelectElement;
      const describedBy = select.getAttribute("aria-describedby");
      expect(describedBy).toBeTruthy();
      return container.querySelector(`[id="${describedBy}"]`);
    };
    const qualityHint = hintOf("质量");
    const complexityHint = hintOf("复杂度");
    expect(qualityHint?.textContent).toMatch(/细节/);
    expect(qualityHint?.textContent).toMatch(/费用/);
    expect(complexityHint?.textContent).toMatch(/规划/);
    expect(complexityHint?.textContent).toMatch(/费用/);
    for (const text of [qualityHint?.textContent ?? "", complexityHint?.textContent ?? ""]) {
      expect(text).not.toMatch(/quality|complexity/i);
    }
  });

  it("模型说明标出来源，GPT 说明官方美元 token 计费且不冒充人民币估算", async () => {
    const actions = { table: BUILTIN_TABLE } as never;
    await show(createElement(BoardContext.Provider, { value: actions, children: createElement(ModelInfo, { modelId: `openai/${UPSTREAM}`, onClose: vi.fn() }) }));
    expect(container.textContent).toContain("模型来源：openai");
    expect(container.textContent).toContain("OpenAI 官方按 token 以美元计费");
    expect(container.textContent).toContain("$5 / 百万 token");
    expect(container.textContent).toContain("不提供人民币按张预估");
    expect(container.textContent).not.toContain("¥");
    await show(createElement(BoardContext.Provider, { value: actions, children: createElement(ModelInfo, { modelId: `lzxsvn/${UPSTREAM}`, onClose: vi.fn() }) }));
    expect(container.textContent).toContain("lzxsvn（内置团队网关）");
  });
});
