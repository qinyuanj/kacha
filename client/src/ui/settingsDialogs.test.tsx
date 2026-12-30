// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, availableSourceModels, serializeModelsCaches, serializeSettings, type SettingsPorts } from "../core/settings";
import { BUILTIN_TABLE } from "../core/capabilities";
import type { Usage } from "../shell/port";
import { createFakePort, type FakePort } from "../shell/testing/fakePort";
import { DataRootSection } from "./DataRootSection";
import { diagnosticsMessageOf } from "./DiagnosticsSection";
import { SettingsPanel } from "./SettingsPanel";
import { AppOverlays } from "./appDialogs";
import { ShellProvider } from "./shell";
import { UsageLimitRow } from "./UsageLimitRow";
import { UsageRecycle } from "./UsageRecycle";
import { UsageSection } from "./UsageSection";
import { cacheAfterSave, connectionResultOf, fileProblemOf, initialSettingsState, loadedState, loadSettingsState, mergeSavedSources, saveProblemOf, setThemeState } from "./useSettingsOps";
import { useUsageLimit } from "./useUsageLimit";
import { emptySnapshot } from "../core/update";
import { UpdateToolbarControl } from "./UpdateToolbarControl";
import { useUpdateActions } from "./useUpdate";
import { useSettings } from "./useSettings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

const renderIn = (port: FakePort, el: ReturnType<typeof createElement>) =>
  act(async () => root.render(createElement(ShellProvider, { port, children: el })));

it("安装失败解除提交保护，可重试并打开可信手动下载页", async () => {
  const port = createFakePort();
  const install = vi.fn<() => Promise<void>>().mockRejectedValueOnce(new Error("替换失败")).mockResolvedValueOnce(undefined);
  port.update.install = install;
  const guard = vi.fn();
  const saveBoards = vi.fn(async () => undefined);
  const page = "http://lzxsvn:3000/qinyuanj/kacha-cd/releases/tag/v2.0.0";
  const snapshot = { ...emptySnapshot(), phase: "ready" as const, verified: true, installable: true, page_url: page };
  function Toolbar() {
    const actions = useUpdateActions({ queue: { pending: () => 0, setSubmissionGuard: guard }, saveBoards,
      saveUi: async () => undefined, unsavedChanges: () => false }, async () => undefined);
    return <UpdateToolbarControl {...actions} snapshot={snapshot} version="1.5.0" onOpenChangelog={() => undefined} />;
  }
  const button = (label: string) => [...container.querySelectorAll("button")].find((b) => b.textContent === label);
  await renderIn(port, <Toolbar />);
  expect(button("手动下载")).toBeUndefined();
  await act(async () => button("下载并安装")!.click());
  expect(guard).toHaveBeenLastCalledWith(null);
  expect(button("下载并安装")?.disabled).toBe(false);
  expect(button("手动下载")).toBeDefined();
  await act(async () => button("手动下载")!.click());
  expect(port.calls.openExternal).toEqual([page]);
  await act(async () => button("下载并安装")!.click());
  expect(install).toHaveBeenCalledTimes(2);
  expect(saveBoards).toHaveBeenCalledTimes(2);

  // 非 http(s) 地址不得渲染为可点击外链按钮。
  await renderIn(
    port,
    <UpdateToolbarControl
      snapshot={{ ...emptySnapshot(), phase: "error", error: "替换失败", page_url: "javascript:alert(1)" }}
      state={{ preparing: false, prepareError: "", installError: "替换失败" }}
      check={() => undefined}
      install={async () => ({ ok: false, reason: "err" })}
      version="1.5.0"
      onOpenChangelog={() => undefined}
    />,
  );
  expect(button("手动下载")).toBeUndefined();
});

const sampleUsage = (patch: Partial<Usage> = {}): Usage => ({
  total_bytes: 2048, boards_bytes: 1024, meta_bytes: 256, last_access: 1700000000,
  by_date: [{ date: "2026-01-01", bytes: 1024 }], unreferenced: [{ dir: "2026-01-01/t1", bytes: 1024, last_write: 1 }],
  unreadable_board: null, limit_bytes: 4096, limit_level: "warn", ...patch,
});

