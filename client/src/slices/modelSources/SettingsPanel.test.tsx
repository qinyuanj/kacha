// @vitest-environment jsdom
// 模型来源切片高级设置弹窗交互主 owner：ModelSourcesProvider + 同形内存端口驱动。
// 来源加载/保存/刷新/并发事务的控制器契约由 controller.test.ts 独占；这里只守弹窗交互与插槽装配。
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_TABLE } from "../../core/capabilities";
import {
  DEFAULT_SETTINGS,
  availableSourceModels,
  emptyModelsCaches,
  serializeModelsCaches,
  serializeSettings,
  withSourceCache,
  type ModelSource,
  type Settings,
} from "../../core/settings";
import { ModelSourcesController } from "./controller";
import { ModelSourcesProvider } from "./context";
import { SettingsPanel, type SettingsPanelProps } from "./SettingsPanel";
import { sourceDraftView, sourcesDraftValid, type SourceDraft } from "./settingsPanelView";
import { SOURCE_PRESETS, sourcePresetAdded } from "./modelSourcePresets";
import { createModelSourcesViewFixture } from "./testing/modelSourcesViewFixture";
import { createFakeModelSourcesPort, type FakeProbeOutcome } from "./testing/fakeModelSourcesPort";
import type { DiscoveryProbeInput } from "./ports";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const OPENAI: ModelSource = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" };
const TEAM: ModelSource = { prefix: "lzxsvn", base_url: DEFAULT_SETTINGS.model_sources[0].base_url, protocol: "openai-compatible" };
const TEAM_READY: ModelSource = { ...TEAM, enabled: true };
const QWEN = "qwen-image-3.0-pro";
const GPT = "gpt-image-2.6-sunburst";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

const buttonIn = (scope: ParentNode, text: string) => [...scope.querySelectorAll("button")].find((button) => button.textContent?.includes(text)) as HTMLButtonElement;
const setInputValue = async (el: HTMLInputElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
});
const setSelectValue = async (el: HTMLSelectElement, value: string) => act(async () => {
  Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(el, value);
  el.dispatchEvent(new Event("change", { bubbles: true }));
});

async function renderPanel(controller: ModelSourcesController, props: Partial<SettingsPanelProps> = {}) {
  const onClose = props.onClose ?? vi.fn();
  await act(async () => root.render(createElement(ModelSourcesProvider, {
    controller, table: BUILTIN_TABLE,
    children: createElement(SettingsPanel, { onClose, ...props }),
  })));
  return onClose;
}

const tick = () => new Promise<void>((resolve) => { setTimeout(resolve, 10); });

async function manualController(input: {
  sources: ModelSource[];
  probes: readonly FakeProbeOutcome[];
  configured?: readonly string[];
  settingsText?: string | null;
}) {
  const settingsText = input.settingsText === undefined
    ? serializeSettings({ ...DEFAULT_SETTINGS, model_sources: [...input.sources] })
    : input.settingsText;
  const fake = createFakeModelSourcesPort({
    settingsText,
    configuredSources: input.configured ?? input.sources.filter((source) => source.enabled !== false).map((source) => source.prefix),
    now: () => new Date("2026-12-27T00:00:00Z"),
  });
  for (const outcome of input.probes) fake.queueProbe(outcome);
  const controller = new ModelSourcesController(fake.port);
  await controller.start();
  await tick();
  return { fake, controller };
}

