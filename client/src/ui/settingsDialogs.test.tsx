// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, serializeSettings } from "../core/settings";
import { BUILTIN_TABLE } from "../core/capabilities";
import type { Usage } from "../slices/usage";
import { createFakePort, type FakePort } from "../shell/testing/fakePort";
import { DataRootProvider } from "../slices/dataRoot/context";
import { FeedbackProvider } from "../slices/feedback/context";
import { AppOverlays } from "./appDialogs";
import { ShellProvider } from "./shell";
import { ModelSourcesProvider, useModelSourcesView, type ModelSourcesController, type ModelSourcesSnapshot } from "../slices/modelSources";
import { UsageProvider } from "../slices/usage";
import { BoardPackController, BoardPackProvider } from "../slices/boardPack";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

const dataRootWorkbench = {
  pendingTasks: () => 0,
  packBusy: () => false,
  flushBoards: async () => undefined,
  hasUnsavedChanges: () => false,
  setSubmissionGuard: () => undefined,
};

const renderIn = (port: FakePort, el: ReturnType<typeof createElement>) => {
  const pack = new BoardPackController(port.pack, { flushAll: async () => undefined, getBoard: () => null, boardFileName: () => null, openImportedBoard: async () => undefined });
  return act(async () => root.render(createElement(ShellProvider, {
    port,
    children: createElement(BoardPackProvider, {
      controller: pack,
      children: createElement(DataRootProvider, {
      host: port.dataRoot,
      confirm: (text: string) => port.ui.ask(text),
      reload: () => undefined,
      notify: () => undefined,
      preferences: port.uiState.workbench,
      workbench: dataRootWorkbench,
      children: createElement(UsageProvider, {
        host: port.usage,
        enabled: true,
        children: createElement(ModelSourcesProvider, {
        port: port.core.modelSources, table: BUILTIN_TABLE,
        children: createElement(FeedbackProvider, {
          feedback: port.feedback, diagnostics: port.diagnostics,
          media: { pickImages: port.media.pickImages, copyText: port.media.copyText },
          openExternal: port.ui.openExternal, enabled: port.features.feedback,
          version: '9.9.9', build: '9.9.9', boardName: '', children: el,
        }),
      }),
      }),
    }),
    }),
  })));
};

const sampleUsage = (patch: Partial<Usage> = {}): Usage => ({
  total_bytes: 2048, boards_bytes: 1024, meta_bytes: 256, last_access: 1700000000,
  by_date: [{ date: "2026-01-01", bytes: 1024 }], unreferenced: [{ dir: "2026-01-01/t1", bytes: 1024, last_write: 1 }],
  unreadable_board: null, limit_bytes: 4096, limit_level: "warn", ...patch,
});

describe("设置、诊断、数据根与用量界面", () => {
  it("AppOverlays 等设置加载后才挂载切片设置弹窗，并通过具名插槽直挂数据根、诊断与用量", async () => {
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
        version: "9.9.9",
        confirm: null, onConfirmCancel: vi.fn(), onConfirm: vi.fn(),
        sendText: null, onCopyText: vi.fn(), onSendTextClose: vi.fn(),
        toastText: null,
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
