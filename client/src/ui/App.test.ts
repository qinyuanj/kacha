// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { newBoard, serializeBoard, type Board, type ResultNode } from "../core/board";
import { BUILTIN_TABLE } from "../core/capabilities";
import { DEFAULT_SETTINGS, serializeSettings, type SourceState } from "../core/settings";
import { REMOTE_TASK_FILE } from "../core/remoteTask";
import type { ResumeRequest } from "../core/runner";
import { readOutcome, TASK_RECORD_FILE, taskFilePath } from "../core/taskDir";
import { PNG_1X1_OPAQUE } from "../core/testing/imageFixtures";
import { makeTestVideoModelRaw, TEST_VIDEO_MODEL_ID, TEST_VIDEO_REQUEST_SHAPE } from "../core/testing/videoCapabilities";
import { registerTestVideoProtocol, TEST_VIDEO_TASKS_PREFIX } from "../core/testing/videoProtocol";
import { THEME_MIRROR_KEY } from "../core/theme";
import { emptySnapshot } from "../slices/update";
import { VIDEO_RESULT_FILE } from "../core/videoRun";
import { PortError, type BoardListing } from "../shell/port";
import { createFakePort, type FakePort } from "../shell/testing/fakePort";
import { ShellProvider } from "./shell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const canvas = vi.hoisted(() => ({ props: null as Record<string, unknown> | null }));
vi.mock("./BoardCanvas", async () => {
  const { createElement: h } = await import("react");
  const { useModelSourcesView } = await import("../slices/modelSources");
  return {
    BoardCanvas: (props: Record<string, unknown>) => {
      const view = useModelSourcesView();
      canvas.props = {
        ...props,
        sources: view.sources,
        discovery: view.discovery,
        concurrency: view.concurrency,
        awaitingResume: (request: { remote: { model: string; source_prefix?: string } }) =>
          view.needsSourceKeyForResume(request.remote.model, request.remote),
        favoriteModels: view.favorites,
        onToggleFavoriteModel: view.toggleFavorite,
        apiKeyConfigured: view.apiKeyConfigured,
      };
      return h("div", { className: "canvas-stub" });
    },
  };
});

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  canvas.props = null;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

const listing = (boards: BoardListing["boards"] = []): BoardListing => ({
  boards, slots: { used: boards.filter((b) => !b.archived).length, total: 20 }, size_lines: { warn: 500, alert: 1000 },
});

const renderApp = (port: FakePort) =>
  act(async () => root.render(createElement(ShellProvider, { port, children: createElement(App) })));

const clickBtn = async (text: string) => {
  const btn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text))!;
  await act(async () => btn.click());
};

