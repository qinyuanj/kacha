// @vitest-environment jsdom
// #309 多来源界面契约：来源限定模型选项、GPT Image 2.6 参数、来源/计费说明与草稿可测性。
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { TaskNode } from "../core/board";
import { BUILTIN_TABLE, findModel } from "../core/capabilities";
import { effectiveOutputOptions, GPT_IMAGE_COMPLEXITIES, GPT_IMAGE_QUALITIES } from "../core/gateway";
import { availableSourceModels, DEFAULT_SETTINGS, type ModelSource, type Settings, type SourceState } from "../core/settings";
import { createFakePort } from "../shell/testing/fakePort";
import { BoardContext } from "./context";
import { ModelInfo, ModelOptions } from "./nodes";
import { ShellProvider } from "./shell";
import { TaskRequestParams } from "./TaskSendDetails";
import { SettingsPanel } from "./SettingsPanel";
import { sourceDraftView, sourcesDraftValid, type SourceDraft } from "./settingsPanelView";
import { SOURCE_PRESETS, sourcePresetAdded } from "./modelSourcePresets";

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
const show = (el: ReactElement, port = createFakePort()) => act(async () => root.render(createElement(ShellProvider, { port, children: el })));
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

describe("#344 紧凑总览、静态预设目录与单来源详情", () => {
  const TEAM_READY: ModelSource = { ...TEAM, enabled: true };
  const OFFICIAL_READY: ModelSource = { ...OPENAI, protocol: "openai-standard", enabled: true };
  const buttonIn = (scope: ParentNode, text: string) => [...scope.querySelectorAll("button")].find((button) => button.textContent?.includes(text)) as HTMLButtonElement;
  const setInputValue = async (el: HTMLInputElement, value: string) => act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });

  it("多来源默认只显示紧凑总览；新增进入单来源详情，搜索预设只预填可修改草稿，不写设置、不联网、不写密钥且标记已添加", async () => {
    const save = vi.fn(async () => null);
    const testSource = vi.fn(async () => ({ ok: true as const, count: 0 }));
    const clearApiKey = vi.fn(async () => null);
    const settings = {
      loaded: true, file: "ok" as const, fileProblem: null,
      settings: { ...DEFAULT_SETTINGS, model_sources: [TEAM_READY, OFFICIAL_READY] },
      sources: [
        { source: TEAM_READY, keyConfigured: true, discovery: { source: "live" as const, ids: ["qwen-image-3.0-pro"], fetchedAt: "2026-12-27T00:00:00Z" } },
        { source: OFFICIAL_READY, keyConfigured: true, discovery: { source: "none" as const } },
      ],
      cache: { version: 2 as const, sources: {} }, anyApiKeyConfigured: true, save, testSource, clearApiKey, setTheme: vi.fn(),
    };
    const port = createFakePort();
    const fetchSpy = vi.fn(async () => { throw new Error("预设选择不应联网"); });
    const writeSettings = vi.fn(async () => undefined);
    const writeCache = vi.fn(async () => undefined);
    const writeKey = vi.fn(async () => undefined);
    port.core.settingsPorts.fetch = fetchSpy as never;
    port.core.settingsPorts.writeSettings = writeSettings;
    port.core.settingsPorts.writeModelsCache = writeCache;
    port.core.settingsPorts.writeApiKeyForSource = writeKey;
    await show(createElement(SettingsPanel, { settings: settings as never, onClose: vi.fn() }), port);

    // 总览：两条来源同时存在，只有紧凑行，没有任何完整字段或密钥输入。
    expect(container.querySelectorAll(".source-overview-row")).toHaveLength(2);
    expect(container.querySelectorAll(".source-detail")).toHaveLength(0);
    expect(container.querySelector('input[aria-label="基础地址"]')).toBeNull();
    expect(container.querySelector('input[aria-label="API 密钥"]')).toBeNull();
    const teamRow = container.querySelector('[data-source-prefix="lzxsvn"]') as HTMLElement;
    expect(teamRow.textContent).toContain("团队网关（内置）");
    expect(teamRow.textContent).toContain("实时已连接");
    expect(teamRow.textContent).toContain("匹配 1 个 · 当前可选 1 个");
    const officialRow = container.querySelector('[data-source-prefix="openai"]') as HTMLElement;
    expect(officialRow.textContent).toContain("OpenAI 官方");
    expect(officialRow.textContent).toContain("尚未获取模型列表");
    expect(officialRow.textContent).toContain("匹配 0 个 · 当前可选 0 个");

    await act(async () => buttonIn(container, "添加模型来源").click());
    const detail = container.querySelector('.source-detail[data-source-prefix="new"]') as HTMLElement;
    expect(detail).toBeTruthy();
    expect(container.querySelectorAll(".source-detail")).toHaveLength(1);
    expect(container.querySelectorAll(".source-overview-row")).toHaveLength(0);
    expect(document.activeElement).toBe(detail.querySelector('input[aria-label="搜索预设"]'));
    expect(detail.querySelectorAll(".source-preset-item")).toHaveLength(2);
    const officialPreset = [...detail.querySelectorAll(".source-preset-item")].find((item) => item.textContent?.includes("OpenAI 官方")) as HTMLButtonElement;
    expect(officialPreset.textContent).toContain("已添加");
    const compatiblePreset = [...detail.querySelectorAll(".source-preset-item")].find((item) => item.textContent?.includes("OpenAI 兼容")) as HTMLButtonElement;
    expect(compatiblePreset.textContent).not.toContain("已添加");

    const search = detail.querySelector('input[aria-label="搜索预设"]') as HTMLInputElement;
    await setInputValue(search, "兼容");
    expect(detail.querySelectorAll(".source-preset-item")).toHaveLength(1);
    expect(detail.querySelector(".source-preset-item")?.textContent).toContain("OpenAI 兼容");
    await act(async () => (detail.querySelector(".source-preset-item") as HTMLButtonElement).click());
    const prefixInput = detail.querySelector('input[aria-label="来源前缀"]') as HTMLInputElement;
    const addressInput = detail.querySelector('input[aria-label="基础地址"]') as HTMLInputElement;
    const protocolSelect = detail.querySelector('select[aria-label="协议族"]') as HTMLSelectElement;
    const keyInput = detail.querySelector('input[aria-label="API 密钥"]') as HTMLInputElement;
    expect([prefixInput.value, addressInput.value, protocolSelect.value]).toEqual(["custom", "https://api.openai.com/v1", "openai-compatible"]);
    expect([prefixInput.disabled, addressInput.disabled, protocolSelect.disabled, keyInput.disabled]).toEqual([false, false, false, false]);
    expect(keyInput.value).toBe("");
    // 预填仍可修改，且改地址不会偷偷把用户选的兼容协议族改成别的协议。
    await setInputValue(prefixInput, "relay");
    await setInputValue(addressInput, "https://api.openai.com/v1/");
    expect(protocolSelect.value).toBe("openai-compatible");
    await setInputValue(addressInput, "https://relay.example/v1");
    expect(protocolSelect.value).toBe("openai-compatible");
    expect(detail.textContent).not.toContain("来源前缀已存在");

    // 自定义入口回到空白表单。
    await act(async () => buttonIn(detail, "自定义（空白）").click());
    expect([prefixInput.value, addressInput.value, protocolSelect.value]).toEqual(["", "", "openai-compatible"]);
    expect(keyInput.value).toBe("");
    await setInputValue(search, "官方");
    expect(detail.querySelectorAll(".source-preset-item")).toHaveLength(1);
    await act(async () => (detail.querySelector(".source-preset-item") as HTMLButtonElement).click());
    expect([prefixInput.value, addressInput.value, protocolSelect.value]).toEqual(["openai", "https://api.openai.com/v1", "openai-standard"]);
    // 选择已添加的预设不能绕过前缀唯一性校验，保存按钮随之禁用。
    expect(detail.textContent).toContain("来源前缀已存在：openai");
    expect((container.querySelector(".modal-foot button.primary") as HTMLButtonElement).disabled).toBe(true);

    expect(save).not.toHaveBeenCalled();
    expect(testSource).not.toHaveBeenCalled();
    expect(clearApiKey).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(writeSettings).not.toHaveBeenCalled();
    expect(writeCache).not.toHaveBeenCalled();
    expect(writeKey).not.toHaveBeenCalled();
  });

  it("返回列表丢弃未保存的预设草稿且不提交；内置 lzxsvn 没有删除入口，停用只改草稿", async () => {
    const save = vi.fn(async () => null);
    const settings = {
      loaded: true, file: "ok" as const, fileProblem: null,
      settings: { ...DEFAULT_SETTINGS, model_sources: [TEAM_READY] },
      sources: [{ source: TEAM_READY, keyConfigured: true, discovery: { source: "live" as const, ids: ["qwen-image-3.0-pro"], fetchedAt: "2026-12-27T00:00:00Z" } }],
      cache: { version: 2 as const, sources: {} }, anyApiKeyConfigured: true,
      save, testSource: vi.fn(async () => ({ ok: true as const, count: 0 })), clearApiKey: vi.fn(async () => null), setTheme: vi.fn(),
    };
    await show(createElement(SettingsPanel, { settings: settings as never, onClose: vi.fn() }));
    const row = container.querySelector(".source-overview-row") as HTMLElement;
    expect(buttonIn(row, "删除来源")).toBeUndefined();
    await act(async () => buttonIn(container, "添加模型来源").click());
    const detail = container.querySelector('.source-detail[data-source-prefix="new"]') as HTMLElement;
    await act(async () => buttonIn(detail, "OpenAI 兼容").click());
    await act(async () => buttonIn(detail, "返回列表").click());
    expect(container.querySelectorAll(".source-overview-row")).toHaveLength(1);
    expect(container.querySelector(".source-detail")).toBeNull();
    expect((document.activeElement as HTMLElement | null)?.textContent).toContain("添加模型来源");
    expect(save).not.toHaveBeenCalled();

    const overviewRow = container.querySelector(".source-overview-row") as HTMLElement;
    await act(async () => buttonIn(overviewRow, "停用").click());
    const pendingRow = container.querySelector(".source-overview-row") as HTMLElement;
    // 只改启停草稿：总览仍展示已保存的当前资格，任务候选不变，并明确标记待保存。
    expect(pendingRow.textContent).toContain("已停用（待保存）");
    expect(pendingRow.textContent).toContain("匹配 1 个 · 当前可选 1 个");
    expect(pendingRow.textContent).not.toContain("当前可选 0 个");
    expect(availableSourceModels(BUILTIN_TABLE, settings.sources).map((item) => item.id)).toEqual(["lzxsvn/qwen-image-3.0-pro"]);
    expect(save).not.toHaveBeenCalled();

    // 总览的待保存启停不能被“进入详情直接返回”静默重置；详情内新改动才随返回撤销。
    await act(async () => buttonIn(pendingRow, "编辑").click());
    const pendingDetail = container.querySelector('.source-detail[data-source-prefix="lzxsvn"]') as HTMLElement;
    expect(pendingDetail.querySelector(".source-detail-head")?.textContent).toContain("已停用（待保存）");
    await act(async () => buttonIn(pendingDetail, "启用").click());
    expect(pendingDetail.querySelector(".source-detail-head")?.textContent).toContain("已启用");
    expect(pendingDetail.querySelector(".source-detail-head")?.textContent).not.toContain("待保存");
    await act(async () => buttonIn(pendingDetail, "返回列表").click());
    const restoredRow = container.querySelector('.source-overview-row[data-source-prefix="lzxsvn"]') as HTMLElement;
    expect(restoredRow.textContent).toContain("已停用（待保存）");
    expect(restoredRow.textContent).toContain("匹配 1 个 · 当前可选 1 个");
    expect(save).not.toHaveBeenCalled();
  });

  it("单来源详情按统一投影展示停用与缺钥的不可选状态；编辑已有来源后返回列表丢弃未保存修改并归还焦点", async () => {
    const disabledSource: ModelSource = { prefix: "off", base_url: "https://off.example/v1", protocol: "openai-compatible", enabled: false };
    const noKeySource: ModelSource = { prefix: "nokey", base_url: "https://nokey.example/v1", protocol: "openai-compatible", enabled: true };
    const settings = {
      loaded: true, file: "ok" as const, fileProblem: null,
      settings: { ...DEFAULT_SETTINGS, model_sources: [TEAM_READY, disabledSource, noKeySource] },
      sources: [
        { source: TEAM_READY, keyConfigured: true, discovery: { source: "live" as const, ids: ["qwen-image-3.0-pro"], fetchedAt: "2026-12-27T00:00:00Z" } },
        { source: disabledSource, keyConfigured: true, discovery: { source: "live" as const, ids: ["qwen-image-3.0-pro", "unknown-upstream"], fetchedAt: "2026-12-27T00:00:00Z" } },
        { source: noKeySource, keyConfigured: false, discovery: { source: "cached" as const, ids: ["qwen-image-3.0-pro"], fetchedAt: "2026-12-27T00:00:00Z" } },
      ],
      cache: { version: 2 as const, sources: {} }, anyApiKeyConfigured: true,
      save: vi.fn(async () => null), testSource: vi.fn(async () => ({ ok: true as const, count: 0 })), clearApiKey: vi.fn(async () => null), setTheme: vi.fn(),
    };
    await show(createElement(SettingsPanel, { settings: settings as never, onClose: vi.fn() }));

    const offRow = container.querySelector('.source-overview-row[data-source-prefix="off"]') as HTMLElement;
    expect(offRow.textContent).toContain("自带来源 · off");
    await act(async () => buttonIn(offRow, "编辑").click());
    const offDetail = container.querySelector('.source-detail[data-source-prefix="off"]') as HTMLElement;
    expect(offDetail.textContent).toContain("上游返回 2 个 · 命中能力表 1 个 · 当前可选 0 个");
    expect(offDetail.querySelector(".source-model-list")?.textContent).toContain("已停用，不可选");
    expect(offDetail.querySelector(".source-model-list")?.textContent).not.toContain("unknown-upstream");
    // 修改地址后返回列表：不提交且放弃未保存改动，焦点回到该来源行。
    const addressInput = offDetail.querySelector('input[aria-label="基础地址"]') as HTMLInputElement;
    await setInputValue(addressInput, "https://changed.example/v1");
    await act(async () => buttonIn(offDetail, "返回列表").click());
    const offRowAfter = container.querySelector('.source-overview-row[data-source-prefix="off"]') as HTMLElement;
    expect(offRowAfter.contains(document.activeElement)).toBe(true);
    await act(async () => buttonIn(offRowAfter, "编辑").click());
    expect((container.querySelector('input[aria-label="基础地址"]') as HTMLInputElement).value).toBe("https://off.example/v1");
    await act(async () => buttonIn(container, "返回列表").click());

    const noKeyRow = container.querySelector('.source-overview-row[data-source-prefix="nokey"]') as HTMLElement;
    await act(async () => buttonIn(noKeyRow, "编辑").click());
    const noKeyDetail = container.querySelector('.source-detail[data-source-prefix="nokey"]') as HTMLElement;
    expect(noKeyDetail.textContent).toContain("上游返回 1 个 · 命中能力表 1 个 · 当前可选 0 个");
    expect(noKeyDetail.querySelector(".source-model-list")?.textContent).toContain("未配置密钥，不可选");
    await act(async () => buttonIn(noKeyDetail, "删除来源").click());
    expect(container.querySelector('.source-overview-row[data-source-prefix="nokey"]')).toBeNull();
    expect(settings.save).not.toHaveBeenCalled();
  });

  it("切换不同来源标识的预设会清除旧草稿密钥，新来源的测连与保存都不会使用旧值", async () => {
    const save = vi.fn(async (_next: Settings, _changes: unknown[]) => null as string | null);
    const testSource = vi.fn(async () => ({ ok: true as const, count: 0 }));
    const settings = {
      loaded: true, file: "ok" as const, fileProblem: null,
      settings: { ...DEFAULT_SETTINGS, model_sources: [TEAM_READY] },
      sources: [{ source: TEAM_READY, keyConfigured: true, discovery: { source: "live" as const, ids: ["qwen-image-3.0-pro"], fetchedAt: "2026-12-27T00:00:00Z" } }],
      cache: { version: 2 as const, sources: {} }, anyApiKeyConfigured: true,
      save, testSource, clearApiKey: vi.fn(async () => null), setTheme: vi.fn(),
    };
    await show(createElement(SettingsPanel, { settings: settings as never, onClose: vi.fn() }));
    await act(async () => buttonIn(container, "添加模型来源").click());
    const detail = () => container.querySelector('.source-detail[data-source-prefix="new"]') as HTMLElement;
    const keyInput = () => detail().querySelector('input[aria-label="API 密钥"]') as HTMLInputElement;
    await setInputValue(keyInput(), "sk-stale-draft");
    // 选择来源标识（前缀/地址/协议）不同的预设：旧草稿密钥立即清空。
    await act(async () => buttonIn(detail(), "OpenAI 兼容").click());
    expect(keyInput().value).toBe("");
    await setInputValue(keyInput(), "sk-new-source-only");
    const testBtn = buttonIn(detail(), "测试连接并刷新模型");
    await act(async () => testBtn.click());
    expect(testSource).toHaveBeenCalledTimes(1);
    expect(testSource).toHaveBeenCalledWith(
      { prefix: "custom", base_url: "https://api.openai.com/v1", protocol: "openai-compatible", enabled: true },
      "sk-new-source-only",
    );
    expect(JSON.stringify(testSource.mock.calls)).not.toContain("sk-stale-draft");
    // 保存时同样只提交新密钥，不提交换预设前的旧草稿密钥。
    await act(async () => (container.querySelector(".modal-foot button.primary") as HTMLButtonElement).click());
    expect(save).toHaveBeenCalledTimes(1);
    expect(save.mock.calls[0]![1]).toEqual([{ prefix: "custom", action: "replace", key: "sk-new-source-only" }]);
    expect(JSON.stringify(save.mock.calls)).not.toContain("sk-stale-draft");
  });

  it("未保存的协议族草稿不改变已保存的当前可选数，任务候选仍与保存态一致", async () => {
    const source: ModelSource = { ...OPENAI, protocol: "openai-compatible", enabled: true };
    const settings = {
      loaded: true, file: "ok" as const, fileProblem: null,
      settings: { ...DEFAULT_SETTINGS, model_sources: [TEAM_READY, source] },
      sources: [{ source, keyConfigured: true, discovery: { source: "live" as const, ids: ["qwen-image-3.0-pro"], fetchedAt: "2026-12-27T00:00:00Z" } }],
      cache: { version: 2 as const, sources: {} }, anyApiKeyConfigured: true,
      save: vi.fn(async () => null), testSource: vi.fn(async () => ({ ok: true as const, count: 0 })), clearApiKey: vi.fn(async () => null), setTheme: vi.fn(),
    };
    await show(createElement(SettingsPanel, { settings: settings as never, onClose: vi.fn() }));
    const row = container.querySelector('.source-overview-row[data-source-prefix="openai"]') as HTMLElement;
    expect(row.textContent).toContain("匹配 1 个 · 当前可选 1 个");
    expect(availableSourceModels(BUILTIN_TABLE, settings.sources).map((item) => item.id)).toEqual(["openai/qwen-image-3.0-pro"]);
    await act(async () => buttonIn(row, "编辑").click());
    const detail = container.querySelector('.source-detail[data-source-prefix="openai"]') as HTMLElement;
    const protocol = detail.querySelector('select[aria-label="协议族"]') as HTMLSelectElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(protocol, "openai-standard");
      protocol.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(protocol.value).toBe("openai-standard");
    // 草稿切到严格协议后 Qwen 在该协议下不匹配，但保存态仍是兼容协议：当前可选和任务候选都不能提前变化。
    expect(detail.textContent).toContain("上游返回 1 个 · 命中能力表 1 个 · 当前可选 1 个");
    expect(detail.querySelector(".source-model-list")?.textContent).toContain("可选");
    expect(availableSourceModels(BUILTIN_TABLE, settings.sources).map((item) => item.id)).toEqual(["openai/qwen-image-3.0-pro"]);
    expect(settings.save).not.toHaveBeenCalled();
  });
});

describe("#344 静态来源预设判定", () => {
  it("只有前缀、地址和协议族均匹配预设才标为已添加；仅改地址或仅改协议、或前缀占用都不算已添加", () => {
    const official = SOURCE_PRESETS.find((preset) => preset.id === "openai")!;
    const matching = { ...OPENAI, prefix: "openai", base_url: official.baseUrl, protocol: "openai-standard" as const };
    expect(sourcePresetAdded(official, [matching])).toBe(true);
    // 只改地址，协议仍匹配。
    expect(sourcePresetAdded(official, [{ ...matching, base_url: "https://relay.example/v1" }])).toBe(false);
    // 只改协议，地址仍匹配。
    expect(sourcePresetAdded(official, [{ ...matching, protocol: "openai-compatible" }])).toBe(false);
    // 前缀相同但地址和协议都不同：前缀占用不算已添加。
    expect(sourcePresetAdded(official, [{ ...matching, base_url: "https://relay.example/v1", protocol: "openai-compatible" }])).toBe(false);
  });
});
