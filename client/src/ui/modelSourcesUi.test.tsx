// @vitest-environment jsdom
// #309 多来源界面契约：来源限定模型选项、GPT Image 2.6 参数、来源/计费说明与草稿可测性。
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskNode } from "../core/board";
import { BUILTIN_TABLE, findModel } from "../core/capabilities";
import { effectiveOutputOptions, GPT_IMAGE_COMPLEXITIES, GPT_IMAGE_QUALITIES } from "../core/gateway";
import { availableSourceModels, DEFAULT_SETTINGS, type ModelSource, type SourceState } from "../core/settings";
import { createFakePort } from "../shell/testing/fakePort";
import { BoardContext } from "./context";
import { ModelInfo, ModelOptions } from "./nodes";
import { ShellProvider } from "./shell";
import { TaskRequestParams } from "./TaskSendDetails";
import { sourceDraftView, sourcesDraftValid, type SourceDraft } from "./settingsPanelView";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@xyflow/react", async () => {
  const { createElement: h } = await import("react");
  return {
    NodeResizer: () => h("div"), Handle: () => h("div"),
    Position: { Left: "left", Right: "right", Top: "top", Bottom: "bottom" },
    SelectionMode: { Partial: "partial", Full: "full" }, useNodeId: () => "t1", useUpdateNodeInternals: () => () => {},
  };
});

const OPENAI: ModelSource = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" };
const TEAM: ModelSource = { prefix: "lzxsvn", base_url: DEFAULT_SETTINGS.model_sources[0].base_url, protocol: "openai-compatible" };
const UPSTREAM = "gpt-image-2.6-sunburst";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });
const show = (el: ReactElement) => act(async () => root.render(createElement(ShellProvider, { port: createFakePort(), children: el })));
const optionTexts = (sel: HTMLSelectElement) => [...sel.options].map((o) => ({ value: o.value, text: o.textContent }));

describe("#309 多来源模型选择与 GPT Image 2.6 参数", () => {
  it("同一上游模型可在团队与自带来源下并存，选项值为完整来源标识并显示来源", async () => {
    const states: SourceState[] = [TEAM, OPENAI].map((source) => ({ source, keyConfigured: true, discovery: { source: "live", ids: [UPSTREAM], fetchedAt: "2026-12-26T00:00:00Z" } }));
    const sourceModels = availableSourceModels(BUILTIN_TABLE, states);
    expect(sourceModels.map((entry) => entry.id)).toEqual([`lzxsvn/${UPSTREAM}`, `openai/${UPSTREAM}`]);
    await show(createElement("select", { "aria-label": "模型" }, createElement(ModelOptions, { table: BUILTIN_TABLE, available: [], sourceModels })));
    const options = optionTexts(container.querySelector("select")!);
    expect(options.map((o) => o.value)).toEqual([`lzxsvn/${UPSTREAM}`, `openai/${UPSTREAM}`]);
    const gpt = findModel(BUILTIN_TABLE, UPSTREAM)!;
    expect(options[0].text).toContain(`${gpt.display_name} · lzxsvn`);
    expect(options[1].text).toContain(`${gpt.display_name} · openai`);
    // 未配置密钥或未发现的来源不出现选项。
    const hidden = availableSourceModels(BUILTIN_TABLE, [{ ...states[0], keyConfigured: false }, { ...states[1], discovery: { source: "none", failed: true } }]);
    expect(hidden).toEqual([]);
  });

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

describe("#309 来源草稿校验与可测试性", () => {
  const baseDraft: SourceDraft = { key: "k1", prefix: "openai", base_url: OPENAI.base_url, protocol: "openai-compatible", protocolTouched: true, apiKeyDraft: "", originalPrefix: null };
  it("新来源校验 slug、重复、公网 HTTPS；内网 HTTP 给出明文警示", () => {
    const view = (draft: SourceDraft, sources: readonly ModelSource[] = [TEAM]) => sourceDraftView({ draft, sources, keyConfigured: false, testing: false, saving: false });
    expect(view({ ...baseDraft, prefix: "OpenAI" }).prefixError).toContain("小写");
    expect(view({ ...baseDraft, prefix: "lzxsvn" }).prefixError).toContain("已存在");
    expect(view({ ...baseDraft, base_url: "http://api.openai.com/v1" }).urlError).toContain("HTTPS");
    expect(view({ ...baseDraft, base_url: "http://192.168.1.8:3001/v1" })).toMatchObject({ urlError: null, plainHttp: true });
    expect(view({ ...baseDraft, apiKeyDraft: "sk-draft" }).canTest).toBe(true);
    expect(view(baseDraft).canTest).toBe(false);
    // 两个尚未保存的新增草稿重复同一前缀时，第二行即时标错。
    expect(sourceDraftView({ draft: { ...baseDraft, key: "k2" }, sources: [TEAM], keyConfigured: false, testing: false, saving: false, otherNewPrefixes: ["openai"] }).prefixError).toContain("已存在");
  });
  it("修改已保存地址但未填新密钥时禁止拿已存密钥测试，并给出保存或填密钥提示", () => {
    const draft: SourceDraft = { ...baseDraft, base_url: "https://new.example/v1", originalPrefix: "openai" };
    const unchanged = sourceDraftView({ draft: { ...draft, base_url: OPENAI.base_url }, sources: [TEAM, OPENAI], keyConfigured: true, testing: false, saving: false });
    expect(unchanged).toMatchObject({ canTest: true, prefixLocked: true, testHint: null });
    const changed = sourceDraftView({ draft, sources: [TEAM, OPENAI], keyConfigured: true, testing: false, saving: false });
    expect(changed).toMatchObject({ canTest: false, changedSavedUrl: true });
    expect(changed.testHint).toBe("修改基础地址后请先保存，或填写密钥后再测试连接");
    expect(sourceDraftView({ draft: { ...draft, apiKeyDraft: "sk-new" }, sources: [TEAM, OPENAI], keyConfigured: true, testing: false, saving: false })).toMatchObject({ canTest: true, testHint: null });
  });
  it("内置来源不可删除且锁定前缀；草稿有错时禁止保存", () => {
    const builtin: SourceDraft = { key: "b", prefix: "lzxsvn", base_url: TEAM.base_url, protocol: "openai-compatible", protocolTouched: true, apiKeyDraft: "", originalPrefix: "lzxsvn" };
    expect(sourceDraftView({ draft: builtin, sources: [TEAM], keyConfigured: true, testing: false, saving: false })).toMatchObject({ prefixLocked: true, protocolLocked: true, canDelete: false, canClearKey: true });
    const args = { sources: [TEAM], keyConfigured: {}, testing: false, saving: false };
    expect(sourcesDraftValid({ ...args, drafts: [builtin] })).toBe(true);
    expect(sourcesDraftValid({ ...args, drafts: [builtin, { ...baseDraft, base_url: "http://api.openai.com/v1" }] })).toBe(false);
    expect(sourceDraftView({ ...args, keyConfigured: false, draft: { ...baseDraft, protocol: "bogus" as never } })).toMatchObject({ protocolError: "协议族不受支持", canTest: false });
    expect(sourcesDraftValid({ ...args, keyConfigured: {}, drafts: [{ ...baseDraft, protocol: "bogus" as never }] })).toBe(false);
  });
});