describe("App 工作台集成", () => {
  it("冷启动恢复标签、新建画板、设置/画板列表/反馈/更新说明/画板包菜单", async () => {
    const bPath = "/~/画板/已有.ugcboard.json";
    const port = createFakePort({
      boards: [{ path: bPath, main: serializeBoard(newBoard("已有")), version: "v1" }],
    });
    port.updateTest.setSnapshot({ ...emptySnapshot(), phase: "ready", version: "9.9.9", verified: true, installable: true });
    port.meta.readUiState = async () => JSON.stringify({ open_boards: [bPath, "/~/画板/不存在.ugcboard.json"], active_board: bPath, last_seen_version: "1.0.0" });
    port.board.list = async () => listing([{ name: "已有.ugcboard.json", path: bPath, archived: false, bytes: 10 }]);
    port.usage.usage = async () => ({ total_bytes: 2000, boards_bytes: 1000, meta_bytes: 100, last_access: 1, by_date: [], unreferenced: [], unreadable_board: null, limit_bytes: 1000, limit_level: "alert" });

    await renderApp(port);
    expect(container.textContent).toContain("已有");
    expect(container.textContent).toContain("管理画板");

    // 开关高级设置、反馈、更新说明与画板包菜单
    await act(async () => (container.querySelector('button[aria-label="高级设置"]') as HTMLButtonElement).click());
    expect(container.querySelector(".settings-dialog")).not.toBeNull();
    await act(async () => (container.querySelector('.settings-dialog button[aria-label="关闭"]') as HTMLButtonElement).click());

    await clickBtn("反馈");
    expect(container.querySelector("#feedback-title")).not.toBeNull();
    await act(async () => (container.querySelector('button[aria-label="关闭反馈"]') as HTMLButtonElement).click());

    await clickBtn("画板列表");
    expect(container.querySelector('[aria-label="画板列表"]')).not.toBeNull();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });

    await clickBtn("画板包");
    expect(container.querySelector('[role="menuitem"]')).not.toBeNull();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });

    // 稍后推迟自动更新
    const defer = [...container.querySelectorAll("button")].find((b) => b.textContent === "稍后");
    if (defer) await act(async () => defer.click());
  });

  it("主题切换同步文档根、首帧镜像、原生壳与设置文件，旧 system 迁为浅色", async () => {
    const port = createFakePort();
    port.modelSourcesTest.seedSettings(JSON.stringify({ format_version: 1, base_url: "https://gw.test", concurrency: 3, theme: "system" }));
    port.board.list = async () => listing();

    await renderApp(port);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(canvas.props?.theme).toBe("light");

    await act(async () => (container.querySelector(".theme-switch") as HTMLButtonElement).click());
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_MIRROR_KEY)).toBe("dark");
    expect(port.calls.nativeTheme.at(-1)).toBe("dark");
    await vi.waitFor(() => expect(JSON.parse(port.modelSourcesTest.settingsText() ?? "{}").theme).toBe("dark"));
  });

  it("更新横幅 8 秒自动消失并把当前版本持久化到 uiState，同版本重新挂载不再弹出", async () => {
    vi.useFakeTimers();
    try {
      const bPath = "/~/画板/已读测试.ugcboard.json";
      const port = createFakePort({
        boards: [{ path: bPath, main: serializeBoard(newBoard("已读测试")), version: "v1" }],
      });
      port.meta.readUiState = async () => JSON.stringify({ open_boards: [bPath], active_board: bPath, last_seen_version: "1.0.0" });
      port.board.list = async () => listing([{ name: "已读测试.ugcboard.json", path: bPath, archived: false, bytes: 10 }]);

      const renderVersioned = (p: FakePort) =>
        act(async () => root.render(createElement(ShellProvider, { port: p, children: createElement(App, { version: "9.9.9" }) })));
      await renderVersioned(port);
      const banner = container.querySelector(".update-notice");
      expect(banner).not.toBeNull();
      expect(banner?.textContent).toContain("已更新到 9.9.9");

      await act(async () => { vi.advanceTimersByTime(7999); });
      expect(container.querySelector(".update-notice")).not.toBeNull();
      await act(async () => { vi.advanceTimersByTime(1); });
      await act(async () => { await Promise.resolve(); });

      expect(container.querySelector(".update-notice")).toBeNull();
      const persisted = port.calls.uiStateWrites.at(-1);
      expect(persisted).toBeTruthy();
      expect(JSON.parse(persisted!).last_seen_version).toBe("9.9.9");

      await act(async () => root.unmount());
      root = createRoot(container);
      const relaunchedPort = createFakePort({
        boards: [{ path: bPath, main: serializeBoard(newBoard("已读测试")), version: "v1" }],
      });
      relaunchedPort.meta.readUiState = async () => persisted!;
      relaunchedPort.board.list = async () => listing([{ name: "已读测试.ugcboard.json", path: bPath, archived: false, bytes: 10 }]);
      await renderVersioned(relaunchedPort);
      expect(container.querySelector(".update-notice")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("模型收藏只写入本机 ui-state 并在重启后恢复，同时保留未知偏好字段", async () => {
    const bPath = "/~/画板/收藏持久化.ugcboard.json";
    const gpt = "openai/gpt-image-2.6-sunburst";
    const qwen = "lzxsvn/qwen-image-3.0-pro";
    const initial = JSON.stringify({
      open_boards: [bPath],
      active_board: bPath,
      last_seen_version: "1.9.13",
      favorite_models: [qwen, gpt],
      future_toggle: true,
      nested_pref: { density: "compact", columns: [1, 2] },
    });
    const port = createFakePort({
      boards: [{ path: bPath, main: serializeBoard(newBoard("收藏持久化")), version: "v1" }],
    });
    port.meta.readUiState = async () => initial;
    port.board.list = async () => listing([{ name: "收藏持久化.ugcboard.json", path: bPath, archived: false, bytes: 10 }]);

    await renderApp(port);
    expect(canvas.props?.favoriteModels).toEqual([qwen, gpt]);
    const toggle = canvas.props?.onToggleFavoriteModel as (id: string) => void;
    expect(typeof toggle).toBe("function");
    await act(async () => {
      toggle(gpt);
      await Promise.resolve();
    });
    const persisted = port.calls.uiStateWrites.at(-1);
    expect(persisted).toBeTruthy();
    expect(JSON.parse(persisted!)).toMatchObject({
      open_boards: [bPath],
      active_board: bPath,
      last_seen_version: "1.9.13",
      favorite_models: [qwen],
      future_toggle: true,
      nested_pref: { density: "compact", columns: [1, 2] },
    });
    expect(port.calls.write).toEqual([]);
    expect(port.calls.writeApiKeyForSource).toEqual([]);
    expect(port.calls.deleteApiKeyForSource).toEqual([]);

    // 模拟退出后重启：新实例只从本机 ui-state 恢复收藏，再收藏另一个完整来源标识。
    await act(async () => root.unmount());
    root = createRoot(container);
    const relaunched = createFakePort({
      boards: [{ path: bPath, main: serializeBoard(newBoard("收藏持久化")), version: "v1" }],
    });
    relaunched.meta.readUiState = async () => persisted!;
    relaunched.board.list = async () => listing([{ name: "收藏持久化.ugcboard.json", path: bPath, archived: false, bytes: 10 }]);
    await renderApp(relaunched);
    expect(canvas.props?.favoriteModels).toEqual([qwen]);
    const toggleAgain = canvas.props?.onToggleFavoriteModel as (id: string) => void;
    await act(async () => {
      toggleAgain(gpt);
      await Promise.resolve();
    });
    expect(JSON.parse(relaunched.calls.uiStateWrites.at(-1)!)).toMatchObject({
      favorite_models: [qwen, gpt],
      future_toggle: true,
      nested_pref: { density: "compact", columns: [1, 2] },
    });
    expect(relaunched.calls.write).toEqual([]);
    expect(relaunched.calls.writeApiKeyForSource).toEqual([]);
    expect(relaunched.calls.deleteApiKeyForSource).toEqual([]);
  });

  it("启动读取 ui-state 失败时不写回空偏好；显式收藏重读磁盘合并并恢复持久化，文件缺失（null）仍正常持久化", async () => {
    const bPath = "/~/画板/读取失败.ugcboard.json";
    const gpt = "openai/gpt-image-2.6-sunburst";
    const qwen = "lzxsvn/qwen-image-3.0-pro";
    const flash = "lzxsvn/doubao-seedream-5-0-flash-260915";
    let diskText = JSON.stringify({
      open_boards: [bPath],
      active_board: bPath,
      last_seen_version: "1.9.13",
      favorite_models: [qwen],
      future_toggle: true,
      nested_pref: { density: "compact", columns: [1, 2] },
    });
    let failRead = true;
    const failed = createFakePort({
      boards: [{ path: bPath, main: serializeBoard(newBoard("读取失败")), version: "v1" }],
    });
    failed.meta.readUiState = async () => {
      if (failRead) throw new PortError({ kind: "failed", code: "local", message: "拒绝访问", status: 0 });
      return diskText;
    };
    const baseWrite = failed.meta.writeUiState;
    failed.meta.writeUiState = async (text) => { diskText = text; await baseWrite(text); };
    failed.board.list = async () => listing([{ name: "读取失败.ugcboard.json", path: bPath, archived: false, bytes: 10 }]);
    await renderApp(failed);
    await act(async () => { await Promise.resolve(); });
    expect(failed.calls.uiStateWrites).toEqual([]);

    const toggle = canvas.props?.onToggleFavoriteModel as (id: string) => void;
    await act(async () => { toggle(gpt); });
    expect(canvas.props?.favoriteModels).toEqual([gpt]);
    await vi.waitFor(() => expect(container.querySelector(".toast")?.textContent).toContain("读取界面偏好失败"));
    expect(failed.calls.uiStateWrites).toEqual([]);

    failRead = false;
    await act(async () => { toggle(flash); });
    await vi.waitFor(() => expect(failed.calls.uiStateWrites.length).toBeGreaterThan(0));
    expect(canvas.props?.favoriteModels).toEqual([qwen, gpt, flash]);
    const persisted = JSON.parse(failed.calls.uiStateWrites.at(-1)!);
    expect(persisted).toMatchObject({
      open_boards: [bPath],
      active_board: bPath,
      last_seen_version: "1.9.13",
      favorite_models: [qwen, gpt, flash],
      future_toggle: true,
      nested_pref: { density: "compact", columns: [1, 2] },
    });
    expect(failed.calls.writeApiKeyForSource).toEqual([]);

    await act(async () => root.unmount());
    root = createRoot(container);
    const missing = createFakePort({
      boards: [{ path: bPath, main: serializeBoard(newBoard("读取失败")), version: "v1" }],
    });
    missing.meta.readUiState = async () => null;
    missing.board.list = async () => listing([{ name: "读取失败.ugcboard.json", path: bPath, archived: false, bytes: 10 }]);
    await renderApp(missing);
    await vi.waitFor(() => expect(missing.calls.uiStateWrites.length).toBeGreaterThan(0));
  });

  it("收藏初读遇到一次临时失败后，工作台成功读盘即校准星标，不把空收藏当成可操作状态", async () => {
    const bPath = "/~/画板/初读校准.ugcboard.json";
    const gpt = "openai/gpt-image-2.6-sunburst";
    let uiReads = 0;
    let releaseOverride!: () => void;
    const overrideGate = new Promise<void>((resolve) => { releaseOverride = resolve; });
    const disk = JSON.stringify({ open_boards: [bPath], active_board: bPath, favorite_models: [gpt] });
    const port = createFakePort({
      boards: [{ path: bPath, main: serializeBoard(newBoard("初读校准")), version: "v1" }],
    });
    port.meta.readCapabilityOverride = async () => { await overrideGate; return null; };
    port.meta.readUiState = async () => {
      uiReads += 1;
      if (uiReads === 1) throw new PortError({ kind: "failed", code: "local", message: "临时读取失败", status: 0 });
      return disk;
    };
    port.board.list = async () => listing([{ name: "初读校准.ugcboard.json", path: bPath, archived: false, bytes: 10 }]);
    await renderApp(port);
    await vi.waitFor(() => expect(uiReads).toBe(1));
    await act(async () => { releaseOverride(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    await vi.waitFor(() => expect(canvas.props?.favoriteModels).toEqual([gpt]));
    // 首次点击前星标已校准：此时点击是显式取消收藏，而不是把空快照当成磁盘状态去 toggle-merge。
    const toggle = canvas.props?.onToggleFavoriteModel as (id: string) => void;
    await act(async () => { toggle(gpt); });
    await vi.waitFor(() => {
      const persisted = JSON.parse(port.calls.uiStateWrites.at(-1) ?? "{}") as { favorite_models?: string[] };
      expect(persisted.favorite_models ?? []).toEqual([]);
    });
  });

  it("启动读取失败后，回退空白画板不会覆盖已恢复的原活动画板", async () => {
    const b1 = "/~/画板/恢复一.ugcboard.json";
    const blank = "/~/画板/原空白.ugcboard.json";
    const b2 = "/~/画板/恢复二.ugcboard.json";
    const diskUi = JSON.stringify({ open_boards: [b1, blank, b2], active_board: b2 });
    let uiReads = 0;
    let releaseCredential!: () => void;
    const credentialGate = new Promise<void>((resolve) => { releaseCredential = resolve; });
    let releaseCreate!: () => void;
    const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
    const port = createFakePort({
      boards: [
        { path: b1, main: serializeBoard(newBoard("恢复一")), version: "v1" },
        { path: blank, main: serializeBoard(newBoard()), version: "v1" },
        { path: b2, main: serializeBoard(newBoard("恢复二")), version: "v1" },
      ],
    });
    port.meta.readUiState = async () => {
      uiReads += 1;
      if (uiReads === 1) throw new PortError({ kind: "failed", code: "local", message: "临时读取失败", status: 0 });
      return diskUi;
    };
    const credentialFacts = port.core.modelSources.vault.credentialFacts;
    port.core.modelSources.vault.credentialFacts = async (prefixes) => {
      await credentialGate;
      return credentialFacts(prefixes);
    };
    const baseWrite = port.board.write;
    let createWrites = 0;
    port.board.write = async (path, text, opts) => {
      if (opts?.createOnly) {
        createWrites += 1;
        await createGate;
      }
      await baseWrite(path, text, opts);
    };
    port.board.list = async () => listing([
      { name: "恢复一.ugcboard.json", path: b1, archived: false, bytes: 10 },
      { name: "原空白.ugcboard.json", path: blank, archived: false, bytes: 10 },
      { name: "恢复二.ugcboard.json", path: b2, archived: false, bytes: 10 },
    ]);
    await renderApp(port);
    await vi.waitFor(() => expect(uiReads).toBe(1));
    await act(async () => { releaseCredential(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    // 切片启动收藏读取成功、共享协调器装载后，恢复流程先于回退 createOnly 写盘完成。
    await vi.waitFor(() => {
      const writes = port.calls.uiStateWrites;
      expect(writes.length).toBeGreaterThan(0);
      expect(JSON.parse(writes.at(-1)!).active_board).toBe(b2);
    });
    await vi.waitFor(() => expect(createWrites).toBeGreaterThan(0));
    const writesBeforeRelease = port.calls.uiStateWrites.length;
    await act(async () => { releaseCreate(); await new Promise((resolve) => setTimeout(resolve, 0)); });
    await vi.waitFor(() => expect(port.calls.uiStateWrites.length).toBeGreaterThan(writesBeforeRelease));
    const finalState = JSON.parse(port.calls.uiStateWrites.at(-1)!) as { active_board?: string; open_boards?: string[] };
    expect(finalState).toMatchObject({ active_board: b2, open_boards: [b1, blank, b2] });
    expect(port.calls.uiStateWrites.every((text) => {
      const state = JSON.parse(text) as { active_board?: string | null; open_boards?: string[] };
      return state.active_board === b2 && (state.open_boards ?? []).every((p) => [b1, blank, b2].includes(p));
    })).toBe(true);
    expect(container.querySelectorAll(".tabs .tab").length).toBe(3);
    expect(container.querySelector(".tab.tab-active")?.textContent).toContain("恢复二");
  });

  it("启动读取抛出未降级异常进入 fatal 时仍显示启动失败提示且不触发 Hooks 数量错误", async () => {
    const port = createFakePort();
    port.meta.readCapabilityOverride = () => { throw new Error("capability store offline"); };

    await renderApp(port);

    const fatalEl = container.querySelector(".fatal");
    expect(fatalEl).not.toBeNull();
    expect(fatalEl?.textContent).toContain("启动失败");
    expect(fatalEl?.textContent).toContain("capability store offline");
  });

  it("恢复期间连续收藏切换按写盘顺序刷新界面，最终星标与文件一致", async () => {
    const bPath = "/~/画板/恢复并发.ugcboard.json";
    const gpt = "openai/gpt-image-2.6-sunburst";
    const qwen = "lzxsvn/qwen-image-3.0-pro";
    const flash = "lzxsvn/doubao-seedream-5-0-flash-260915";
    let diskText = JSON.stringify({ open_boards: [bPath], active_board: bPath, favorite_models: [qwen] });
    let failRead = true;
    const port = createFakePort({
      boards: [{ path: bPath, main: serializeBoard(newBoard("恢复并发")), version: "v1" }],
    });
    port.meta.readUiState = async () => {
      if (failRead) throw new PortError({ kind: "failed", code: "local", message: "拒绝访问", status: 0 });
      return diskText;
    };
    const baseWrite = port.meta.writeUiState;
    let holdNext: ((state: Record<string, unknown>) => boolean) | null = null;
    const gates: (() => void)[] = [];
    port.meta.writeUiState = async (text) => {
      if (holdNext?.(JSON.parse(text) as Record<string, unknown>)) {
        holdNext = null;
        await new Promise<void>((resolve) => gates.push(resolve));
      }
      diskText = text;
      await baseWrite(text);
    };
    port.board.list = async () => listing([{ name: "恢复并发.ugcboard.json", path: bPath, archived: false, bytes: 10 }]);
    await renderApp(port);
    await act(async () => { await Promise.resolve(); });
    expect(port.calls.uiStateWrites).toEqual([]);
    const toggle = canvas.props?.onToggleFavoriteModel as (id: string) => void;

    failRead = false;
    holdNext = (state) => {
      const favorites = state.favorite_models as string[] | undefined;
      return Boolean(favorites?.includes(gpt) && !favorites.includes(flash));
    };
    await act(async () => { toggle(gpt); await Promise.resolve(); });
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    await act(async () => { toggle(flash); });
    expect(canvas.props?.favoriteModels).toEqual([gpt, flash]);

    holdNext = (state) => {
      const favorites = state.favorite_models as string[] | undefined;
      return Boolean(favorites?.includes(flash) && favorites.includes(qwen));
    };
    await act(async () => { gates.shift()!(); await Promise.resolve(); });
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    await act(async () => { toggle(qwen); });
    expect(canvas.props?.favoriteModels).toEqual([gpt, flash]);
    await act(async () => { gates.shift()!(); await Promise.resolve(); });

    await vi.waitFor(() => expect(JSON.parse(diskText).favorite_models).toEqual([gpt, flash]));
    expect(canvas.props?.favoriteModels).toEqual([gpt, flash]);
    expect(JSON.parse(diskText)).toMatchObject({
      open_boards: [bPath],
      active_board: bPath,
      favorite_models: [gpt, flash],
    });
  });

  it("恢复收尾的工作台写盘期间入队的收藏会在写盘完成后自动落盘", async () => {
    const bPath = "/~/画板/恢复收尾.ugcboard.json";
    const gpt = "openai/gpt-image-2.6-sunburst";
    const qwen = "lzxsvn/qwen-image-3.0-pro";
    const flash = "lzxsvn/doubao-seedream-5-0-flash-260915";
    let diskText = JSON.stringify({ open_boards: [bPath], active_board: bPath, favorite_models: [qwen] });
    let failRead = true;
    const port = createFakePort({
      boards: [{ path: bPath, main: serializeBoard(newBoard("恢复收尾")), version: "v1" }],
    });
    port.meta.readUiState = async () => {
      if (failRead) throw new PortError({ kind: "failed", code: "local", message: "拒绝访问", status: 0 });
      return diskText;
    };
    const baseWrite = port.meta.writeUiState;
    const gates: (() => void)[] = [];
    let writes = 0;
    port.meta.writeUiState = async (text) => {
      writes += 1;
      if (writes === 2) await new Promise<void>((resolve) => gates.push(resolve));
      diskText = text;
      await baseWrite(text);
    };
    port.board.list = async () => listing([{ name: "恢复收尾.ugcboard.json", path: bPath, archived: false, bytes: 10 }]);
    await renderApp(port);
    await act(async () => { await Promise.resolve(); });
    expect(port.calls.uiStateWrites).toEqual([]);
    const toggle = canvas.props?.onToggleFavoriteModel as (id: string) => void;

    failRead = false;
    await act(async () => { toggle(gpt); await Promise.resolve(); });
    await vi.waitFor(() => expect(gates).toHaveLength(1));
    await act(async () => { toggle(flash); });
    expect(canvas.props?.favoriteModels).toEqual([qwen, gpt, flash]);

    await act(async () => { gates.shift()!(); await Promise.resolve(); });
    await vi.waitFor(() => expect(JSON.parse(diskText).favorite_models).toEqual([qwen, gpt, flash]));
    expect(canvas.props?.favoriteModels).toEqual([qwen, gpt, flash]);
    expect(JSON.parse(diskText)).toMatchObject({
      open_boards: [bPath],
      active_board: bPath,
      favorite_models: [qwen, gpt, flash],
    });
  });

  it("界面偏好写入失败保留乐观收藏并显示提示，恢复后下次写入持久化", async () => {
    const bPath = "/~/画板/写入失败.ugcboard.json";
    const qwen = "lzxsvn/qwen-image-3.0-pro";
    const gpt = "openai/gpt-image-2.6-sunburst";
    const flash = "lzxsvn/doubao-seedream-5-0-flash-260915";
    const port = createFakePort({
      boards: [{ path: bPath, main: serializeBoard(newBoard("写入失败")), version: "v1" }],
    });
    port.meta.readUiState = async () => JSON.stringify({ open_boards: [bPath], active_board: bPath, favorite_models: [qwen] });
    port.board.list = async () => listing([{ name: "写入失败.ugcboard.json", path: bPath, archived: false, bytes: 10 }]);
    await renderApp(port);
    await vi.waitFor(() => expect(port.calls.uiStateWrites.length).toBeGreaterThan(0));
    const writesBefore = port.calls.uiStateWrites.length;

    let failWrites = true;
    const baseWrite = port.meta.writeUiState;
    port.meta.writeUiState = async (text) => {
      if (failWrites) throw new PortError({ kind: "failed", code: "local", message: "磁盘已满", status: 0 });
      await baseWrite(text);
    };
    const toggle = canvas.props?.onToggleFavoriteModel as (id: string) => void;
    await act(async () => { toggle(gpt); });
    expect(canvas.props?.favoriteModels).toEqual([qwen, gpt]);
    await vi.waitFor(() => expect(container.querySelector(".toast")?.textContent).toContain("界面偏好保存失败"));
    expect(port.calls.uiStateWrites).toHaveLength(writesBefore);

    failWrites = false;
    await act(async () => { toggle(flash); });
    await vi.waitFor(() => expect(port.calls.uiStateWrites.length).toBeGreaterThan(writesBefore));
    expect(canvas.props?.favoriteModels).toEqual([qwen, gpt, flash]);
    expect(JSON.parse(port.calls.uiStateWrites.at(-1)!)).toMatchObject({
      favorite_models: [qwen, gpt, flash],
    });
  });

  it("冷启动自动续查未完成异步视频任务（不重复 POST）并打通工作台视频结果生成变体入口", async () => {
    const userRoot = "/~";
    const bPath = "/~/画板/视频续查.ugcboard.json";
    const existingTaskId = "20260416T080000Z-aabbccdd";
    const taskNodeId = "t-video-1";
    const board: Board = {
      ...newBoard("视频续查"),
      nodes: [
        { id: "p-1", type: "prompt", pos: [0, 0], size: [200, 120], extra: {}, text: "晨雾中的竹林" },
        {
          id: taskNodeId,
          type: "task",
          pos: [300, 0],
          size: [260, 200],
          extra: {},
          model: TEST_VIDEO_MODEL_ID,
          size_spec: { tier: "720P", ratio: "16:9", width: null, height: null },
          image_ports: 0,
          layer_decomposition: false,
          transparent_background: false,
          video: { mode: "keyframe", duration: 5, resolution: "720P", aspect_ratio: "16:9", audio: false },
          last_submitted: {
            task_id: existingTaskId,
            prompt: "晨雾中的竹林",
            negative_prompt: "",
            model: TEST_VIDEO_MODEL_ID,
            size_spec: { tier: "720P", ratio: "16:9", width: null, height: null },
            layer_decomposition: false,
            transparent_background: false,
            video: { mode: "keyframe", duration: 5, resolution: "720P", aspect_ratio: "16:9", audio: false },
            images: [],
          },
        },
      ],
      edges: [{ from: ["p-1", "out"], to: [taskNodeId, "positive"], source_layer: null, region: null, system: false, extra: {} }],
    };

    const enc = (v: unknown) => new TextEncoder().encode(`${JSON.stringify(v)}\n`);
    const taskRecord = {
      task_id: existingTaskId,
      submitted_at: "2026-04-16T08:00:00.000Z",
      workflow: "text_to_video",
      model: TEST_VIDEO_MODEL_ID,
      capability_format_version: BUILTIN_TABLE.format_version,
      capability_table_sha256: "digest",
      prompt: "晨雾中的竹林",
      negative_prompt: "",
      send_text: "晨雾中的竹林",
      size_spec: { tier: "720P", ratio: "16:9", width: null, height: null },
      size: { width: 1280, height: 720 },
      layer_decomposition: false,
      transparent_background: false,
      video: { mode: "keyframe", duration: 5, resolution: "720P", aspect_ratio: "16:9", audio: false },
      references: [],
    };
    const remoteRecord = {
      remote_task_id: "remote-ui-resume-1",
      submitted_at: "2026-04-16T08:00:01.000Z",
      request_shape: TEST_VIDEO_REQUEST_SHAPE,
      model: TEST_VIDEO_MODEL_ID,
    };
    const jpg = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
    const files: Record<string, Uint8Array> = {
      [taskFilePath(userRoot, existingTaskId, TASK_RECORD_FILE)!]: enc(taskRecord),
      [taskFilePath(userRoot, existingTaskId, REMOTE_TASK_FILE)!]: enc(remoteRecord),
    };

    const postUrls: string[] = [];
    const pollUrls: string[] = [];
    const port = createFakePort({
      userRoot,
      boards: [{ path: bPath, main: serializeBoard(board), version: "v1" }],
      files,
      configuredSources: ["lzxsvn"],
      extractVideoPoster: async () => ({ posterBytes: jpg, durationSec: 5, resolution: "1280x720" }),
    });
    port.meta.readUiState = async () => JSON.stringify({ open_boards: [bPath], active_board: bPath });
    port.board.list = async () => listing([{ name: "视频续查.ugcboard.json", path: bPath, archived: false, bytes: 10 }]);
    port.meta.readCapabilityOverride = async () => JSON.stringify({ format_version: BUILTIN_TABLE.format_version, models: [makeTestVideoModelRaw()] });
    port.modelSourcesTest.seedSettings(JSON.stringify({ format_version: 1, base_url: "https://gw.test", concurrency: 2, theme: "light" }));
    port.modelSourcesTest.seedCache(JSON.stringify({ version: 2, sources: { lzxsvn: { prefix: "lzxsvn", base_url: "https://gw.test", fetched_at: "2026-04-16T08:00:00.000Z", model_ids: [TEST_VIDEO_MODEL_ID] } } }));
    port.modelSourcesTest.queueProbe({ ok: true, ids: [TEST_VIDEO_MODEL_ID] });
    port.core.runDeps.now = () => new Date("2026-04-16T08:05:00.000Z");
    port.core.runDeps.videoPollPolicy = { initialIntervalMs: 1, maxIntervalMs: 5, transientBackoffMs: [1], maxWaitMs: 10_000 };
    port.core.runDeps.fetch = async (url, init) => {
      if (init.method === "POST") {
        postUrls.push(url);
        return {
          status: 200,
          headers: { get: () => "application/json" },
          text: async () => JSON.stringify({ output: { task_id: "remote-ui-variant-2", task_status: "PENDING" } }),
          arrayBuffer: async () => new ArrayBuffer(0),
        };
      }
      pollUrls.push(url);
      return {
        status: 200,
        headers: { get: () => "application/json" },
        text: async () => JSON.stringify({ output: { task_status: "SUCCEEDED", video_url: "https://cdn.example.invalid/ok.mp4", duration_sec: 5 } }),
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };

    const unregister = registerTestVideoProtocol();
    try {
      await renderApp(port);
      await vi.waitFor(() => {
        const current = canvas.props?.board as Board | undefined;
        expect(current?.nodes.filter((n): n is ResultNode => n.type === "result")).toHaveLength(1);
      });

      // 续查阶段绝不发 POST，仅轮询已有远端任务编号
      expect(postUrls).toEqual([]);
      expect(pollUrls).toEqual([`https://gw.test${TEST_VIDEO_TASKS_PREFIX}/remote-ui-resume-1`]);
      const resumedBoard = canvas.props?.board as Board;
      const firstVideo = resumedBoard.nodes.find((n): n is ResultNode => n.type === "result")!;
      expect(firstVideo.task_id).toBe(existingTaskId);
      expect(firstVideo.file).toBe(VIDEO_RESULT_FILE);
      expect(firstVideo.media_type).toBe("video");

      // 通过工作台 onRegenerate(taskNodeId, fromTaskId) 触发视频结果「生成变体」
      const onRegenerate = canvas.props?.onRegenerate as (taskId: string, fromTaskId?: string) => Promise<void>;
      await act(async () => {
        await onRegenerate(taskNodeId, firstVideo.task_id);
      });
      await vi.waitFor(() => {
        const current = canvas.props?.board as Board | undefined;
        expect(current?.nodes.filter((n): n is ResultNode => n.type === "result")).toHaveLength(2);
      });

      expect(postUrls).toHaveLength(1);
      const finalBoard = canvas.props?.board as Board;
      const taskNode = finalBoard.nodes.find((n) => n.id === taskNodeId);
      expect(taskNode?.type === "task" ? taskNode.last_submitted?.task_id : null).toBe(existingTaskId);
    } finally {
      unregister();
    }
  });

  it("未配置 API 密钥但存在待续查视频任务时提示配置密钥后自动续查，且关闭含运行中视频任务的画板给出准确续查提示", async () => {
    const unregister = registerTestVideoProtocol();
    try {
      const userRoot = "/data";
      const bPath = `${userRoot}/boards/视频缺密钥.ugcboard.json`;
      const existingTaskId = "20260416T080000Z-keyless1";
      const taskNodeId = "t-vid-keyless";
      const board: Board = {
        ...newBoard("视频缺密钥"),
        nodes: [
          { id: "p-1", type: "prompt", pos: [0, 0], size: [200, 120], text: "海岸灯塔", extra: {} },
          {
            id: taskNodeId,
            type: "task",
            pos: [300, 0],
            size: [280, 260],
            model: TEST_VIDEO_MODEL_ID,
            size_spec: { tier: "720P", ratio: "16:9", width: null, height: null },
            image_ports: 0,
            layer_decomposition: false,
            transparent_background: false,
            video: { mode: "keyframe", duration: 5, resolution: "720P", aspect_ratio: "16:9", audio: false },
            last_submitted: {
              task_id: existingTaskId,
              model: TEST_VIDEO_MODEL_ID,
              prompt: "海岸灯塔",
              negative_prompt: "",
              size_spec: { tier: "720P", ratio: "16:9", width: null, height: null },
              references: [],
              submitted_at: "2026-04-16T08:00:00.000Z",
            },
            extra: {},
          },
        ],
        edges: [{ from: ["p-1", "out"], to: [taskNodeId, "positive"], source_layer: null, region: null, system: false, extra: {} }],
      };

      const enc = (v: unknown) => new TextEncoder().encode(`${JSON.stringify(v)}\n`);
      const files: Record<string, Uint8Array> = {
        [taskFilePath(userRoot, existingTaskId, REMOTE_TASK_FILE)!]: enc({
          remote_task_id: "remote-need-key-ui",
          submitted_at: "2026-04-16T08:00:01.000Z",
          request_shape: TEST_VIDEO_REQUEST_SHAPE,
          model: TEST_VIDEO_MODEL_ID,
        }),
      };

      const port = createFakePort({
        userRoot,
        boards: [{ path: bPath, main: serializeBoard(board), version: "v1" }],
        files,
      });
      port.meta.readUiState = async () => JSON.stringify({ open_boards: [bPath], active_board: bPath });
      port.board.list = async () => listing([{ name: "视频缺密钥.ugcboard.json", path: bPath, archived: false, bytes: 10 }]);
      port.meta.readCapabilityOverride = async () => JSON.stringify({ format_version: BUILTIN_TABLE.format_version, models: [makeTestVideoModelRaw()] });
      port.modelSourcesTest.seedSettings(JSON.stringify({ format_version: 1, base_url: "https://gw.test", concurrency: 2, theme: "light" }));

      await renderApp(port);
      await vi.waitFor(() => {
        expect(container.textContent).toContain("待续查");
        expect(container.textContent).toContain("API 密钥");
      });
      expect(canvas.props?.apiKeyConfigured).toBe(false);
    } finally {
      unregister();
    }
  });

  it("删除最后有密钥的自带来源后重开画板：仍把远端任务交给运行器按冻结来源落失败结局", async () => {
    const unregister = registerTestVideoProtocol();
    try {
      const userRoot = "/data";
      const bPath = `${userRoot}/boards/视频来源已删除.ugcboard.json`;
      const existingTaskId = "20261226T080000Z-byokdel1";
      const taskNodeId = "t-vid-byok-del";
      const board: Board = {
        ...newBoard("视频来源已删除"),
        nodes: [
          { id: "p-1", type: "prompt", pos: [0, 0], size: [200, 120], text: "海岸灯塔", extra: {} },
          {
            id: taskNodeId, type: "task", pos: [300, 0], size: [280, 260], model: `openai/${TEST_VIDEO_MODEL_ID}`,
            size_spec: { tier: "720P", ratio: "16:9", width: null, height: null }, image_ports: 0,
            layer_decomposition: false, transparent_background: false,
            video: { mode: "keyframe", duration: 5, resolution: "720P", aspect_ratio: "16:9", audio: false },
            last_submitted: {
              task_id: existingTaskId, model: `openai/${TEST_VIDEO_MODEL_ID}`, prompt: "海岸灯塔", negative_prompt: "",
              size_spec: { tier: "720P", ratio: "16:9", width: null, height: null }, references: [], submitted_at: "2026-12-26T08:00:00.000Z",
            },
            extra: {},
          },
        ],
        edges: [{ from: ["p-1", "out"], to: [taskNodeId, "positive"], source_layer: null, region: null, system: false, extra: {} }],
      };
      const enc = (v: unknown) => new TextEncoder().encode(`${JSON.stringify(v)}\n`);
      const files: Record<string, Uint8Array> = {
        [taskFilePath(userRoot, existingTaskId, TASK_RECORD_FILE)!]: enc({
          task_id: existingTaskId, submitted_at: "2026-12-26T08:00:00.000Z", workflow: "text_to_video",
          model: `openai/${TEST_VIDEO_MODEL_ID}`, capability_format_version: BUILTIN_TABLE.format_version,
          capability_table_sha256: "digest", prompt: "海岸灯塔", negative_prompt: "", send_text: "海岸灯塔",
          size_spec: { tier: "720P", ratio: "16:9", width: null, height: null }, size: { width: 1280, height: 720 },
          layer_decomposition: false, transparent_background: false,
          video: { mode: "keyframe", duration: 5, resolution: "720P", aspect_ratio: "16:9", audio: false }, references: [],
        }),
        [taskFilePath(userRoot, existingTaskId, REMOTE_TASK_FILE)!]: enc({
          remote_task_id: "remote-byok-deleted-source", submitted_at: "2026-12-26T08:00:01.000Z",
          request_shape: TEST_VIDEO_REQUEST_SHAPE, model: TEST_VIDEO_MODEL_ID, source_prefix: "openai", base_url: "https://video.example/v1",
        }),
      };
      const port = createFakePort({ userRoot, boards: [{ path: bPath, main: serializeBoard(board), version: "v1" }], files });
      port.meta.readUiState = async () => JSON.stringify({ open_boards: [bPath], active_board: bPath });
      port.board.list = async () => listing([{ name: "视频来源已删除.ugcboard.json", path: bPath, archived: false, bytes: 10 }]);
      port.meta.readCapabilityOverride = async () => JSON.stringify({ format_version: BUILTIN_TABLE.format_version, models: [makeTestVideoModelRaw()] });
      // 自带来源及其密钥都已删除，只剩未配置密钥的内置来源：全局 anyApiKeyConfigured 为 false。
      port.modelSourcesTest.seedSettings(JSON.stringify({ format_version: 1, base_url: "http://lzxsvn:3001", concurrency: 2, theme: "light" }));
      let fetchCalls = 0;
      port.core.runDeps.fetch = async () => { fetchCalls++; return new Response(null, { status: 500 }); };

      await renderApp(port);
      await vi.waitFor(async () => {
        const outcome = await readOutcome(port.core.taskFs, userRoot, existingTaskId);
        expect(outcome).toMatchObject({ kind: "failed", label: "未配置网关" });
        expect(outcome?.kind === "failed" ? outcome.detail : "").toContain("模型来源 openai 已不存在");
      });
      await vi.waitFor(() => {
        const nodes = canvas.props?.runNodes as ReadonlyMap<string, { copies: readonly { status: unknown }[] }> | undefined;
        expect(nodes?.get(taskNodeId)?.copies[0].status).toMatchObject({ kind: "failed", label: "未配置网关" });
      });
      expect(fetchCalls).toBe(0);
      const awaitingResume = canvas.props?.awaitingResume as ((request: ResumeRequest) => boolean) | undefined;
      expect(awaitingResume).toBeTypeOf("function");
      const request = (source_prefix: string, base_url?: string): ResumeRequest => ({
        taskNodeId, taskId: existingTaskId,
        remote: { remote_task_id: "r", submitted_at: "2026-12-26T08:00:00.000Z", request_shape: TEST_VIDEO_REQUEST_SHAPE, model: "happywan", source_prefix, ...(base_url ? { base_url } : {}) },
      });
      expect(awaitingResume?.(request("lzxsvn", "http://lzxsvn:3001"))).toBe(true);
      expect(awaitingResume?.(request("openai", "https://video.example/v1"))).toBe(false);
    } finally {
      unregister();
    }
  });

  it("F2 快捷键触发当前标签原地重命名；修饰键、弹窗打开或归档画板时按契约拦截", async () => {
    const activePath = "/~/画板/主画板.ugcboard.json";
    const archPath = "/~/画板/归档/旧档.ugcboard.json";
    const port = createFakePort({
      boards: [
        { path: activePath, main: serializeBoard(newBoard("主画板")), version: "v1" },
        { path: archPath, main: serializeBoard(newBoard("旧档")), version: "v1" },
      ],
    });
    port.meta.readUiState = async () => JSON.stringify({ open_boards: [activePath, archPath], active_board: activePath });
    port.board.list = async () => listing([
      { name: "主画板.ugcboard.json", path: activePath, archived: false, bytes: 10 },
      { name: "旧档.ugcboard.json", path: archPath, archived: true, bytes: 10 },
    ]);

    await renderApp(port);
    expect(container.textContent).toContain("主画板");

    // 非 F2 与带修饰键不触发重命名
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "a", bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", ctrlKey: true, bubbles: true }));
    });
    expect(container.querySelector(".tab input")).toBeNull();

    // 打开弹窗时 F2 被屏蔽
    await act(async () => (container.querySelector('button[aria-label="高级设置"]') as HTMLButtonElement).click());
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true })); });
    expect(container.querySelector(".tab input")).toBeNull();
    await act(async () => (container.querySelector('.settings-dialog button[aria-label="关闭"]') as HTMLButtonElement).click());

    // 正常 F2 进入当前标签原地重命名，Escape 退出
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true })); });
    expect(container.querySelector(".tab input")).not.toBeNull();
    await act(async () => {
      container.querySelector(".tab input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(container.querySelector(".tab input")).toBeNull();

    // 切到归档标签后按 F2：不进入输入框并提示只读
    const archTab = [...container.querySelectorAll<HTMLElement>(".tab")].find((t) => t.textContent?.includes("旧档"))!;
    await act(async () => archTab.click());
    // 按键前不应已有 toast（只读横幅本身不是按键后的新提示）
    expect(container.querySelector(".toast")).toBeNull();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "F2", bubbles: true })); });
    expect(container.querySelector(".tab input")).toBeNull();
    expect(container.querySelector(".toast")?.textContent).toContain("只读");

    // 打开标签右键菜单期间画布进入 modalOpen 守卫，关闭后恢复
    await act(async () => { archTab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 10, clientY: 10 })); });
    expect(canvas.props?.modalOpen).toBe(true);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(canvas.props?.modalOpen).toBe(false);
  });

  it("参考图探测期间保存停用来源：尚未入队的延迟任务被最新设置拦下，不写任务目录也不发付费请求", async () => {
    const MODEL = "gpt-image-2.6-sunburst";
    const source = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" as const, enabled: true };
    const rawBoard: Board = {
      ...newBoard("停用返工"),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "猫" },
        { id: "r1", type: "reference", pos: [0, 160], size: [180, 140], extra: {}, path: "references/ref.png", sha256: "ref-sha", display_name: "ref.png" },
        {
          id: "t1", type: "task", model: `openai/${MODEL}`, pos: [300, 0], size: [280, 260], extra: {},
          size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: 1,
          layer_decomposition: false, transparent_background: false, last_submitted: null,
        },
      ],
      edges: [
        { from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} },
        { from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null, region: null, system: false, extra: {} },
      ],
    };
    const boardPath = "/~/画板/停用返工.ugcboard.json";
    const port = createFakePort({
      configuredSources: ["lzxsvn", "openai"],
      boards: [{ path: boardPath, main: serializeBoard(rawBoard), version: "v1" }],
      files: { "/~/references/ref.png": PNG_1X1_OPAQUE },
    });
    port.meta.readUiState = async () => JSON.stringify({ open_boards: [boardPath], active_board: boardPath });
    port.board.list = async () => listing([{ name: "停用返工.ugcboard.json", path: boardPath, archived: false, bytes: 10 }]);
    const configured = { ...DEFAULT_SETTINGS, model_sources: [...DEFAULT_SETTINGS.model_sources, source] };
    port.modelSourcesTest.seedSettings(serializeSettings(configured));
    port.modelSourcesTest.queueProbe({ ok: true, ids: [MODEL] });
    port.modelSourcesTest.queueProbe({ ok: true, ids: [MODEL] });
    const paidRequests: Array<{ url: string; init: Parameters<typeof port.core.runDeps.fetch>[1] }> = [];
    port.core.runDeps.fetch = async (url, init) => {
      paidRequests.push({ url, init });
      return {
        status: 500, headers: { get: () => null }, text: async () => "unexpected paid request",
        arrayBuffer: async () => new ArrayBuffer(0),
      };
    };
    let signalProbe!: () => void;
    let releaseProbe!: () => void;
    const probeStarted = new Promise<void>((resolve) => { signalProbe = resolve; });
    const probeGate = new Promise<void>((resolve) => { releaseProbe = resolve; });
    port.core.imageProbe.inspectImage = async (absPath: string) => {
      signalProbe();
      await probeGate;
      return { sha256: absPath, bytes: 10, width: 64, height: 48, format: "png", has_alpha: false };
    };

    await renderApp(port);
    await vi.waitFor(() => {
      const sources = canvas.props?.sources as SourceState[] | undefined;
      expect(sources?.find((state) => state.source.prefix === "openai")?.discovery).toMatchObject({ source: "live", ids: [MODEL] });
    });
    // 此时 openai 已保存且启用，任务候选包含它；直接运行的单任务会停在参考图探测。
    expect(port.calls.hasApiKey).toEqual(expect.arrayContaining(["openai"]));
    const openRun = canvas.props?.onRun as (ids: string[]) => void;
    await act(async () => { openRun(["t1"]); });
    await act(async () => { await probeStarted; });

    await act(async () => (container.querySelector('button[aria-label="高级设置"]') as HTMLButtonElement).click());
    await vi.waitFor(() => expect(container.querySelector('.source-overview-row[data-source-prefix="openai"]')).not.toBeNull());
    const openaiRow = container.querySelector('.source-overview-row[data-source-prefix="openai"]') as HTMLElement;
    const disable = [...openaiRow.querySelectorAll("button")].find((button) => button.textContent === "停用") as HTMLButtonElement;
    await act(async () => disable.click());
    // 保存成功发布同步状态后会写模型缓存；在写缓存时放行探测，并在同一个 act 作用域内等提交路径跑完，
    // 此时画布尚未收到下一次渲染的停用态，精确覆盖“保存已发布、下一次渲染前”的窗口。
    let signalSaved!: () => void;
    const savedPublished = new Promise<void>((resolve) => { signalSaved = resolve; });
    const writeModelsCache = port.core.modelSources.cacheStore.writeModelsCache;
    port.core.modelSources.cacheStore.writeModelsCache = async (text) => {
      signalSaved();
      releaseProbe();
      return writeModelsCache(text);
    };
    await act(async () => {
      (container.querySelector(".settings-dialog .modal-foot button.primary") as HTMLButtonElement).click();
      await savedPublished;
      // 同步状态已发布后，尚未入队的延迟任务必须以最新已提交设置判定，不得继续付费提交。
      for (let i = 0; i < 20 && paidRequests.length === 0; i += 1) {
        await new Promise<void>((resolve) => { setTimeout(resolve, 1); });
      }
      expect(paidRequests).toEqual([]);
      expect(port.calls.writeNewFile ?? []).toEqual([]);
    });
    await vi.waitFor(() => expect(JSON.parse(port.modelSourcesTest.settingsText() ?? "{}").model_sources.some((item: { prefix: string; enabled: boolean }) => item.prefix === "openai" && item.enabled === false)).toBe(true));
    await vi.waitFor(() => {
      const sources = canvas.props?.sources as SourceState[] | undefined;
      expect(sources?.find((state) => state.source.prefix === "openai")?.source.enabled).toBe(false);
    });
    await vi.waitFor(() => expect(container.querySelector(".toast")?.textContent).toContain("已停用"));
    expect(paidRequests).toEqual([]);
    expect(port.calls.writeNewFile ?? []).toEqual([]);
  });

  it("顶栏反馈角标展示未读回执，打开详情标已读后同步消失", async () => {
    vi.useFakeTimers();
    try {
      let read = false;
      const port = createFakePort({
        feedbackAuthStatus: { authorized: true, pending: false, message: "已授权" },
        feedbackList: () => ({
          ok: true, kind: "ok", message: "", identity_ready: true, from_cache: false, degraded: false,
          items: [{
            number: 17, title: "画板打开失败", status: "promoted", status_label: "已转入研发", comments: 1,
            updated_at: "2026-12-30T07:50:00Z", created_at: "2026-12-29T01:00:00Z",
            html_url: "https://gitea.test/kacha-feedback/issues/17", unread: !read,
          }],
          unread_count: read ? 0 : 1, needs_info_count: 0,
        }),
        feedbackThread: {
          ok: true, kind: "ok", message: "", number: 17, title: "画板打开失败", body: "启动后点不开最近画板",
          html_url: "https://gitea.test/kacha-feedback/issues/17", status: "promoted", status_label: "已转入研发",
          created_at: "2026-12-29T01:00:00Z", updated_at: "2026-12-30T07:50:00Z",
          comments: [{ id: 88, body: "已转入研发", author: "维护者", created_at: "2026-12-30T07:50:00Z", updated_at: "2026-12-30T07:50:00Z" }],
        },
        feedbackMarkRead: () => { read = true; },
      });
      port.board.list = async () => listing();
      await renderApp(port);
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      const entry = container.querySelector<HTMLButtonElement>("button.feedback-entry")!;
      expect(entry.querySelector(".topbar-badge")?.textContent).toBe("1");
      await act(async () => entry.click());
      expect(container.querySelector(".feedback-list-item")).not.toBeNull();
      await act(async () => {
        (container.querySelector(".feedback-list-item") as HTMLButtonElement).click();
        await vi.advanceTimersByTimeAsync(0);
      });
      expect(port.calls.feedbackMarkRead).toHaveLength(1);
      expect(container.querySelector(".topbar-badge")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("反馈特性关闭时后台不轮询回执且顶栏不显示未读角标", async () => {
    vi.useFakeTimers();
    try {
      const port = createFakePort({ feedbackDisabled: true });
      port.board.list = async () => listing();
      await renderApp(port);
      await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
      expect(port.calls.feedbackList).toHaveLength(0);
      expect(container.querySelector("button.feedback-entry")).not.toBeNull();
      expect(container.querySelector("button.feedback-entry .topbar-badge")).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });
});