describe("#344 紧凑总览、静态预设目录与单来源详情", () => {
  const OFFICIAL_READY: ModelSource = { ...OPENAI, protocol: "openai-standard", enabled: true };

  it("多来源默认只显示紧凑总览；新增进入单来源详情，搜索预设只预填可修改草稿，不写设置、不联网、不写密钥且标记已添加", async () => {
    const fixture = await createModelSourcesViewFixture({
      sources: [TEAM_READY, OFFICIAL_READY],
      discovered: { lzxsvn: [QWEN] },
    });
    const settingsBefore = fixture.settingsText();
    const cacheBefore = fixture.cacheText();
    const probesBefore = fixture.probeLog().length;
    await renderPanel(fixture.controller);

    // 总览：两条来源同时存在，只有紧凑行，没有任何完整字段或密钥输入。
    expect(container.querySelectorAll(".source-overview-row")).toHaveLength(2);
    expect(container.querySelectorAll(".source-detail")).toHaveLength(0);
    expect(container.querySelector('input[aria-label="基础地址"]')).toBeNull();
    expect(container.querySelector('input[aria-label="API 密钥"]')).toBeNull();
    const teamRow = container.querySelector('[data-source-prefix="lzxsvn"]') as HTMLElement;
    expect(teamRow.textContent).toContain("团队网关（内置）");
    expect(teamRow.textContent).toContain("离线 · 使用同址缓存");
    expect(teamRow.textContent).toContain("匹配 1 个 · 当前可选 1 个");
    const officialRow = container.querySelector('[data-source-prefix="openai"]') as HTMLElement;
    expect(officialRow.textContent).toContain("OpenAI 官方");
    expect(officialRow.textContent).toContain("连接失败");
    expect(officialRow.textContent).toContain("匹配 0 个 · 当前可选 0 个");

    await act(async () => buttonIn(container, "添加模型来源").click());
    const detail = () => container.querySelector('.source-detail[data-source-prefix="new"]') as HTMLElement;
    expect(detail()).toBeTruthy();
    expect(container.querySelectorAll(".source-detail")).toHaveLength(1);
    expect(container.querySelectorAll(".source-overview-row")).toHaveLength(0);
    expect(document.activeElement).toBe(detail().querySelector('input[aria-label="搜索预设"]'));
    expect(detail().querySelectorAll(".source-preset-item")).toHaveLength(2);
    const officialPreset = [...detail().querySelectorAll(".source-preset-item")].find((item) => item.textContent?.includes("OpenAI 官方")) as HTMLButtonElement;
    expect(officialPreset.textContent).toContain("已添加");
    const compatiblePreset = [...detail().querySelectorAll(".source-preset-item")].find((item) => item.textContent?.includes("OpenAI 兼容")) as HTMLButtonElement;
    expect(compatiblePreset.textContent).not.toContain("已添加");

    const search = detail().querySelector('input[aria-label="搜索预设"]') as HTMLInputElement;
    await setInputValue(search, "兼容");
    expect(detail().querySelectorAll(".source-preset-item")).toHaveLength(1);
    expect(detail().querySelector(".source-preset-item")?.textContent).toContain("OpenAI 兼容");
    await act(async () => (detail().querySelector(".source-preset-item") as HTMLButtonElement).click());
    const prefixInput = () => detail().querySelector('input[aria-label="来源前缀"]') as HTMLInputElement;
    const addressInput = () => detail().querySelector('input[aria-label="基础地址"]') as HTMLInputElement;
    const protocolSelect = () => detail().querySelector('select[aria-label="协议族"]') as HTMLSelectElement;
    const keyInput = () => detail().querySelector('input[aria-label="API 密钥"]') as HTMLInputElement;
    expect([prefixInput().value, addressInput().value, protocolSelect().value]).toEqual(["custom", "https://api.openai.com/v1", "openai-compatible"]);
    expect([prefixInput().disabled, addressInput().disabled, protocolSelect().disabled, keyInput().disabled]).toEqual([false, false, false, false]);
    expect(keyInput().value).toBe("");
    // 预填仍可修改，且改地址不会偷偷把用户选的兼容协议族改成别的协议。
    await setInputValue(prefixInput(), "relay");
    await setInputValue(addressInput(), "https://api.openai.com/v1/");
    expect(protocolSelect().value).toBe("openai-compatible");
    await setInputValue(addressInput(), "https://relay.example/v1");
    expect(protocolSelect().value).toBe("openai-compatible");
    expect(detail().textContent).not.toContain("来源前缀已存在");

    // 自定义入口回到空白表单。
    await act(async () => buttonIn(detail(), "自定义（空白）").click());
    expect([prefixInput().value, addressInput().value, protocolSelect().value]).toEqual(["", "", "openai-compatible"]);
    expect(keyInput().value).toBe("");
    await setInputValue(search, "官方");
    expect(detail().querySelectorAll(".source-preset-item")).toHaveLength(1);
    await act(async () => (detail().querySelector(".source-preset-item") as HTMLButtonElement).click());
    expect([prefixInput().value, addressInput().value, protocolSelect().value]).toEqual(["openai", "https://api.openai.com/v1", "openai-standard"]);
    // 选择已添加的预设不能绕过前缀唯一性校验，保存按钮随之禁用。
    expect(detail().textContent).toContain("来源前缀已存在：openai");
    expect((container.querySelector(".modal-foot button.primary") as HTMLButtonElement).disabled).toBe(true);

    expect(fixture.settingsText()).toBe(settingsBefore);
    expect(fixture.cacheText()).toBe(cacheBefore);
    expect(fixture.probeLog()).toHaveLength(probesBefore);
  });

  it("返回列表丢弃未保存的预设草稿且不提交；内置 lzxsvn 没有删除入口，停用只改草稿", async () => {
    const fixture = await createModelSourcesViewFixture({ sources: [TEAM_READY], discovered: { lzxsvn: [QWEN] } });
    const settingsBefore = fixture.settingsText();
    await renderPanel(fixture.controller);
    const row = container.querySelector(".source-overview-row") as HTMLElement;
    expect(buttonIn(row, "删除来源")).toBeUndefined();
    await act(async () => buttonIn(container, "添加模型来源").click());
    const detail = container.querySelector('.source-detail[data-source-prefix="new"]') as HTMLElement;
    await act(async () => buttonIn(detail, "OpenAI 兼容").click());
    await act(async () => buttonIn(detail, "返回列表").click());
    expect(container.querySelectorAll(".source-overview-row")).toHaveLength(1);
    expect(container.querySelector(".source-detail")).toBeNull();
    expect((document.activeElement as HTMLElement | null)?.textContent).toContain("添加模型来源");
    expect(fixture.settingsText()).toBe(settingsBefore);

    const overviewRow = container.querySelector(".source-overview-row") as HTMLElement;
    await act(async () => buttonIn(overviewRow, "停用").click());
    const pendingRow = container.querySelector(".source-overview-row") as HTMLElement;
    // 只改启停草稿：总览仍展示已保存的当前资格，任务候选不变，并明确标记待保存。
    expect(pendingRow.textContent).toContain("已停用（待保存）");
    expect(pendingRow.textContent).toContain("匹配 1 个 · 当前可选 1 个");
    expect(pendingRow.textContent).not.toContain("当前可选 0 个");
    expect(availableSourceModels(BUILTIN_TABLE, fixture.controller.getSnapshot().sources).map((item) => item.id)).toEqual([`lzxsvn/${QWEN}`]);
    expect(fixture.settingsText()).toBe(settingsBefore);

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
    expect(fixture.settingsText()).toBe(settingsBefore);
  });

  it("单来源详情按统一投影展示停用与缺钥的不可选状态；编辑已有来源后返回列表丢弃未保存修改并归还焦点", async () => {
    const disabledSource: ModelSource = { prefix: "off", base_url: "https://off.example/v1", protocol: "openai-compatible", enabled: false };
    const noKeySource: ModelSource = { prefix: "nokey", base_url: "https://nokey.example/v1", protocol: "openai-compatible", enabled: true };
    const fixture = await createModelSourcesViewFixture({
      sources: [TEAM_READY, disabledSource, noKeySource],
      discovered: { lzxsvn: [QWEN], off: [QWEN, "unknown-upstream"], nokey: [QWEN] },
      unconfigured: ["nokey"],
    });
    const settingsBefore = fixture.settingsText();
    await renderPanel(fixture.controller);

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
    expect(fixture.settingsText()).toBe(settingsBefore);
  });

  it("切换不同来源标识的预设会清除旧草稿密钥，新来源的测连与保存都不会使用旧值", async () => {
    const fixture = await createModelSourcesViewFixture({ sources: [TEAM_READY], discovered: { lzxsvn: [QWEN] } });
    const observed: DiscoveryProbeInput[] = [];
    const commits: Parameters<typeof fixture.port.vault.commit>[0][] = [];
    const originalProbe = fixture.port.discoveryProbe.probeModels;
    const originalCommit = fixture.port.vault.commit;
    fixture.port.discoveryProbe.probeModels = async (input) => { observed.push(input); return originalProbe(input); };
    fixture.port.vault.commit = async (request) => { commits.push(request); return originalCommit(request); };
    const onClose = await renderPanel(fixture.controller);
    await act(async () => buttonIn(container, "添加模型来源").click());
    const detail = () => container.querySelector('.source-detail[data-source-prefix="new"]') as HTMLElement;
    const keyInput = () => detail().querySelector('input[aria-label="API 密钥"]') as HTMLInputElement;
    await setInputValue(keyInput(), "sk-stale-draft");
    // 选择来源标识（前缀/地址/协议）不同的预设：旧草稿密钥立即清空。
    await act(async () => buttonIn(detail(), "OpenAI 兼容").click());
    expect(keyInput().value).toBe("");
    await setInputValue(keyInput(), "sk-new-source-only");
    fixture.queueProbe({ ok: true, ids: [] });
    const testBtn = buttonIn(detail(), "测试连接并刷新模型");
    await act(async () => testBtn.click());
    await vi.waitFor(() => expect(observed).toHaveLength(1));
    expect(observed[0]).toEqual({ kind: "draft-key", prefix: "custom", baseUrl: "https://api.openai.com/v1", draftApiKey: "sk-new-source-only" });
    fixture.queueProbe({ ok: true, ids: [] });
    await act(async () => (container.querySelector(".modal-foot button.primary") as HTMLButtonElement).click());
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    const committed = commits.filter((request) => request.writeSettings);
    expect(committed).toHaveLength(1);
    expect(committed[0]!.changes).toEqual([{ prefix: "custom", action: "replace", key: "sk-new-source-only" }]);
    expect(JSON.stringify(committed)).not.toContain("sk-stale-draft");
    expect((JSON.parse(fixture.settingsText() ?? "{}") as Settings).model_sources.some((item) => item.prefix === "custom")).toBe(true);
  });

  it("未保存的协议族草稿不改变已保存的当前可选数，任务候选仍与保存态一致", async () => {
    const source: ModelSource = { ...OPENAI, enabled: true };
    const fixture = await createModelSourcesViewFixture({ sources: [TEAM_READY, source], discovered: { lzxsvn: [QWEN], openai: [QWEN] } });
    const settingsBefore = fixture.settingsText();
    await renderPanel(fixture.controller);
    const row = container.querySelector('.source-overview-row[data-source-prefix="openai"]') as HTMLElement;
    expect(row.textContent).toContain("匹配 1 个 · 当前可选 1 个");
    expect(availableSourceModels(BUILTIN_TABLE, fixture.controller.getSnapshot().sources).map((item) => item.id)).toEqual([`lzxsvn/${QWEN}`, `openai/${QWEN}`]);
    await act(async () => buttonIn(row, "编辑").click());
    const detail = container.querySelector('.source-detail[data-source-prefix="openai"]') as HTMLElement;
    const protocol = detail.querySelector('select[aria-label="协议族"]') as HTMLSelectElement;
    await setSelectValue(protocol, "openai-standard");
    expect(protocol.value).toBe("openai-standard");
    // 草稿切到严格协议后 Qwen 在该协议下不匹配，但保存态仍是兼容协议：当前可选和任务候选都不能提前变化。
    expect(detail.textContent).toContain("上游返回 1 个 · 命中能力表 1 个 · 当前可选 1 个");
    expect(detail.querySelector(".source-model-list")?.textContent).toContain("可选");
    expect(availableSourceModels(BUILTIN_TABLE, fixture.controller.getSnapshot().sources).map((item) => item.id)).toEqual([`lzxsvn/${QWEN}`, `openai/${QWEN}`]);
    expect(fixture.settingsText()).toBe(settingsBefore);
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

describe("#344 静态来源预设判定", () => {
  it("只有前缀、地址和协议族均匹配预设才标为已添加；仅改地址或仅改协议、或前缀占用都不算已添加", () => {
    const official = SOURCE_PRESETS.find((preset) => preset.id === "openai")!;
    const matching = { ...OPENAI, prefix: "openai", base_url: official.baseUrl, protocol: "openai-standard" as const };
    expect(sourcePresetAdded(official, [matching])).toBe(true);
    expect(sourcePresetAdded(official, [{ ...matching, base_url: "https://relay.example/v1" }])).toBe(false);
    expect(sourcePresetAdded(official, [{ ...matching, protocol: "openai-compatible" }])).toBe(false);
    expect(sourcePresetAdded(official, [{ ...matching, base_url: "https://relay.example/v1", protocol: "openai-compatible" }])).toBe(false);
  });
});
describe("高级设置来源管理纵切交互", () => {
  it("草稿测连只留在面板且不写正式缓存，保存时原子提交协议族与密钥并用正式凭据刷新", async () => {
    const { fake, controller } = await manualController({
      sources: [TEAM_READY],
      probes: [{ ok: true, ids: [] }],
      configured: ["lzxsvn"],
    });
    const observed: DiscoveryProbeInput[] = [];
    const originalProbe = fake.port.discoveryProbe.probeModels;
    fake.port.discoveryProbe.probeModels = async (input) => { observed.push(input); return originalProbe(input); };
    const cacheBefore = fake.cacheText();
    const onClose = await renderPanel(controller);
    await act(async () => buttonIn(container, "添加模型来源").click());
    const card = container.querySelector('.source-detail[data-source-prefix="new"]') as HTMLElement;
    const prefixInput = card.querySelector('input[aria-label="来源前缀"]') as HTMLInputElement;
    const addressInput = card.querySelector('input[aria-label="基础地址"]') as HTMLInputElement;
    const protocolSelect = card.querySelector('select[aria-label="协议族"]') as HTMLSelectElement;
    const keyInput = card.querySelector('input[aria-label="API 密钥"]') as HTMLInputElement;
    expect(keyInput.type).toBe("password");
    expect(protocolSelect.value).toBe("openai-compatible");
    await setInputValue(prefixInput, "openai");
    await setInputValue(addressInput, "https://api.openai.com/v1");
    // 未手动触碰协议族时，官方端点自动识别为 openai-standard。
    expect(protocolSelect.value).toBe("openai-standard");
    const testBtn = () => buttonIn(card, "测试连接并刷新模型");
    expect(testBtn().disabled).toBe(true);
    await setInputValue(keyInput, "sk-draft-secret");
    expect(testBtn().disabled).toBe(false);
    fake.queueProbe({ ok: true, ids: [GPT, QWEN] });
    await act(async () => testBtn().click());
    await vi.waitFor(() => expect(container.textContent).toContain("连接成功，上游返回 2 个模型"));
    expect(container.textContent).toContain("本次测试匹配（仅本次会话）");
    const previewSummary = container.querySelector(".source-model-details .source-model-summary")?.textContent ?? "";
    expect(previewSummary).toContain("上游返回 2 个 · 命中能力表 1 个");
    expect(previewSummary).not.toContain("当前可选");
    expect(container.querySelector(".source-model-list")?.textContent).toContain("仅匹配，不代表可选");
    const previewIds = [...container.querySelectorAll(".source-model-list code")].map((node) => node.textContent);
    expect(previewIds).toEqual([GPT]);
    expect(availableSourceModels(BUILTIN_TABLE, controller.getSnapshot().sources).map((item) => item.id)).not.toContain(`openai/${GPT}`);
    expect(observed.at(-1)).toEqual({ kind: "draft-key", prefix: "openai", baseUrl: "https://api.openai.com/v1", draftApiKey: "sk-draft-secret" });
    expect(fake.cacheText()).toBe(cacheBefore);
    expect(fake.settingsText()).not.toContain("sk-draft-secret");

    fake.queueProbe({ ok: true, ids: [GPT] });
    await act(async () => (container.querySelector(".modal-foot button.primary") as HTMLButtonElement).click());
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    const saved = JSON.parse(fake.settingsText() ?? "{}") as Settings;
    expect(saved.model_sources).toEqual([
      { prefix: "lzxsvn", base_url: TEAM.base_url, protocol: "openai-compatible", enabled: true },
      { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-standard", enabled: true },
    ]);
    expect(fake.settingsText()).not.toContain("sk-draft-secret");
    expect((await fake.port.vault.credentialFacts(["openai"])).openai.configured).toBe(true);
    await vi.waitFor(() => expect(observed.at(-1)).toEqual({ kind: "stored-credential", prefix: "openai" }));
    await vi.waitFor(() => expect(fake.cacheText() ?? "").toContain(GPT));
    expect(fake.cacheText()).not.toContain("sk-draft-secret");
    await vi.waitFor(() => expect(availableSourceModels(BUILTIN_TABLE, controller.getSnapshot().sources).map((item) => item.id)).toContain(`openai/${GPT}`));
  });

  it("草稿密钥测连进行中关闭面板不保存，结果不写缓存也不改变正式模型准入", async () => {
    const OPENAI_READY: ModelSource = { ...OPENAI, enabled: true };
    const fake = createFakeModelSourcesPort({
      settingsText: serializeSettings({ ...DEFAULT_SETTINGS, model_sources: [TEAM_READY, OPENAI_READY] }),
      configuredSources: ["lzxsvn", "openai"],
      now: () => new Date("2026-12-27T00:00:00Z"),
    });
    let cache = emptyModelsCaches();
    cache = withSourceCache(cache, OPENAI_READY, { base_url: OPENAI_READY.base_url, fetched_at: "2026-12-26T00:00:00Z", model_ids: [GPT] });
    fake.seedCache(serializeModelsCaches(cache));
    fake.queueProbe({ ok: true, ids: [QWEN] });
    fake.queueProbe({ ok: true, ids: [GPT] });
    let releaseDraft: (() => void) | undefined;
    const originalProbe = fake.port.discoveryProbe.probeModels;
    fake.port.discoveryProbe.probeModels = async (input) => {
      if (input.kind === "draft-key") await new Promise<void>((resolve) => { releaseDraft = resolve; });
      return originalProbe(input);
    };
    const controller = new ModelSourcesController(fake.port);
    await controller.start();
    await tick();
    const cacheBefore = fake.cacheText();
    const settingsBefore = fake.settingsText();
    const onClose = await renderPanel(controller);
    await vi.waitFor(() => expect(controller.getSnapshot().sources.find((state) => state.source.prefix === "openai")?.discovery.source).toBe("live"));
    const openaiRow = container.querySelector('[data-source-prefix="openai"]') as HTMLElement;
    await act(async () => buttonIn(openaiRow, "编辑").click());
    const openaiCard = container.querySelector('.source-detail[data-source-prefix="openai"]') as HTMLElement;
    const keyInput = openaiCard.querySelector('input[aria-label="API 密钥"]') as HTMLInputElement;
    await setInputValue(keyInput, "sk-unsaved-draft");
    fake.queueProbe({ ok: true, ids: [GPT, QWEN] });
    await act(async () => buttonIn(openaiCard, "测试连接并刷新模型").click());
    await vi.waitFor(() => expect(releaseDraft).toBeTypeOf("function"));
    expect(container.textContent).toContain("测试中…");
    const cancel = [...container.querySelectorAll(".modal-foot button")].find((b) => b.textContent === "取消") as HTMLButtonElement;
    await act(async () => cancel.click());
    expect(onClose).toHaveBeenCalled();
    await act(async () => { releaseDraft!(); });
    await act(async () => root.render(createElement("div")));
    await tick();
    const state = controller.getSnapshot().sources.find((entry) => entry.source.prefix === "openai");
    expect(state?.discovery).toMatchObject({ source: "live", ids: [GPT] });
    expect(availableSourceModels(BUILTIN_TABLE, controller.getSnapshot().sources).map((item) => item.id)).not.toContain(`openai/${QWEN}`);
    expect(fake.cacheText()).toBe(cacheBefore);
    expect(fake.settingsText()).toBe(settingsBefore);
  });

  it("已保存来源仅修改协议族或待保存启停变更后测连只作草稿预览，不写正式发现或缓存", async () => {
    const source: ModelSource = { ...OPENAI, enabled: true };
    const fixture = await createModelSourcesViewFixture({ sources: [TEAM_READY, source], discovered: { lzxsvn: [QWEN], openai: [GPT] } });
    const observed: DiscoveryProbeInput[] = [];
    const originalProbe = fixture.port.discoveryProbe.probeModels;
    fixture.port.discoveryProbe.probeModels = async (input) => { observed.push(input); return originalProbe(input); };
    await renderPanel(fixture.controller);
    const cacheBefore = fixture.cacheText();
    const settingsBefore = fixture.settingsText();
    await act(async () => buttonIn(container.querySelector('.source-overview-row[data-source-prefix="openai"]') as HTMLElement, "编辑").click());
    const detail = container.querySelector('.source-detail[data-source-prefix="openai"]') as HTMLElement;
    const protocol = detail.querySelector('select[aria-label="协议族"]') as HTMLSelectElement;
    await setSelectValue(protocol, "openai-standard");
    expect(protocol.value).toBe("openai-standard");
    fixture.queueProbe({ ok: true, ids: [GPT] });
    await act(async () => buttonIn(detail, "测试连接并刷新模型").click());
    await vi.waitFor(() => expect(container.textContent).toContain("本次测试匹配（仅本次会话）"));
    expect([...container.querySelectorAll(".source-model-list")].some((list) => list.textContent?.includes("仅匹配，不代表可选"))).toBe(true);
    expect(observed.at(-1)).toEqual({ kind: "stored-credential", prefix: "openai" });
    expect(fixture.cacheText()).toBe(cacheBefore);
    expect(fixture.controller.getSnapshot().sources.find((state) => state.source.prefix === "openai")).toMatchObject({ source: { protocol: "openai-compatible" }, discovery: { source: "cached", ids: [GPT] } });

    // 待保存的停用草稿：测连只更新面板预览，正式发现与任务候选仍基于已保存的启用态。
    await act(async () => buttonIn(detail, "停用").click());
    expect(detail.textContent).toContain("已停用（待保存）");
    fixture.queueProbe({ ok: true, ids: [GPT] });
    await act(async () => buttonIn(detail, "测试连接并刷新模型").click());
    await vi.waitFor(() => expect(container.textContent).toContain("本次测试匹配（仅本次会话）"));
    const previewDetails = [...container.querySelectorAll(".source-model-details")].at(-1)!;
    expect(previewDetails.querySelector(".source-model-list")?.textContent).toContain("已停用，不可选");
    expect(detail.querySelector(".source-model-details .source-model-list")?.textContent).toContain("可选");
    expect(fixture.cacheText()).toBe(cacheBefore);
    expect(fixture.settingsText()).toBe(settingsBefore);
    const saved = fixture.controller.getSnapshot().sources.find((state) => state.source.prefix === "openai");
    expect(saved).toMatchObject({ source: { enabled: true }, discovery: { source: "cached", ids: [GPT] } });
    expect(availableSourceModels(BUILTIN_TABLE, fixture.controller.getSnapshot().sources).map((item) => item.id)).toContain(`openai/${GPT}`);
  });

  it("坏设置文件只读保护：标题提示文件问题、保存与清钥在界面禁用、详情仍只显示密钥配置态", async () => {
    const corruptText = '{"format_version":1,"model_sources":"bad"}';
    const fake = createFakeModelSourcesPort({ settingsText: corruptText, configuredSources: ["lzxsvn"] });
    fake.queueProbe({ ok: true, ids: [QWEN] });
    const controller = new ModelSourcesController(fake.port);
    await controller.start();
    await tick();
    await renderPanel(controller, { version: "9.9.9" });
    expect(container.textContent).toContain("版本 9.9.9");
    expect(container.textContent).toContain("无法解析");
    const row = container.querySelector('.source-overview-row[data-source-prefix="lzxsvn"]') as HTMLElement;
    await act(async () => buttonIn(row, "编辑").click());
    const detail = container.querySelector('.source-detail[data-source-prefix="lzxsvn"]') as HTMLElement;
    const keyInput = detail.querySelector('input[aria-label="API 密钥"]') as HTMLInputElement;
    expect(keyInput.value).toBe("");
    expect(detail.textContent).toContain("已配置（受系统保护）");
    expect((container.querySelector(".modal-foot button.primary") as HTMLButtonElement).disabled).toBe(true);
    expect(buttonIn(detail, "清除密钥").disabled).toBe(true);
    expect(fake.settingsText()).toBe(corruptText);
  });

  it("非模型来源分区只通过具名插槽注入；并发上限随保存落盘", async () => {
    const { fake, controller } = await manualController({
      sources: [TEAM_READY],
      probes: [{ ok: true, ids: [] }],
      configured: ["lzxsvn"],
    });
    const onClose = await renderPanel(controller, {
      slots: {
        dataRoot: createElement("div", { "data-slot": "data-root" }, "数据根插槽内容"),
        diagnostics: createElement("div", { "data-slot": "diagnostics" }, "诊断插槽内容"),
        usage: createElement("div", { "data-slot": "usage" }, "用量插槽内容"),
      },
    });
    expect(container.querySelector('[data-slot="data-root"]')?.textContent).toBe("数据根插槽内容");
    expect(container.querySelector('[data-slot="diagnostics"]')?.textContent).toBe("诊断插槽内容");
    expect(container.querySelector('[data-slot="usage"]')?.textContent).toBe("用量插槽内容");
    const concurrency = container.querySelector(".settings-dialog input[type=\"number\"]") as HTMLInputElement;
    await setInputValue(concurrency, "7");
    await act(async () => (container.querySelector(".modal-foot button.primary") as HTMLButtonElement).click());
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(JSON.parse(fake.settingsText() ?? "{}").concurrency).toBe(7);
  });

  it("保存进行中禁用保存、取消与关闭，提交完成后才回调关闭", async () => {
    const { fake, controller } = await manualController({
      sources: [TEAM_READY],
      probes: [{ ok: true, ids: [] }],
      configured: ["lzxsvn"],
    });
    let releaseCommit!: () => void;
    const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve; });
    const originalCommit = fake.port.vault.commit;
    let gated = false;
    fake.port.vault.commit = async (request) => {
      if (request.writeSettings && !gated) { gated = true; await commitGate; }
      return originalCommit(request);
    };
    const onClose = await renderPanel(controller);
    await act(async () => {
      (container.querySelector(".modal-foot button.primary") as HTMLButtonElement).click();
      await Promise.resolve();
    });
    await vi.waitFor(() => expect(gated).toBe(true));
    expect((container.querySelector(".modal-foot button.primary") as HTMLButtonElement).disabled).toBe(true);
    const cancel = [...container.querySelectorAll(".modal-foot button")].find((b) => b.textContent === "取消") as HTMLButtonElement;
    expect(cancel.disabled).toBe(true);
    expect((container.querySelector('.settings-dialog button[aria-label="关闭"]') as HTMLButtonElement).disabled).toBe(true);
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
      const backdrop = container.querySelector(".modal-backdrop") as HTMLElement;
      backdrop.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    expect(onClose).not.toHaveBeenCalled();
    await act(async () => { releaseCommit(); });
    await vi.waitFor(() => expect(onClose).toHaveBeenCalledTimes(1));
  });

  it("未提供插槽时不渲染任何非模型来源分区", async () => {
    const fixture = await createModelSourcesViewFixture({ sources: [TEAM_READY], discovered: { lzxsvn: [QWEN] } });
    await renderPanel(fixture.controller);
    expect(container.textContent).not.toContain("导出诊断包");
    expect(container.textContent).not.toContain("存储用量");
    expect(container.querySelector('[data-slot]')).toBeNull();
  });
});