describe("设置、诊断、数据根与用量界面", () => {
  it("SettingsPanel 先渲染紧凑总览，进入单来源详情后只显示密钥状态、测试连接、清密钥、保存与诊断导出", async () => {
    const port = createFakePort({ diagnosticsOutcome: { kind: "saved", bytes: 42 } });
    port.usage.usage = async () => sampleUsage();
    const save = vi.fn(async () => null);
    const testSource = vi.fn(async () => ({ ok: true as const, count: 3 }));
    const clearApiKey = vi.fn(async () => null);
    const onClose = vi.fn();
    const settings = {
      loaded: true, file: "ok" as const, fileProblem: "warn", settings: DEFAULT_SETTINGS,
      sources: [
        { source: DEFAULT_SETTINGS.model_sources[0], keyConfigured: true, discovery: { source: "live" as const, ids: ["qwen-image-3.0-pro"], fetchedAt: "2026-12-26T00:00:00Z" } },
      ],
      cache: { version: 2, sources: {} }, anyApiKeyConfigured: true,
      save, testSource, clearApiKey, setTheme: vi.fn(),
    };
    const dataRoot = { guard: () => ({ pending: 0, packBusy: false, moving: false }), prepare: async () => undefined, finish: vi.fn(), rebaseUiState: async () => undefined };
    await renderIn(port, createElement(SettingsPanel, { settings: settings as never, onClose, dataRoot }));

    const clickBtn = async (text: string) => {
      const btn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text))!;
      await act(async () => btn.click());
    };
    // 默认是总览：不展开完整表单，也不渲染密钥输入。
    const overviewRow = container.querySelector('[data-source-prefix="lzxsvn"]') as HTMLElement;
    expect(container.querySelector('input[aria-label="API 密钥"]')).toBeNull();
    expect(container.querySelector('input[aria-label="来源前缀"]')).toBeNull();
    const editButton = [...overviewRow.querySelectorAll("button")].find((button) => button.textContent === "编辑")!;
    await act(async () => editButton.click());
    // 已保存密钥不回读：密码框初始为空，界面只显示“已配置”。
    const keyInput = container.querySelector('input[aria-label="API 密钥"]') as HTMLInputElement;
    expect(keyInput.type).toBe("password");
    expect(keyInput.value).toBe("");
    expect(container.textContent).toContain("已配置");
    expect(container.textContent).not.toContain("sk-1");
    expect(container.textContent).toContain("内网".length > 0 ? "模型来源" : "");
    expect(container.textContent).toContain("来源前缀");

    await clickBtn("测试连接并刷新模型");
    expect(testSource).toHaveBeenCalledWith({ prefix: "lzxsvn", base_url: DEFAULT_SETTINGS.model_sources[0].base_url, protocol: "openai-compatible", enabled: true }, undefined);
    await clickBtn("导出诊断包");
    expect(port.calls.exportDiagnostics).toBe(1);
    expect(container.textContent).toContain("42 字节");
    await clickBtn("清除密钥");
    expect(clearApiKey).toHaveBeenCalledWith("lzxsvn");
    await act(async () => (container.querySelector(".modal-foot button.primary") as HTMLButtonElement).click());
    expect(save).toHaveBeenCalledWith(expect.objectContaining({ model_sources: expect.any(Array), base_url: DEFAULT_SETTINGS.model_sources[0].base_url }), []);
    expect(onClose).toHaveBeenCalled();
    expect(diagnosticsMessageOf({ kind: "cancelled" })).toContain("取消");
    expect(diagnosticsMessageOf({ kind: "failed", message: "bad" })).toBe("bad");
  });

  it("SettingsPanel 对 constructor 前缀进入详情后只读自有密钥状态，不把原型属性当已配置", async () => {
    const port = createFakePort();
    const ctorSource = { prefix: "constructor", base_url: "https://constructor.example/v1", protocol: "openai-compatible" as const };
    const settings = {
      loaded: true, file: "ok" as const, fileProblem: null,
      settings: { ...DEFAULT_SETTINGS, model_sources: [...DEFAULT_SETTINGS.model_sources, ctorSource] },
      sources: [
        { source: DEFAULT_SETTINGS.model_sources[0], keyConfigured: true, credentialRevision: "rev-team", discovery: { source: "none" as const } },
        { source: ctorSource, keyConfigured: false, credentialRevision: "", discovery: { source: "none" as const } },
      ],
      cache: { version: 2 as const, sources: {} }, anyApiKeyConfigured: true,
      save: vi.fn(async () => null), testSource: vi.fn(async () => ({ ok: true as const, count: 0 })),
      clearApiKey: vi.fn(async () => null), setTheme: vi.fn(),
    };
    await renderIn(port, createElement(SettingsPanel, { settings: settings as never, onClose: vi.fn() }));
    const row = container.querySelector('[data-source-prefix="constructor"]') as HTMLElement;
    expect(row).toBeTruthy();
    await act(async () => [...row.querySelectorAll("button")].find((button) => button.textContent === "编辑")!.click());
    const card = container.querySelector('.source-detail[data-source-prefix="constructor"]') as HTMLElement;
    expect(card.textContent).toContain("未配置");
    expect(card.textContent).not.toContain("已配置");
    expect([...card.querySelectorAll("button")].some((button) => button.textContent?.includes("清除密钥"))).toBe(false);
  });

  it("DataRootSection / UsageSection / UsageLimitRow / UsageRecycle / useUsageLimit", async () => {
    const port = createFakePort({ pickTargets: ["D:/moved"], moveFiles: 1 });
    port.usage.usage = async () => sampleUsage();
    port.usage.recycle = async () => [
      { id: "r1", dir: "2026-01-01/t1", bytes: 1024, cleaned_at: 1700000000, location: "/rec/r1", expired: false },
      { id: "r2", dir: "2026-01-01/t2", bytes: 512, cleaned_at: 1600000000, location: "/rec/r2", expired: true },
    ];
    const setLimit = vi.fn(async () => undefined);
    const restore = vi.fn(async () => undefined);
    const purge = vi.fn(async () => undefined);
    port.usage.setLimit = setLimit;
    port.usage.restore = restore;
    port.usage.purgeExpired = purge;

    await renderIn(port, createElement(DataRootSection, { actions: { guard: () => ({ pending: 0, packBusy: false, moving: false }), prepare: async () => undefined, finish: vi.fn(), rebaseUiState: async () => undefined } }));
    await act(async () => container.querySelector("button")!.click());
    expect(container.textContent).toContain("D:/moved");

    await renderIn(port, createElement(UsageSection));
    const cleanBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("清理未引用"))!;
    await act(async () => cleanBtn.click());
    const confirmBtn = container.querySelector(".modal button.primary, .modal button.danger") as HTMLButtonElement | null;
    if (confirmBtn) await act(async () => confirmBtn.click());

    await renderIn(port, createElement(UsageLimitRow, { limitBytes: 1024 * 1024, onSaved: vi.fn() }));
    const input = container.querySelector("input")!;
    await act(async () => { Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "10"); input.dispatchEvent(new Event("input", { bubbles: true })); });
    await act(async () => container.querySelector("button")!.click());
    expect(setLimit).toHaveBeenCalled();

    await renderIn(port, createElement(UsageRecycle, { onChanged: vi.fn() }));
    await act(async () => ([...container.querySelectorAll("button")].find((b) => b.textContent?.includes("恢复"))!).click());
    expect(restore).toHaveBeenCalledWith("r1");
    await act(async () => ([...container.querySelectorAll("button")].find((b) => b.textContent?.includes("清理期满项"))!).click());
    expect(purge).toHaveBeenCalled();

    let got: unknown = null;
    function Probe({ enabled }: { enabled: boolean }) { got = useUsageLimit(enabled).notice; return null; }
    await renderIn(port, createElement(Probe, { enabled: true }));
    expect(got).toMatchObject({ level: "warn" });
  });

  it("useSettingsOps 多来源载入、主题写回、保存后状态合并与缓存隔离", async () => {
    const ports: SettingsPorts = {
      readSettings: async () => serializeSettings({ ...DEFAULT_SETTINGS, model_sources: [...DEFAULT_SETTINGS.model_sources, { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" }] }),
      defaultBaseUrl: async () => DEFAULT_SETTINGS.base_url,
      writeSettings: vi.fn(async () => undefined),
      readModelsCache: async () => JSON.stringify({ version: 2, sources: { lzxsvn: { prefix: "lzxsvn", base_url: DEFAULT_SETTINGS.base_url, fetched_at: "1970-01-01T00:00:00.000Z", model_ids: ["qwen-image-3.0-pro"] } } }),
      writeModelsCache: vi.fn(async () => undefined),
      hasApiKey: async (prefix) => prefix === "lzxsvn",
      writeApiKeyForSource: vi.fn(async () => undefined),
      deleteApiKeyForSource: vi.fn(async () => undefined),
      fetch: vi.fn(async () => ({ status: 200, headers: { get: () => "application/json" }, text: async () => '{"data":[]}', arrayBuffer: async () => new ArrayBuffer(0) })),
      now: () => new Date(0),
      log: vi.fn(),
    };
    const { state } = await loadSettingsState(ports);
    expect(state.loaded).toBe(true);
    expect(state.sources.map((s) => [s.source.prefix, s.keyConfigured])).toEqual([["lzxsvn", true], ["openai", false]]);
    expect("apiKey" in state).toBe(false);
    expect(JSON.stringify(state)).not.toContain("sk-old");
    expect(initialSettingsState().loaded).toBe(false);
    expect(fileProblemOf({ kind: "corrupt", settings: DEFAULT_SETTINGS, reason: "bad" })).toContain("bad");
    expect(fileProblemOf({ kind: "newer", settings: DEFAULT_SETTINGS, version: 9 })).toContain("更新版本");
    expect((await setThemeState(ports, state, "dark")).settings.theme).toBe("dark");
    expect((await setThemeState(ports, initialSettingsState(), "dark")).loaded).toBe(false);
    expect(loadedState({ kind: "ok", settings: DEFAULT_SETTINGS }, state.sources, state.cache).sources[0].source.prefix).toBe("lzxsvn");
    expect(connectionResultOf({ ok: true, cache: { prefix: "openai", base_url: "https://api.openai.com/v1", fetched_at: "0", model_ids: ["a"] } })).toEqual({ ok: true, count: 1 });
    expect(connectionResultOf({ ok: false, message: null })).toEqual({ ok: false, message: "连接测试失败" });
    expect(saveProblemOf({ ok: true })).toBeNull();
    expect(saveProblemOf({ ok: false, error: "io" })).toContain("io");
    // 修改 openai 的地址只清 openai 的发现与缓存；内置 lzxsvn 的发现原样保留。
    const old = { ...state, sources: state.sources.map((s) => s.source.prefix === "lzxsvn" ? { ...s, discovery: { source: "live" as const, ids: ["qwen-image-3.0-pro"], fetchedAt: "0" } } : s.source.prefix === "openai" ? { ...s, keyConfigured: true, discovery: { source: "live" as const, ids: ["gpt-image-2.6-sunburst"], fetchedAt: "0" } } : s) };
    const next = { ...state.settings, model_sources: state.settings.model_sources.map((s) => s.prefix === "openai" ? { ...s, base_url: "https://new.example/v1" } : s) };
    const merged = mergeSavedSources(old.sources, next, { lzxsvn: true, openai: true }, ["openai"]);
    expect(merged[0].discovery).toMatchObject({ source: "live", ids: ["qwen-image-3.0-pro"] });
    expect(merged[1].discovery).toEqual({ source: "none" });
    expect(merged[1].keyConfigured).toBe(true);
    const emptied = cacheAfterSave(state.cache, next, ["openai"]);
    expect(Object.keys(emptied.sources)).toEqual(["lzxsvn"]);
    const deleted = cacheAfterSave(state.cache, { ...state.settings, model_sources: [state.settings.model_sources[0]] }, []);
    expect(Object.keys(deleted.sources)).toEqual(["lzxsvn"]);

    // constructor 是合法前缀：配置/缓存索引只读自有键，不能命中原型链上的构造器。
    const CTOR = { prefix: "constructor", base_url: "https://constructor.example/v1", protocol: "openai-compatible" as const };
    const ctorSettings = { ...state.settings, model_sources: [...state.settings.model_sources, CTOR] };
    const ctorMerged = mergeSavedSources(old.sources, ctorSettings, {}, []);
    expect(ctorMerged.at(-1)).toMatchObject({ source: CTOR, keyConfigured: false, credentialRevision: "", discovery: { source: "none" } });
    expect(mergeSavedSources(old.sources, ctorSettings, { constructor: true }, []).at(-1)?.keyConfigured).toBe(true);
    expect(Object.keys(cacheAfterSave(state.cache, ctorSettings, []).sources)).toEqual(["lzxsvn"]);
    const cacheWithCtor = {
      version: 2 as const,
      sources: { ...state.cache.sources, constructor: { prefix: "constructor", base_url: CTOR.base_url, fetched_at: "0", model_ids: ["m"] } },
    };
    expect(Object.keys(cacheAfterSave(cacheWithCtor, ctorSettings, []).sources)).toEqual(["lzxsvn", "constructor"]);
    expect(Object.keys(cacheAfterSave(cacheWithCtor, ctorSettings, ["constructor"]).sources)).toEqual(["lzxsvn"]);

    // 凭据修订：保存结果带 revisions 时更新；未给出的未变来源保留旧值；被清空/换钥的来源为空。
    const revOld = old.sources.map((s) => s.source.prefix === "lzxsvn" ? { ...s, credentialRevision: "rev-1" } : s.source.prefix === "openai" ? { ...s, credentialRevision: "rev-openai" } : s);
    const revMerged = mergeSavedSources(revOld, ctorSettings, { lzxsvn: true, openai: true }, [], { lzxsvn: "rev-2", constructor: "rev-ctor" });
    expect(revMerged.find((s) => s.source.prefix === "lzxsvn")?.credentialRevision).toBe("rev-2");
    expect(revMerged.find((s) => s.source.prefix === "openai")?.credentialRevision).toBe("rev-openai");
    expect(revMerged.find((s) => s.source.prefix === "constructor")?.credentialRevision).toBe("rev-ctor");
    const revCleared = mergeSavedSources(revOld, state.settings, { lzxsvn: true, openai: true }, ["openai"], { lzxsvn: "rev-3" });
    expect(revCleared.find((s) => s.source.prefix === "openai")?.credentialRevision).toBe("");
    const revLegacy = mergeSavedSources(revOld, ctorSettings, { lzxsvn: true, openai: true }, []);
    expect(revLegacy.find((s) => s.source.prefix === "lzxsvn")?.credentialRevision).toBe("rev-1");
    expect(revLegacy.find((s) => s.source.prefix === "openai")?.credentialRevision).toBe("rev-openai");
    expect(revLegacy.find((s) => s.source.prefix === "constructor")?.credentialRevision).toBe("");
    const revDeletedKey = mergeSavedSources(revOld, state.settings, { lzxsvn: true, openai: false }, ["openai"], { lzxsvn: "rev-4" });
    expect(revDeletedKey.find((s) => s.source.prefix === "openai")?.credentialRevision).toBe("");
  });

  it("AppOverlays 等设置加载后才挂载面板，草稿与并发值来自已加载设置", async () => {
    const port = createFakePort({ configuredSources: ["lzxsvn"] });
    let releaseRead!: (text: string | null) => void;
    const readGate = new Promise<string | null>((resolve) => { releaseRead = resolve; });
    port.core.settingsPorts.readSettings = () => readGate;
    const settingsWrites: string[] = [];
    port.core.settingsPorts.writeSettings = async (text) => { settingsWrites.push(text); };
    const onClose = vi.fn();
    const latestRef: { current: ReturnType<typeof useSettings> | null } = { current: null };
    function Harness() {
      const settings = useSettings();
      latestRef.current = settings;
      return createElement(AppOverlays, {
        settings, settingsOpen: true, onSettingsClose: onClose,
        changelogOpen: false, version: "", onChangelogClose: vi.fn(), build: "",
        feedbackOpen: false, onFeedbackClose: vi.fn(), feedbackBoardName: "",
        confirm: null, onConfirmCancel: vi.fn(), onConfirm: vi.fn(),
        sendText: null, onCopyText: vi.fn(), onSendTextClose: vi.fn(),
        packDialog: null, toastText: null,
      });
    }
    await renderIn(port, createElement(Harness));
    expect(container.querySelector(".settings-dialog")).toBeNull();
    const staleSave = await latestRef.current!.save(latestRef.current!.settings, [{ prefix: "lzxsvn", action: "replace", key: "sk-stale" }]);
    expect(staleSave).toContain("尚未加载完成");
    expect(settingsWrites).toEqual([]);
    expect(port.calls.writeApiKeyForSource).toEqual([]);
    const existing = serializeSettings({
      ...DEFAULT_SETTINGS,
      concurrency: 7,
      model_sources: [
        ...DEFAULT_SETTINGS.model_sources,
        { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-standard" },
      ],
    });
    await act(async () => { releaseRead(existing); });
    await vi.waitFor(() => expect(container.querySelector(".settings-dialog")).not.toBeNull());
    expect(container.querySelectorAll("[data-source-prefix]")).toHaveLength(2);
    expect((container.querySelector('.settings-dialog input[type="number"]') as HTMLInputElement).value).toBe("7");
    await act(async () => (container.querySelector(".modal-foot button.primary") as HTMLButtonElement).click());
    expect(JSON.parse(settingsWrites.at(-1)!).concurrency).toBe(7);
    expect(JSON.parse(settingsWrites.at(-1)!).model_sources.map((source: { prefix: string }) => source.prefix)).toEqual(["lzxsvn", "openai"]);
    expect(onClose).toHaveBeenCalled();
  });

  it.each([
    ["较新设置", '{"format_version":99}', "更新版本"],
    ["损坏设置", '{"format_version":1,"model_sources":"bad"}', "无法解析"],
  ] as const)("延迟读取：未加载时立即拒绝保存，加载后识别%s且不写入凭据", async (_label, existingText, expectedProblem) => {
    const port = createFakePort({ configuredSources: ["lzxsvn", "openai"] });
    let releaseRead!: (text: string | null) => void;
    const readGate = new Promise<string | null>((resolve) => { releaseRead = resolve; });
    port.core.settingsPorts.readSettings = () => readGate;
    const settingsWrites: string[] = [];
    port.core.settingsPorts.writeSettings = async (text) => { settingsWrites.push(text); };
    const writes = () => [settingsWrites, port.calls.writeApiKeyForSource, port.calls.deleteApiKeyForSource];
    const latestRef: { current: ReturnType<typeof useSettings> | null } = { current: null };
    function Harness() {
      latestRef.current = useSettings();
      return null;
    }
    await renderIn(port, createElement(Harness));
    expect(latestRef.current?.loaded).toBe(false);
    let result: string | null = null;
    await act(async () => {
      result = await latestRef.current!.save(latestRef.current!.settings, [{ prefix: "lzxsvn", action: "replace", key: "sk-stale-draft" }]);
    });
    expect(result).toContain("尚未加载完成");
    expect(writes()).toEqual([[], [], []]);
    await act(async () => { releaseRead(existingText); });
    await vi.waitFor(() => expect(latestRef.current?.loaded).toBe(true));
    expect(latestRef.current?.fileProblem).toContain(expectedProblem);
    expect(writes()).toEqual([[], [], []]);
  });

  it("多来源设置端到端：草稿测连只留在面板且不写正式缓存，保存时原子提交协议族与密钥并用正式凭据刷新", async () => {
    const port = createFakePort();
    const sourceInits: Array<{ prefix?: string; baseUrl?: string; draftApiKey?: string }> = [];
    const settingsWrites: string[] = [];
    const cacheWrites: string[] = [];
    port.core.settingsPorts.fetch = async (_url, init) => {
      sourceInits.push(((init as unknown as { source?: { prefix?: string; baseUrl?: string; draftApiKey?: string } }).source) ?? {});
      return { status: 200, headers: { get: () => "application/json" }, text: async () => JSON.stringify({ data: [{ id: "gpt-image-2.6-sunburst" }, { id: "qwen-image-3.0-pro" }] }), arrayBuffer: async () => new ArrayBuffer(0) };
    };
    port.core.settingsPorts.writeSettings = async (text) => { settingsWrites.push(text); };
    port.core.settingsPorts.writeModelsCache = async (text) => { cacheWrites.push(text); };
    const onClose = vi.fn();
    const latestRef: { current: ReturnType<typeof useSettings> | null } = { current: null };
    function SettingsHarness() {
      const settings = useSettings();
      latestRef.current = settings;
      if (!settings.loaded) return null;
      return createElement(SettingsPanel, { settings, onClose });
    }
    await renderIn(port, createElement(SettingsHarness));
    const clickBtn = async (text: string, within: ParentNode = container) => {
      const btn = [...within.querySelectorAll("button")].find((b) => b.textContent?.includes(text)) as HTMLButtonElement;
      expect(btn).toBeTruthy();
      await act(async () => btn.click());
    };
    const setInput = async (el: HTMLInputElement, value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
      el.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const setSelect = async (el: HTMLSelectElement, value: string) => act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(el, value);
      el.dispatchEvent(new Event("change", { bubbles: true }));
    });
    await clickBtn("添加模型来源");
    const card = container.querySelector('[data-source-prefix="new"]') as HTMLElement;
    expect(card).toBeTruthy();
    const inputs = [...card.querySelectorAll("input")] as HTMLInputElement[];
    expect(inputs.map((i) => i.getAttribute("aria-label"))).toEqual(["搜索预设", "来源前缀", "基础地址", "API 密钥"]);
    const prefixInput = card.querySelector('input[aria-label="来源前缀"]') as HTMLInputElement;
    const addressInput = card.querySelector('input[aria-label="基础地址"]') as HTMLInputElement;
    const keyInput = card.querySelector('input[aria-label="API 密钥"]') as HTMLInputElement;
    expect(keyInput.type).toBe("password");
    expect(card.querySelector('[role="group"][aria-label="来源预设目录"]')).toBeTruthy();
    const protocolSelect = card.querySelector('select[aria-label="协议族"]') as HTMLSelectElement;
    expect(protocolSelect).toBeTruthy();
    expect([...protocolSelect.options].map((o) => o.value)).toEqual(["openai-compatible", "openai-standard"]);
    expect(protocolSelect.value).toBe("openai-compatible");
    await setInput(prefixInput, "openai");
    await setInput(addressInput, "https://api.openai.com/v1");
    // 未手动触碰协议族时，官方端点自动识别为 openai-standard。
    expect(protocolSelect.value).toBe("openai-standard");
    const testBtn = [...card.querySelectorAll("button")].find((b) => b.textContent?.includes("测试连接并刷新模型")) as HTMLButtonElement;
    expect(testBtn.disabled).toBe(true);
    await setInput(keyInput, "sk-draft-secret");
    expect(testBtn.disabled).toBe(false);
    await act(async () => { [...card.querySelectorAll("button")].find((b) => b.textContent?.includes("测试连接并刷新模型"))!.click(); });
    await vi.waitFor(() => expect(container.textContent).toContain("连接成功，上游返回 2 个模型"));
    // 上游 2 个不等于可用 2 个：官方标准协议只承载 GPT Image 2.6，Qwen 的请求形态被排除。
    // 但草稿测连只展示匹配，不得进入“当前可选”，更不能让任务候选提前出现。
    expect(container.textContent).toContain("本次测试匹配（仅本次会话）");
    const previewSummary = container.querySelector(".source-model-details .source-model-summary")?.textContent ?? "";
    expect(previewSummary).toContain("上游返回 2 个 · 命中能力表 1 个");
    expect(previewSummary).not.toContain("当前可选");
    expect(container.querySelector(".source-model-list")?.textContent).toContain("仅匹配，不代表可选");
    expect(availableSourceModels(BUILTIN_TABLE, latestRef.current!.sources).map((item) => item.id)).not.toContain("openai/gpt-image-2.6-sunburst");
    const previewIds = [...container.querySelectorAll(".source-model-list code")].map((node) => node.textContent);
    expect(previewIds).toEqual(["gpt-image-2.6-sunburst"]);
    expect(sourceInits.at(-1)).toEqual({ prefix: "openai", baseUrl: "https://api.openai.com/v1", draftApiKey: "sk-draft-secret" });
    expect(port.calls.writeApiKeyForSource).toEqual([]);
    expect(settingsWrites).toEqual([]);
    // 草稿测连结果只在面板展示，正式发现缓存从未被写入。
    expect(cacheWrites).toEqual([]);
    expect(container.textContent).not.toContain("模型列表：已从网关获取");
    // 用户手动选择 openai-standard，保存与后续刷新都必须遵守。
    await setSelect(protocolSelect, "openai-standard");
    await act(async () => (container.querySelector(".modal-foot button.primary") as HTMLButtonElement).click());
    expect(onClose).toHaveBeenCalled();
    expect(JSON.parse(settingsWrites[0]).model_sources).toEqual([
      { prefix: "lzxsvn", base_url: DEFAULT_SETTINGS.model_sources[0].base_url, protocol: "openai-compatible", enabled: true },
      { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-standard", enabled: true },
    ]);
    expect(settingsWrites.join("\n")).not.toContain("sk-draft-secret");
    expect(port.calls.writeApiKeyForSource).toEqual([{ prefix: "openai", key: "sk-draft-secret" }]);
    // 保存成功后才用正式凭据（不带草稿）刷新并落盘正式缓存。
    await vi.waitFor(() => expect(sourceInits.length).toBeGreaterThanOrEqual(2));
    expect(sourceInits.at(-1)).toEqual({ prefix: "openai", baseUrl: "https://api.openai.com/v1" });
    await vi.waitFor(() => expect(cacheWrites.join("\n")).toContain("gpt-image-2.6-sunburst"));
    expect(cacheWrites.join("\n")).not.toContain("sk-draft-secret");
    await vi.waitFor(() => expect(availableSourceModels(BUILTIN_TABLE, latestRef.current!.sources).map((item) => item.model.model_id)).toEqual(previewIds));
    expect(availableSourceModels(BUILTIN_TABLE, latestRef.current!.sources).every((item) => item.sourcePrefix === "openai")).toBe(true);
  });

  it("草稿密钥测连进行中关闭面板不保存，结果不写缓存也不改变正式模型准入", async () => {
    const MODEL = "gpt-image-2.6-sunburst";
    const DRAFT_ONLY = "qwen-image-3.0-pro";
    const OPENAI = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" as const };
    const port = createFakePort({ configuredSources: ["lzxsvn", "openai"] });
    port.core.settingsPorts.readSettings = async () => serializeSettings({ ...DEFAULT_SETTINGS, model_sources: [...DEFAULT_SETTINGS.model_sources, OPENAI] });
    port.core.settingsPorts.readModelsCache = async () => JSON.stringify({ version: 2, sources: { openai: { prefix: "openai", base_url: OPENAI.base_url, fetched_at: "2026-12-26T00:00:00Z", model_ids: [MODEL] } } });
    const cacheWrites: string[] = [];
    port.core.settingsPorts.writeModelsCache = async (text) => { cacheWrites.push(text); };
    let releaseDraft: (() => void) | undefined;
    const sourceInits: Array<{ prefix?: string; draft?: string }> = [];
    port.core.settingsPorts.fetch = async (_url, init) => {
      const source = (init as unknown as { source?: { prefix?: string; draftApiKey?: string } }).source;
      sourceInits.push({ prefix: source?.prefix, draft: source?.draftApiKey });
      if (source?.draftApiKey) await new Promise<void>((resolve) => { releaseDraft = resolve; });
      const ids = source?.draftApiKey ? [MODEL, DRAFT_ONLY] : [MODEL];
      return { status: 200, headers: { get: () => "application/json" }, text: async () => JSON.stringify({ data: ids.map((id) => ({ id })) }), arrayBuffer: async () => new ArrayBuffer(0) };
    };
    let latest: ReturnType<typeof useSettings> | null = null;
    let closed = 0;
    function Harness() {
      const settings = useSettings();
      latest = settings;
      if (!settings.loaded) return null;
      return createElement(SettingsPanel, { settings, onClose: () => { closed++; } });
    }
    await renderIn(port, createElement(Harness));
    await vi.waitFor(() => expect(sourceInits.filter((s) => !s.draft)).toHaveLength(2));
    await vi.waitFor(() => expect(latest?.sources.find((s) => s.source.prefix === "openai")?.discovery.source).toBe("live"));
    expect(availableSourceModels(BUILTIN_TABLE, latest!.sources).map((m) => m.id)).not.toContain(`openai/${DRAFT_ONLY}`);
    const openaiRow = container.querySelector('[data-source-prefix="openai"]') as HTMLElement;
    await act(async () => [...openaiRow.querySelectorAll("button")].find((button) => button.textContent === "编辑")!.click());
    const openaiCard = container.querySelector('.source-detail[data-source-prefix="openai"]') as HTMLElement;
    const keyInput = openaiCard.querySelector('input[aria-label="API 密钥"]') as HTMLInputElement;
    expect(container.querySelectorAll('.source-detail[data-source-prefix]')).toHaveLength(1);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(keyInput, "sk-unsaved-draft");
      keyInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const testBtn = [...openaiCard.querySelectorAll("button")].find((b) => b.textContent?.includes("测试连接并刷新模型")) as HTMLButtonElement;
    await act(async () => testBtn.click());
    await vi.waitFor(() => expect(releaseDraft).toBeTypeOf("function"));
    expect(container.textContent).toContain("测试中…");
    // 测连未返回时用户关闭面板且不保存。
    const cancel = [...container.querySelectorAll(".modal-foot button")].find((b) => b.textContent === "取消") as HTMLButtonElement;
    await act(async () => cancel.click());
    expect(closed).toBe(1);
    await act(async () => { releaseDraft!(); });
    await act(async () => root.render(createElement("div")));
    const after = latest!;
    expect(after.sources.find((s) => s.source.prefix === "openai")?.discovery).toMatchObject({ source: "live", ids: [MODEL] });
    expect(availableSourceModels(BUILTIN_TABLE, after.sources).map((m) => m.id)).not.toContain(`openai/${DRAFT_ONLY}`);
    expect(cacheWrites.join("\n")).not.toContain(DRAFT_ONLY);
    expect(cacheWrites.join("\n")).not.toContain("sk-unsaved-draft");
    expect(port.calls.writeApiKeyForSource).toEqual([]);
  });

  it("来源启停端到端：保存保留密钥、凭据修订与同址缓存，停用不参与自动刷新或选择，重载后仍停用，重新启用无需重输密钥", async () => {
    const TEAM_SOURCE = DEFAULT_SETTINGS.model_sources[0];
    const RELAY = { prefix: "relay", base_url: "https://relay.example/v1", protocol: "openai-compatible" as const, enabled: true };
    const RELAY_MODELS = ["gpt-image-2.6-sunburst", "qwen-image-3.0-pro"];
    const port = createFakePort({ configuredSources: ["lzxsvn", "relay"] });
    let settingsText = serializeSettings({ ...DEFAULT_SETTINGS, model_sources: [TEAM_SOURCE, RELAY] });
    let cacheText = serializeModelsCaches({
      version: 2,
      sources: { relay: { prefix: "relay", base_url: RELAY.base_url, fetched_at: "2026-12-26T00:00:00Z", model_ids: RELAY_MODELS } },
    });
    port.core.settingsPorts.readSettings = async () => settingsText;
    port.core.settingsPorts.writeSettings = async (text) => { settingsText = text; };
    port.core.settingsPorts.readModelsCache = async () => cacheText;
    port.core.settingsPorts.writeModelsCache = async (text) => { cacheText = text; };
    const fetched: string[] = [];
    port.core.settingsPorts.fetch = async (_url, init) => {
      const prefix = (init as unknown as { source?: { prefix?: string } }).source?.prefix ?? "";
      fetched.push(prefix);
      const ids = prefix === "relay" ? RELAY_MODELS : ["qwen-image-3.0-pro"];
      return {
        status: 200, headers: { get: () => "application/json" },
        text: async () => JSON.stringify({ data: ids.map((id) => ({ id })) }),
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    let latest: ReturnType<typeof useSettings> | null = null;
    function Harness(_props: { mountKey?: number }) {
      const settings = useSettings();
      latest = settings;
      if (!settings.loaded) return null;
      return createElement(SettingsPanel, { settings, onClose: () => undefined });
    }
    const buttonIn = (scope: ParentNode, text: string) => [...scope.querySelectorAll("button")].find((button) => button.textContent === text) as HTMLButtonElement;
    const sourceOf = (prefix: string) => latest!.sources.find((state) => state.source.prefix === prefix)!;
    await renderIn(port, createElement(Harness, { key: 1, mountKey: 1 } as never));
    await vi.waitFor(() => expect(latest?.loaded).toBe(true));
    await vi.waitFor(() => expect(sourceOf("relay").discovery).toMatchObject({ source: "live", ids: RELAY_MODELS }));
    await vi.waitFor(() => expect(sourceOf("lzxsvn").discovery.source).toBe("live"));
    const originalRevision = sourceOf("relay").credentialRevision;
    expect(originalRevision).toBeTruthy();
    expect(availableSourceModels(BUILTIN_TABLE, latest!.sources).map((item) => item.id)).toEqual(expect.arrayContaining(RELAY_MODELS.map((id) => `relay/${id}`)));
    fetched.length = 0;

    const row = container.querySelector('.source-overview-row[data-source-prefix="relay"]') as HTMLElement;
    await act(async () => buttonIn(row, "停用").click());
    const disabledRow = container.querySelector('.source-overview-row[data-source-prefix="relay"]') as HTMLElement;
    expect(disabledRow.textContent).toContain("已停用（待保存）");
    // 保存前仍以已保存的启用态为准：当前可选与真实任务候选保持 2 个/包含 relay。
    expect(disabledRow.textContent).toContain("匹配 2 个 · 当前可选 2 个");
    expect(availableSourceModels(BUILTIN_TABLE, latest!.sources).map((item) => item.id)).toEqual(expect.arrayContaining(RELAY_MODELS.map((id) => `relay/${id}`)));
    expect(settingsText).toContain('"enabled": true');
    await act(async () => (container.querySelector(".modal-foot button.primary") as HTMLButtonElement).click());
    await vi.waitFor(() => expect(sourceOf("relay").source.enabled).toBe(false));
    expect(JSON.parse(settingsText).model_sources.find((source: { prefix: string }) => source.prefix === "relay")).toMatchObject({ enabled: false, base_url: RELAY.base_url, protocol: "openai-compatible" });
    expect(sourceOf("relay")).toMatchObject({
      keyConfigured: true, credentialRevision: originalRevision,
      discovery: { source: "live", ids: RELAY_MODELS },
    });
    expect(JSON.parse(cacheText).sources.relay).toMatchObject({ base_url: RELAY.base_url, model_ids: RELAY_MODELS });
    expect(container.querySelector('.source-overview-row[data-source-prefix="relay"]')?.textContent).toContain("匹配 2 个 · 当前可选 0 个");
    expect(availableSourceModels(BUILTIN_TABLE, latest!.sources).some((item) => item.sourcePrefix === "relay")).toBe(false);
    expect(fetched).not.toContain("relay");
    expect(port.calls.writeApiKeyForSource).toEqual([]);
    expect(port.calls.deleteApiKeyForSource).toEqual([]);

    // 重新挂载模拟重启：停用来源不参与启动自动刷新，但保留的密钥/缓存仍被读取。
    await renderIn(port, createElement(Harness, { key: 2, mountKey: 2 } as never));
    await vi.waitFor(() => expect(latest?.loaded).toBe(true));
    await vi.waitFor(() => expect(sourceOf("lzxsvn").discovery.source).toBe("live"));
    expect(sourceOf("relay")).toMatchObject({ keyConfigured: true, source: { enabled: false }, discovery: { source: "cached", ids: RELAY_MODELS } });
    expect(fetched).toContain("lzxsvn");
    expect(fetched).not.toContain("relay");
    expect(availableSourceModels(BUILTIN_TABLE, latest!.sources).some((item) => item.sourcePrefix === "relay")).toBe(false);
    const cachedRow = container.querySelector('.source-overview-row[data-source-prefix="relay"]') as HTMLElement;
    expect(cachedRow.textContent).toContain("离线 · 使用同址缓存");
    expect(cachedRow.textContent).toContain("匹配 2 个 · 当前可选 0 个");
    fetched.length = 0;

    // 停用状态下仍可进入详情显式测试连接（GET /v1/models），刷新发现后仍保持停用、不进入可选模型。
    await act(async () => buttonIn(cachedRow, "编辑").click());
    const disabledDetail = container.querySelector('.source-detail[data-source-prefix="relay"]') as HTMLElement;
    await act(async () => buttonIn(disabledDetail, "测试连接并刷新模型").click());
    await vi.waitFor(() => expect(fetched).toContain("relay"));
    await vi.waitFor(() => expect(sourceOf("relay").discovery.source).toBe("live"));
    expect(disabledDetail.textContent).toContain("已停用，不可选");
    expect(disabledDetail.textContent).toContain("当前可选 0 个");
    expect(availableSourceModels(BUILTIN_TABLE, latest!.sources).some((item) => item.sourcePrefix === "relay")).toBe(false);
    await act(async () => buttonIn(disabledDetail, "返回列表").click());
    fetched.length = 0;

    const liveDisabledRow = container.querySelector('.source-overview-row[data-source-prefix="relay"]') as HTMLElement;
    await act(async () => buttonIn(liveDisabledRow, "启用").click());
    const enablingRow = container.querySelector('.source-overview-row[data-source-prefix="relay"]') as HTMLElement;
    expect(enablingRow.textContent).toContain("已启用（待保存）");
    // 重新启用也要等保存与正式刷新生效，保存前任务候选仍必须排除 relay。
    expect(enablingRow.textContent).toContain("匹配 2 个 · 当前可选 0 个");
    expect(JSON.parse(settingsText).model_sources.find((source: { prefix: string }) => source.prefix === "relay").enabled).toBe(false);
    expect(availableSourceModels(BUILTIN_TABLE, latest!.sources).some((item) => item.sourcePrefix === "relay")).toBe(false);
    await act(async () => (container.querySelector(".modal-foot button.primary") as HTMLButtonElement).click());
    await vi.waitFor(() => expect(sourceOf("relay").source.enabled).toBe(true));
    expect(JSON.parse(settingsText).model_sources.find((source: { prefix: string }) => source.prefix === "relay").enabled).toBe(true);
    expect(sourceOf("relay")).toMatchObject({ keyConfigured: true, credentialRevision: originalRevision });
    await vi.waitFor(() => expect(fetched).toContain("relay"));
    await vi.waitFor(() => expect(sourceOf("relay").discovery.source).toBe("live"));
    await vi.waitFor(() => expect(container.querySelector('.source-overview-row[data-source-prefix="relay"]')?.textContent).toContain("匹配 2 个 · 当前可选 2 个"));
    expect(availableSourceModels(BUILTIN_TABLE, latest!.sources).map((item) => item.id)).toEqual(expect.arrayContaining(RELAY_MODELS.map((id) => `relay/${id}`)));
    expect(port.calls.writeApiKeyForSource).toEqual([]);
    expect(port.calls.deleteApiKeyForSource).toEqual([]);
  });

  it("已保存来源仅修改协议族后测连只作草稿预览，不写正式发现或缓存", async () => {
    const MODEL = "gpt-image-2.6-sunburst";
    const source = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" as const, enabled: true };
    const port = createFakePort({ configuredSources: ["lzxsvn", "openai"] });
    port.core.settingsPorts.readSettings = async () => serializeSettings({ ...DEFAULT_SETTINGS, model_sources: [...DEFAULT_SETTINGS.model_sources, source] });
    port.core.settingsPorts.readModelsCache = async () => null;
    port.core.settingsPorts.fetch = async () => ({
      status: 200, headers: { get: () => "application/json" },
      text: async () => JSON.stringify({ data: [{ id: MODEL }] }), arrayBuffer: async () => new ArrayBuffer(0),
    });
    const cacheWrites: string[] = [];
    port.core.settingsPorts.writeModelsCache = async (text) => { cacheWrites.push(text); };
    let latest: ReturnType<typeof useSettings> | null = null;
    function Harness() {
      const settings = useSettings();
      latest = settings;
      if (!settings.loaded) return null;
      return createElement(SettingsPanel, { settings, onClose: () => undefined });
    }
    await renderIn(port, createElement(Harness));
    await vi.waitFor(() => expect(latest?.sources.every((state) => state.discovery.source === "live")).toBe(true));
    cacheWrites.length = 0;
    await act(async () => {
      const row = container.querySelector('.source-overview-row[data-source-prefix="openai"]') as HTMLElement;
      [...row.querySelectorAll("button")].find((button) => button.textContent === "编辑")!.click();
    });
    const detail = container.querySelector('.source-detail[data-source-prefix="openai"]') as HTMLElement;
    const protocol = detail.querySelector('select[aria-label="协议族"]') as HTMLSelectElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(protocol, "openai-standard");
      protocol.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(protocol.value).toBe("openai-standard");
    const testBtn = [...detail.querySelectorAll("button")].find((button) => button.textContent?.includes("测试连接并刷新模型")) as HTMLButtonElement;
    expect(testBtn.disabled).toBe(false);
    await act(async () => testBtn.click());
    await vi.waitFor(() => expect(container.textContent).toContain("本次测试匹配（仅本次会话）"));
    expect([...container.querySelectorAll(".source-model-list")].some((list) => list.textContent?.includes("仅匹配，不代表可选"))).toBe(true);
    expect(cacheWrites).toEqual([]);
    expect(latest!.sources.find((state) => state.source.prefix === "openai")).toMatchObject({
      source: { protocol: "openai-compatible" },
      discovery: { source: "live", ids: [MODEL] },
    });
  });

  it("待保存的启停变更测连只更新面板预览，不写正式发现缓存，任务候选仍基于已保存状态", async () => {
    const MODEL = "gpt-image-2.6-sunburst";
    const source = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" as const, enabled: true };
    const port = createFakePort({ configuredSources: ["lzxsvn", "openai"] });
    port.core.settingsPorts.readSettings = async () => serializeSettings({ ...DEFAULT_SETTINGS, model_sources: [...DEFAULT_SETTINGS.model_sources, source] });
    port.core.settingsPorts.readModelsCache = async () => null;
    const fetched: string[] = [];
    port.core.settingsPorts.fetch = async (_url, init) => {
      fetched.push((init as unknown as { source?: { prefix?: string } }).source?.prefix ?? "");
      return {
        status: 200, headers: { get: () => "application/json" },
        text: async () => JSON.stringify({ data: [{ id: MODEL }] }), arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    const cacheWrites: string[] = [];
    port.core.settingsPorts.writeModelsCache = async (text) => { cacheWrites.push(text); };
    let latest: ReturnType<typeof useSettings> | null = null;
    function Harness() {
      const settings = useSettings();
      latest = settings;
      if (!settings.loaded) return null;
      return createElement(SettingsPanel, { settings, onClose: () => undefined });
    }
    await renderIn(port, createElement(Harness));
    await vi.waitFor(() => expect(latest?.sources.every((state) => state.discovery.source === "live")).toBe(true));
    cacheWrites.length = 0;
    fetched.length = 0;

    await act(async () => {
      const row = container.querySelector('.source-overview-row[data-source-prefix="openai"]') as HTMLElement;
      [...row.querySelectorAll("button")].find((button) => button.textContent === "编辑")!.click();
    });
    const detail = container.querySelector('.source-detail[data-source-prefix="openai"]') as HTMLElement;
    await act(async () => {
      [...detail.querySelectorAll("button")].find((button) => button.textContent === "停用")!.click();
    });
    expect(detail.textContent).toContain("已停用（待保存）");
    const testBtn = [...detail.querySelectorAll("button")].find((button) => button.textContent?.includes("测试连接并刷新模型")) as HTMLButtonElement;
    expect(testBtn.disabled).toBe(false);
    await act(async () => testBtn.click());
    await vi.waitFor(() => expect(container.textContent).toContain("本次测试匹配（仅本次会话）"));
    // 探测确实发起，但只是草稿预览：正式缓存、发现态与任务候选都保持已保存的启用态。
    expect(fetched).toEqual(["openai"]);
    expect(cacheWrites).toEqual([]);
    expect(latest!.sources.find((state) => state.source.prefix === "openai")).toMatchObject({
      source: { enabled: true },
      discovery: { source: "live", ids: [MODEL] },
    });
    expect(availableSourceModels(BUILTIN_TABLE, latest!.sources).map((item) => item.id)).toContain(`openai/${MODEL}`);
    // 已保存（启用）的明细仍显示可选；只有本次会话的草稿预览按停用展示。
    expect(detail.querySelector(".source-model-details .source-model-list")?.textContent).toContain("可选");
    const previewDetails = [...detail.querySelectorAll(".source-model-details")].at(-1)!;
    expect(previewDetails.textContent).toContain("本次测试匹配（仅本次会话）");
    expect(previewDetails.querySelector(".source-model-list")?.textContent).toContain("已停用，不可选");
  });

  it("保存停用并换钥被拒时不会吞掉启动中的发现：来源仍启用，随后返回的发现与缓存照常发布", async () => {
    const MODEL = "gpt-image-2.6-sunburst";
    const port = createFakePort({ configuredSources: ["lzxsvn"] });
    port.core.settingsPorts.readSettings = async () => serializeSettings(DEFAULT_SETTINGS);
    port.core.settingsPorts.readModelsCache = async () => null;
    let signalFetch!: () => void;
    let releaseFetch!: () => void;
    const started = new Promise<void>((resolve) => { signalFetch = resolve; });
    const gate = new Promise<void>((resolve) => { releaseFetch = resolve; });
    port.core.settingsPorts.fetch = async () => {
      signalFetch();
      await gate;
      return {
        status: 200, headers: { get: () => "application/json" },
        text: async () => JSON.stringify({ data: [{ id: MODEL }] }),
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    port.core.settingsPorts.applySourceSettings = async () => { throw new Error("disk full"); };
    const latestRef: { current: ReturnType<typeof useSettings> | null } = { current: null };
    function Harness() { const settings = useSettings(); latestRef.current = settings; return null; }
    await renderIn(port, createElement(Harness));
    await act(async () => { await started; });
    const next = {
      ...latestRef.current!.settings,
      model_sources: latestRef.current!.settings.model_sources.map((source) => ({ ...source, enabled: false })),
    };
    let saveResult: string | null = null;
    // 换钥会进入 affectedPrefixes；若保存前就更新刷新版本号，这次被拒的保存会吞掉在途发现。
    await act(async () => { saveResult = await latestRef.current!.save(next, [{ prefix: "lzxsvn", action: "replace", key: "sk-new" }]); });
    expect(saveResult).toContain("disk full");
    expect(latestRef.current!.sources[0].source.enabled).toBe(true);
    // 停用没有保存成功，启动刷新仍是当前版本；放行后不能因一次被拒的保存而丢掉发现。
    await act(async () => { releaseFetch(); });
    await vi.waitFor(() => expect(latestRef.current?.sources[0].discovery).toMatchObject({ source: "live", ids: [MODEL] }));
    expect(latestRef.current?.sources[0].source.enabled).toBe(true);
    expect(latestRef.current?.cache.sources.lzxsvn.model_ids).toEqual([MODEL]);
  });

  it("并发：保存 A 提交中 B 刷新完成，保存合并最新状态后保留 B 的发现与缓存", async () => {
    const A_SOURCE = { prefix: "lzxsvn", base_url: "http://lzxsvn:3001", protocol: "openai-compatible" as const };
    const B_SOURCE = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" as const };
    const B_MODEL = "gpt-image-2.6-sunburst";
    const port = createFakePort({ configuredSources: ["openai"] });
    port.core.settingsPorts.readSettings = async () => serializeSettings({ ...DEFAULT_SETTINGS, model_sources: [A_SOURCE, B_SOURCE] });
    port.core.settingsPorts.readModelsCache = async () => null;
    const cacheWrites: string[] = [];
    port.core.settingsPorts.writeModelsCache = async (text) => { cacheWrites.push(text); };
    const ok = (ids: string[]) => ({
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify({ data: ids.map((id) => ({ id })) }),
      arrayBuffer: async () => new ArrayBuffer(0),
    });
    let signalBStarted!: () => void;
    let releaseBFetch!: () => void;
    const bStarted = new Promise<void>((resolve) => { signalBStarted = resolve; });
    const bGate = new Promise<void>((resolve) => { releaseBFetch = resolve; });
    const fetchedPrefixes: string[] = [];
    port.core.settingsPorts.fetch = async (_url, init) => {
      const prefix = (init as unknown as { source?: { prefix?: string } }).source?.prefix ?? "";
      fetchedPrefixes.push(prefix);
      if (prefix === "openai") { signalBStarted(); await bGate; return ok([B_MODEL]); }
      return ok(["qwen-image-3.0-pro"]);
    };
    let signalCommit!: () => void;
    let releaseCommit!: () => void;
    const commitStarted = new Promise<void>((resolve) => { signalCommit = resolve; });
    const commitGate = new Promise<void>((resolve) => { releaseCommit = resolve; });
    const applyCalls: Parameters<NonNullable<SettingsPorts["applySourceSettings"]>>[0][] = [];
    port.core.settingsPorts.applySourceSettings = async (request) => {
      applyCalls.push(request);
      signalCommit();
      await commitGate;
      return { settingsWritten: request.writeSettings, configured: { lzxsvn: true, openai: true } };
    };
    const latestRef: { current: ReturnType<typeof useSettings> | null } = { current: null };
    function Harness() { const settings = useSettings(); latestRef.current = settings; return null; }
    await renderIn(port, createElement(Harness));
    await vi.waitFor(() => expect(latestRef.current?.loaded).toBe(true));
    await act(async () => { await bStarted; });
    // B 的启动刷新停在网络探测；此时开始保存 A（更换团队网关密钥）。
    let savePromise!: Promise<string | null>;
    await act(async () => {
      savePromise = latestRef.current!.save(latestRef.current!.settings, [{ prefix: "lzxsvn", action: "replace", key: "sk-team-new" }]);
    });
    await act(async () => { await commitStarted; });
    expect(applyCalls).toHaveLength(1);
    expect(applyCalls[0]).toMatchObject({ writeSettings: true, changes: [{ prefix: "lzxsvn", action: "replace", key: "sk-team-new" }] });
    expect(latestRef.current?.sources.find((s) => s.source.prefix === "openai")?.discovery.source).toBe("none");
    // 提交仍在等待时 B 的刷新完成并发布。
    await act(async () => { releaseBFetch!(); });
    await vi.waitFor(() => expect(latestRef.current?.sources.find((s) => s.source.prefix === "openai")?.discovery).toMatchObject({ source: "live", ids: [B_MODEL] }));
    expect(latestRef.current?.cache.sources.openai?.model_ids).toEqual([B_MODEL]);
    // 放行 A 的提交：保存不能拿提交前快照把 B 的发现/缓存回退。
    let saveResult: string | null = "unset";
    await act(async () => { releaseCommit!(); saveResult = await savePromise; });
    expect(saveResult).toBeNull();
    expect(latestRef.current?.sources.find((s) => s.source.prefix === "lzxsvn")?.keyConfigured).toBe(true);
    expect(latestRef.current?.sources.find((s) => s.source.prefix === "openai")?.discovery).toMatchObject({ source: "live", ids: [B_MODEL] });
    expect(latestRef.current?.cache.sources.openai?.model_ids).toEqual([B_MODEL]);
    expect(JSON.parse(cacheWrites.at(-1)!).sources.openai.model_ids).toEqual([B_MODEL]);
    // 保存后 A 用正式凭据刷新，B 的发现仍在。
    await vi.waitFor(() => expect(latestRef.current?.sources.find((s) => s.source.prefix === "lzxsvn")?.discovery.source).toBe("live"));
    expect(latestRef.current?.sources.find((s) => s.source.prefix === "openai")?.discovery).toMatchObject({ source: "live", ids: [B_MODEL] });
    expect(fetchedPrefixes).toContain("lzxsvn");
  });

  it("并发：旧刷新写盘等待中换钥/保存，旧结果不发布且共用队列最终落新缓存", async () => {
    const OLD_MODEL = "qwen-image-3.0-pro";
    const NEW_MODEL = "gpt-image-2.6-flare";
    const port = createFakePort({ configuredSources: ["lzxsvn"] });
    port.core.settingsPorts.readSettings = async () => serializeSettings(DEFAULT_SETTINGS);
    port.core.settingsPorts.readModelsCache = async () => null;
    const cacheWrites: string[] = [];
    let signalFirstWrite!: () => void;
    let releaseFirstWrite!: () => void;
    const firstWriteStarted = new Promise<void>((resolve) => { signalFirstWrite = resolve; });
    const firstWriteGate = new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
    let writeCalls = 0;
    port.core.settingsPorts.writeModelsCache = async (text) => {
      writeCalls++;
      cacheWrites.push(text);
      if (writeCalls === 1) { signalFirstWrite(); await firstWriteGate; }
    };
    const ok = (ids: string[]) => ({
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify({ data: ids.map((id) => ({ id })) }),
      arrayBuffer: async () => new ArrayBuffer(0),
    });
    let fetchCalls = 0;
    let releaseNewFetch!: () => void;
    const newFetchGate = new Promise<void>((resolve) => { releaseNewFetch = resolve; });
    port.core.settingsPorts.fetch = async (_url, init) => {
      const prefix = (init as unknown as { source?: { prefix?: string } }).source?.prefix;
      if (prefix !== "lzxsvn") return ok([]);
      fetchCalls++;
      if (fetchCalls === 1) return ok([OLD_MODEL]);
      await newFetchGate;
      return ok([NEW_MODEL]);
    };
    const latestRef: { current: ReturnType<typeof useSettings> | null } = { current: null };
    function Harness() { const settings = useSettings(); latestRef.current = settings; return null; }
    await renderIn(port, createElement(Harness));
    await vi.waitFor(() => expect(latestRef.current?.loaded).toBe(true));
    await act(async () => { await firstWriteStarted; });
    // 旧刷新已完成探测并把旧发现合入 cacheRef，正卡在写盘等待。
    expect(latestRef.current?.sources[0].discovery.source).toBe("none");
    expect(writeCalls).toBe(1);
    const initialRevision = latestRef.current?.sources[0].credentialRevision;
    expect(initialRevision).toBeTruthy();
    let savePromise!: Promise<string | null>;
    await act(async () => {
      savePromise = latestRef.current!.save(latestRef.current!.settings, [{ prefix: "lzxsvn", action: "replace", key: "sk-rotated" }]);
    });
    await vi.waitFor(() => {
      expect(latestRef.current?.sources[0].keyConfigured).toBe(true);
      expect(latestRef.current?.sources[0].discovery).toEqual({ source: "none" });
      expect(latestRef.current?.sources[0].credentialRevision).toBeTruthy();
      expect(latestRef.current?.sources[0].credentialRevision).not.toBe(initialRevision);
    });
    // 保存已发布新状态并把新缓存排进队列；旧写盘未结束时第二次写盘不得抢跑。
    expect(writeCalls).toBe(1);
    expect(latestRef.current?.cache.sources).toEqual({});
    // 放行旧写盘：旧刷新写完再次校验发现版本已失效，不发布旧发现；随后保存的缓存写入落盘。
    let saveResult: string | null = "unset";
    await act(async () => { releaseFirstWrite!(); saveResult = await savePromise; });
    expect(saveResult).toBeNull();
    expect(latestRef.current?.sources[0].discovery.source).toBe("none");
    expect(latestRef.current?.cache.sources).toEqual({});
    expect(writeCalls).toBe(2);
    expect(cacheWrites[1]).not.toContain(OLD_MODEL);
    expect(JSON.parse(cacheWrites[1]).sources.lzxsvn).toBeUndefined();
    // 保存后用新密钥发起的刷新仍停在探测；此时旧发现绝不能回来。
    await vi.waitFor(() => expect(fetchCalls).toBe(2));
    expect(latestRef.current?.sources[0].discovery.source).toBe("none");
    await act(async () => { releaseNewFetch!(); });
    await vi.waitFor(() => expect(latestRef.current?.sources[0].discovery).toMatchObject({ source: "live", ids: [NEW_MODEL] }));
    await vi.waitFor(() => expect(writeCalls).toBe(3));
    expect(JSON.parse(cacheWrites.at(-1)!).sources.lzxsvn.model_ids).toEqual([NEW_MODEL]);
    expect(latestRef.current?.cache.sources.lzxsvn.model_ids).toEqual([NEW_MODEL]);
  });
});
