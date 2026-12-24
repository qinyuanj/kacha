// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, serializeSettings, type SettingsPorts } from "../core/settings";
import type { Usage } from "../shell/port";
import { createFakePort, type FakePort } from "../shell/testing/fakePort";
import { DataRootSection } from "./DataRootSection";
import { diagnosticsMessageOf } from "./DiagnosticsSection";
import { SettingsPanel } from "./SettingsPanel";
import { ShellProvider } from "./shell";
import { UsageLimitRow } from "./UsageLimitRow";
import { UsageRecycle } from "./UsageRecycle";
import { UsageSection } from "./UsageSection";
import {
  connectionResultOf, discoveryApplies, fileProblemOf, initialSettingsState, keyOnlyState,
  loadedState, loadSettingsState, refreshModelsState, savedState, saveProblemOf, saveSettingsState, setThemeState,
} from "./useSettingsOps";
import { useUsageLimit } from "./useUsageLimit";
import { emptySnapshot } from "../core/update";
import { UpdateToolbarControl } from "./UpdateToolbarControl";
import { useUpdateActions } from "./useUpdate";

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
  it("SettingsPanel 渲染、测试连接、保存、清密钥与诊断导出", async () => {
    const port = createFakePort({ diagnosticsOutcome: { kind: "saved", bytes: 42 } });
    port.usage.usage = async () => sampleUsage();
    const save = vi.fn(async () => null);
    const testConnection = vi.fn(async () => ({ ok: true as const, count: 3 }));
    const onClose = vi.fn();
    const settings = {
      loaded: true, file: "ok" as const, fileProblem: "warn", settings: DEFAULT_SETTINGS,
      apiKey: "sk-1", keyPersistence: "persisted" as const, discovery: { source: "none" as const },
      save, testConnection, setTheme: vi.fn(),
    };
    const dataRoot = { guard: () => ({ pending: 0, packBusy: false, moving: false }), prepare: async () => undefined, finish: vi.fn() };
    await renderIn(port, createElement(SettingsPanel, { settings: settings as never, onClose, dataRoot }));

    const clickBtn = async (text: string) => {
      const btn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text))!;
      await act(async () => btn.click());
    };
    await clickBtn("测试连接");
    expect(testConnection).toHaveBeenCalled();
    await clickBtn("导出诊断包");
    expect(port.calls.exportDiagnostics).toBe(1);
    expect(container.textContent).toContain("42 字节");
    await clickBtn("清除密钥");
    expect(save).toHaveBeenCalledWith(DEFAULT_SETTINGS, "");
    await act(async () => (container.querySelector(".modal-foot button.primary") as HTMLButtonElement).click());
    expect(onClose).toHaveBeenCalled();
    expect(diagnosticsMessageOf({ kind: "cancelled" })).toContain("取消");
    expect(diagnosticsMessageOf({ kind: "failed", message: "bad" })).toBe("bad");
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

    await renderIn(port, createElement(DataRootSection, { actions: { guard: () => ({ pending: 0, packBusy: false, moving: false }), prepare: async () => undefined, finish: vi.fn() } }));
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

  it("useSettingsOps 读写、保存、主题写回与刷新模型", async () => {
    const ports: SettingsPorts = {
      readSettings: async () => serializeSettings(DEFAULT_SETTINGS),
      defaultBaseUrl: async () => DEFAULT_SETTINGS.base_url,
      writeSettings: vi.fn(async () => undefined),
      readModelsCache: async () => null,
      writeModelsCache: vi.fn(async () => undefined),
      readApiKey: async () => "sk-old",
      writeApiKey: vi.fn(async () => undefined),
      deleteApiKey: vi.fn(async () => undefined),
      fetch: vi.fn(async () => ({ status: 200, headers: { get: () => "application/json" }, text: async () => '{"data":[{"id":"qwen-image-3.0-pro"}]}', arrayBuffer: async () => new ArrayBuffer(0) })),
      now: () => new Date(0),
      log: vi.fn(),
    };
    const { state } = await loadSettingsState(ports);
    expect(state.loaded).toBe(true);
    expect(initialSettingsState().loaded).toBe(false);
    expect(fileProblemOf({ kind: "corrupt", settings: DEFAULT_SETTINGS, reason: "bad" })).toContain("bad");
    expect(fileProblemOf({ kind: "newer", settings: DEFAULT_SETTINGS, version: 9 })).toContain("更新版本");
    expect((await setThemeState(ports, state, "dark")).settings.theme).toBe("dark");
    expect((await setThemeState(ports, initialSettingsState(), "dark")).loaded).toBe(false);
    expect(discoveryApplies("https://a.test/", "https://a.test")).toBe(true);
    expect(loadedState({ kind: "ok", settings: DEFAULT_SETTINGS }, "k", "persisted", null).apiKey).toBe("k");
    expect(connectionResultOf({ ok: true, cache: { base_url: "x", fetched_at: "0", model_ids: ["a"] } })).toEqual({ ok: true, count: 1 });
    expect(connectionResultOf({ ok: false, message: null })).toEqual({ ok: false, message: "连接测试失败" });
    expect(saveProblemOf({ ok: true, settingsWritten: true, keyPersistence: "persisted" })).toBeNull();
    expect(saveProblemOf({ ok: false, error: "io" })).toContain("io");
    expect(keyOnlyState(state, "k2", "session").apiKey).toBe("k2");
    expect(savedState(state, DEFAULT_SETTINGS, "k2", "persisted", true, null).discovery.source).toBe("none");
    expect((await saveSettingsState(ports, state, { ...DEFAULT_SETTINGS, base_url: "https://new.test" }, "sk-new")).ok).toBe(true);
    expect((await refreshModelsState(ports, null, "https://a.test", "sk-1")).result.ok).toBe(true);
  });
});
