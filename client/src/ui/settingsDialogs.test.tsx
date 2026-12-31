// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, serializeSettings } from "../core/settings";
import { BUILTIN_TABLE } from "../core/capabilities";
import type { Usage } from "../shell/port";
import { createFakePort, type FakePort } from "../shell/testing/fakePort";
import { DataRootSection } from "./DataRootSection";
import { diagnosticsMessageOf } from "./DiagnosticsSection";
import { AppOverlays } from "./appDialogs";
import { ShellProvider } from "./shell";
import { UsageLimitRow } from "./UsageLimitRow";
import { UsageRecycle } from "./UsageRecycle";
import { UsageSection } from "./UsageSection";
import { useUsageLimit } from "./useUsageLimit";
import { emptySnapshot } from "../core/update";
import { UpdateToolbarControl } from "./UpdateToolbarControl";
import { useUpdateActions } from "./useUpdate";
import { ModelSourcesProvider, useModelSourcesView, type ModelSourcesController, type ModelSourcesSnapshot } from "../slices/modelSources";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

const renderIn = (port: FakePort, el: ReturnType<typeof createElement>) =>
  act(async () => root.render(createElement(ShellProvider, {
    port,
    children: createElement(ModelSourcesProvider, { port: port.core.modelSources, table: BUILTIN_TABLE, children: el }),
  })));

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

const dataRootActions = () => ({ guard: () => ({ pending: 0, packBusy: false, moving: false }), prepare: async () => undefined, finish: vi.fn(), rebaseUiState: async () => undefined });

describe("设置、诊断、数据根与用量界面", () => {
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

    await renderIn(port, createElement(DataRootSection, { actions: dataRootActions() }));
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

  it("AppOverlays 等设置加载后才挂载切片设置弹窗，并通过具名插槽注入数据根、诊断与用量", async () => {
    const port = createFakePort({ configuredSources: ["lzxsvn"], diagnosticsOutcome: { kind: "saved", bytes: 42 } });
    port.usage.usage = async () => sampleUsage();
    let releaseRead!: (text: string | null) => void;
    const readGate = new Promise<string | null>((resolve) => { releaseRead = resolve; });
    port.core.modelSources.vault.readSettings = () => readGate;
    const onClose = vi.fn();
    const latestRef: { current: { controller: ModelSourcesController; snapshot: ModelSourcesSnapshot } | null } = { current: null };
    function Harness() {
      const { controller, snapshot } = useModelSourcesView();
      latestRef.current = { controller, snapshot };
      return createElement(AppOverlays, {
        settingsOpen: true, onSettingsClose: onClose,
        changelogOpen: false, version: "9.9.9", onChangelogClose: vi.fn(), build: "",
        feedbackOpen: false, onFeedbackClose: vi.fn(), feedbackBoardName: "",
        confirm: null, onConfirmCancel: vi.fn(), onConfirm: vi.fn(),
        sendText: null, onCopyText: vi.fn(), onSendTextClose: vi.fn(),
        packDialog: null, toastText: null, dataRoot: dataRootActions(),
      });
    }
    await renderIn(port, createElement(Harness));
    expect(container.querySelector(".settings-dialog")).toBeNull();
    const staleSave = await latestRef.current!.controller.save(latestRef.current!.snapshot.settings, [{ prefix: "lzxsvn", action: "replace", key: "sk-stale" }]);
    expect(staleSave).toContain("尚未加载完成");
    expect(port.modelSourcesTest.settingsText()).toBeNull();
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
    expect(container.textContent).toContain("数据位置");
    expect(container.textContent).toContain("排障信息");
    expect(container.textContent).toContain("容量提醒阈值");
    const clickBtn = async (text: string) => {
      const btn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text)) as HTMLButtonElement;
      expect(btn).toBeTruthy();
      await act(async () => btn.click());
    };
    const teamRow = container.querySelector('.source-overview-row[data-source-prefix="lzxsvn"]') as HTMLElement;
    await act(async () => [...teamRow.querySelectorAll("button")].find((button) => button.textContent === "编辑")!.click());
    await clickBtn("测试连接并刷新模型");
    await vi.waitFor(() => expect(container.textContent).toContain("连接成功，上游返回 0 个模型"));
    expect(port.modelSourcesTest.probeLog().at(-1)).toMatchObject({ prefix: "lzxsvn", baseUrl: "http://lzxsvn:3001", credential: "stored" });
    await clickBtn("导出诊断包");
    expect(port.calls.exportDiagnostics).toBe(1);
    expect(container.textContent).toContain("42 字节");
    await clickBtn("清除密钥");
    expect((await port.core.modelSources.vault.credentialFacts(["lzxsvn"])).lzxsvn.configured).toBe(false);
    await act(async () => (container.querySelector(".modal-foot button.primary") as HTMLButtonElement).click());
    await vi.waitFor(() => expect(onClose).toHaveBeenCalled());
    const saved = JSON.parse(port.modelSourcesTest.settingsText() ?? "{}");
    expect(saved.concurrency).toBe(7);
    expect(saved.model_sources.map((source: { prefix: string }) => source.prefix)).toEqual(["lzxsvn", "openai"]);
    expect(diagnosticsMessageOf({ kind: "cancelled" })).toContain("取消");
    expect(diagnosticsMessageOf({ kind: "failed", message: "bad" })).toBe("bad");
  });

  it.each([
    ["较新设置", '{"format_version":99}', "更新版本"],
    ["损坏设置", '{"format_version":1,"model_sources":"bad"}', "无法解析"],
  ] as const)("延迟读取：未加载时立即拒绝保存，加载后识别%s且不写入凭据", async (_label, existingText, expectedProblem) => {
    const port = createFakePort({ configuredSources: ["lzxsvn", "openai"] });
    let releaseRead!: (text: string | null) => void;
    const readGate = new Promise<string | null>((resolve) => { releaseRead = resolve; });
    port.core.modelSources.vault.readSettings = () => readGate;
    const latestRef: { current: { controller: ModelSourcesController; snapshot: ModelSourcesSnapshot } | null } = { current: null };
    function Harness() {
      const { controller, snapshot } = useModelSourcesView();
      latestRef.current = { controller, snapshot };
      return null;
    }
    await renderIn(port, createElement(Harness));
    expect(latestRef.current?.snapshot.loaded).toBe(false);
    let result: string | null = null;
    await act(async () => {
      result = await latestRef.current!.controller.save(latestRef.current!.snapshot.settings, [{ prefix: "lzxsvn", action: "replace", key: "sk-stale-draft" }]);
    });
    expect(result).toContain("尚未加载完成");
    expect([port.modelSourcesTest.settingsText(), port.calls.writeApiKeyForSource, port.calls.deleteApiKeyForSource]).toEqual([null, [], []]);
    await act(async () => { releaseRead(existingText); });
    await vi.waitFor(() => expect(latestRef.current?.snapshot.loaded).toBe(true));
    expect(latestRef.current?.snapshot.fileProblem).toContain(expectedProblem);
    expect([port.modelSourcesTest.settingsText(), port.calls.writeApiKeyForSource, port.calls.deleteApiKeyForSource]).toEqual([null, [], []]);
  });
});
