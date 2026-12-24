// @vitest-environment jsdom
import { act, createElement, useState, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBoard } from "../core/board";
import { BUILTIN_TABLE } from "../core/capabilities";
import { emptyHistory } from "../core/history";
import { emptySnapshot } from "../core/update";
import { IDLE_AUTO_VIEW } from "../core/updateAutoInstall";
import { createFakePort } from "../shell/testing/fakePort";
import {
  applyRunDecision, archiveBoardAt, closeBoard, confirmItemsOf, copySendText, deleteBoardAt,
  discardMissing, exportableKey, exportBoardAt, mayStopTasks, openRunConfirm, regenerate, startRun,
} from "./appActions";
import {
  activateBoard, activeSession, applyActive, applyWithFlush, archivedPath, boardFileOf, boardNoticeText,
  boardOpenState, boardTitleOf, cancelTaskOn, checkActive, closeBoardList, failingSessions, historyLabels,
  jumpToTask, openBoardList, openFromList, openManageBoards, packMenuPick, redoOn, togglePackMenu, undoOn,
} from "./appCallbacks";
import { AppNotices, ArchivedBar, SaveFailureBar, UsageLimitBar } from "./appNotices";
import { loadSendTextForNode } from "./appRunHooks";
import { AppPackMenu, AppWorkspace } from "./appShell";
import { AppShell } from "./appShell";
import { appView, archivedAction, canvasBoard, createBoardOrExplain, dismissBoardNotice, focusFor, handledOf, lockedOf, orEmpty, settingsEnabled, updateNoticeOf, usageEnabled, usageNoticeOf, versionOrEmpty, versionOrUndefined } from "./appView";
import { BoardContext, knownImageInfo, primeImageInfo, useBoardActions, useImageInfo, useImageInfos, useMissingImages, useStoredStatuses } from "./context";
import { ShellProvider } from "./shell";
import { updateStatusView } from "./updateView";
import { useBoardPack } from "./useBoardPack";
import type { Session } from "./useBoardSessions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

const okSession = (key = "k1", path = "/root/画板/a.ugcboard.json", patch: Partial<Extract<Session, { status: "ok" }>> = {}): Extract<Session, { status: "ok" }> => ({
  key, path, status: "ok", board: newBoard("A"), history: emptyHistory(), notice: null, saveError: null, version: "v1", conflicted: false, missing: false, ...patch,
});

describe("工作台动作、回调、视图、外壳与上下文", () => {
  it("appCallbacks 与 appView", async () => {
    const s = okSession("k1", "/root/画板/a.ugcboard.json", { saveError: "err", notice: "hi" });
    const arch = okSession("k2", "/root/画板/归档/b.ugcboard.json");
    const newer: Session = { key: "k3", path: "/root/画板/n.ugcboard.json", status: "newer", version: 99 };
    const corrupt: Session = { key: "k4", path: "/root/画板/c.ugcboard.json", status: "corrupt", reason: "bad" };
    expect(activeSession([s], "k1")).toBe(s);
    expect(failingSessions([s, arch])).toHaveLength(1);
    expect(boardOpenState(undefined, "/root")).toBe("none");
    expect(boardOpenState(newer, "/root")).toBe("newer");
    expect(boardOpenState(corrupt, "/root")).toBe("corrupt");
    expect(boardOpenState(s, "/root")).toBe("ok");
    expect(archivedPath(arch, "/root")).toBe(arch.path);
    expect(archivedPath(s, "/root")).toBeNull();

    const flush = vi.fn(async () => undefined);
    applyWithFlush(() => true, flush, "k1", { kind: "submitted", taskId: "t1", lastSubmitted: {} as never });
    expect(flush).toHaveBeenCalledWith("k1");
    expect(applyActive(() => 1, "k1", { kind: "newPrompt", at: [0, 0] })).toBe(1);
    expect(applyActive(() => 1, null, { kind: "newPrompt", at: [0, 0] })).toBeNull();
    expect(checkActive(() => 1, "k1", { kind: "newPrompt", at: [0, 0] })).toBe(1);
    const fn = vi.fn();
    undoOn(fn, "k1"); redoOn(fn, "k1"); undoOn(fn, null); redoOn(fn, null);
    activateBoard(fn, fn, "k1");
    expect(togglePackMenu(null, { x: 1, y: 2 })).toEqual({ x: 1, y: 2 });
    expect(togglePackMenu({ x: 1, y: 2 }, { x: 3, y: 4 })).toBeNull();
    closeBoardList(fn, fn);
    openBoardList(flush, fn);
    openManageBoards(flush, fn, fn);
    expect(boardNoticeText(s)).toBe("hi");
    expect(boardFileOf(s)).toBe("a.ugcboard.json");
    expect(boardFileOf(undefined)).toBe("");
    expect(boardTitleOf([s], "k1")).toBe("A");
    expect(boardTitleOf([], "x")).toContain("已关闭");
    jumpToTask(fn, fn, null, { boardKey: "k1", taskNodeId: "t1" });
    packMenuPick("importPack", s, fn, fn);
    packMenuPick("exportPack", s, fn, fn);
    packMenuPick("exportPack", newer, fn, fn);
    openFromList(async () => false, fn, "/a");
    openFromList(async () => { throw new Error("e"); }, fn, "/a");
    cancelTaskOn({ cancel: fn } as never, "k1", "t1");
    cancelTaskOn({ cancel: fn } as never, null, "t1");
    expect(historyLabels(s)).toEqual({ undo: null, redo: null });
    expect(historyLabels(newer)).toEqual({ undo: null, redo: null });

    const v = appView({ sessions: [s], activeKey: "k1", userRoot: "/root" });
    expect(v.titleOf("k1")).toBe("A");
    expect(usageNoticeOf({ level: "warn", total: 1, limit: 2 }, null)?.level).toBe("warn");
    expect(usageNoticeOf(null, null)).toBeNull();
    expect(updateNoticeOf(true, "1.8.6", "1.8.5", () => true)).toBe("1.8.6");
    expect(updateNoticeOf(false, "1.8.6", undefined, () => true)).toBeNull();
    await createBoardOrExplain(async () => "full", fn);
    expect(canvasBoard(s, newBoard("E"))).toBe(s.board);
    expect(canvasBoard(undefined, newBoard("E")).title).toBe("E");
    expect(focusFor({ boardKey: "k1", nodeId: "n1", nonce: 1 }, s)).toBeTruthy();
    expect(orEmpty(null)).toBe("");
    expect(lockedOf(undefined).size).toBe(0);
    expect(handledOf(undefined).size).toBe(0);
    expect(versionOrUndefined(null)).toBeUndefined();
    expect(versionOrEmpty(null)).toBe("");
    expect(settingsEnabled(true, "/r")).toBe(true);
    expect(usageEnabled(true, "/r")).toBe(true);
    dismissBoardNotice(s, fn);
    dismissBoardNotice(newer, fn);
    await archivedAction(null, async () => null, fn);
    await archivedAction("/a", async () => "full", fn);
    await archivedAction("/a", async () => { throw new Error("e"); }, fn);
  });

  it("appActions 运行、重新生成、关板、删除、归档与导出", async () => {
    const b = {
      ...newBoard("A"),
      nodes: [
        { id: "p1", type: "prompt" as const, pos: [0, 0] as [number, number], size: [100, 100] as [number, number], extra: {}, text: "hi" },
        { id: "t1", type: "task" as const, pos: [200, 0] as [number, number], size: [200, 200] as [number, number], extra: {}, model: "qwen-image-3.0-pro", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: 0, layer_decomposition: false, transparent_background: false, count: 2, last_submitted: null },
      ],
      edges: [{ from: ["p1", "out"] as [string, string], to: ["t1", "positive"] as [string, string], source_layer: null, region: null, system: false, extra: {} }],
    };
    const ctx = { table: BUILTIN_TABLE, discovery: { source: "live" as const, ids: ["qwen-image-3.0-pro"], fetchedAt: "0" }, concurrency: 3, probe: { inspectImage: vi.fn() } };
    expect((await confirmItemsOf(ctx, b, ["t1"], "/root")).length).toBe(1);
    const setSendText = vi.fn();
    await loadSendTextForNode({ activeKey: null, userRoot: "/root", boards: { getBoard: () => b }, ctx, setSendText }, "t1");
    expect(setSendText).not.toHaveBeenCalled();
    await loadSendTextForNode({ activeKey: "k1", userRoot: "/root", boards: { getBoard: () => null }, ctx, setSendText }, "t1");
    expect(setSendText).not.toHaveBeenCalled();
    await loadSendTextForNode({ activeKey: "k1", userRoot: "/root", boards: { getBoard: () => b }, ctx, setSendText }, "t1");
    expect(setSendText).toHaveBeenCalledWith(expect.objectContaining({ taskId: "t1" }));
    const toast = vi.fn(), openSettings = vi.fn(), start = vi.fn(), confirm = vi.fn();
    const runDeps = { activeKey: "k1", userRoot: "/root", hasApiKey: true, board: b, locked: new Set<string>(), selectedIds: [], ctx, startRun: start, toast, openSettings, confirm };
    await openRunConfirm(runDeps);
    await openRunConfirm({ ...runDeps, activeKey: null });
    applyRunDecision(runDeps, b, { kind: "toast", message: "m" });
    applyRunDecision(runDeps, b, { kind: "needKey" });
    applyRunDecision(runDeps, b, { kind: "submit", taskId: "t1" });
    applyRunDecision(runDeps, b, { kind: "confirm", items: [], scope: "board" });

    const regDeps = {
      activeKey: "k1", userRoot: "/root", hasApiKey: true, board: b, ctx,
      ask: vi.fn(async () => true), regenerate: vi.fn(async () => "err"), targetOf: () => ({} as never), toast, openSettings,
    };
    await regenerate(regDeps, "t1");
    await regenerate({ ...regDeps, hasApiKey: false }, "t1");
    await regenerate(regDeps, "t1", "from1");
    await startRun({ userRoot: "/root", target: {} as never, concurrency: 2, submit: async () => ["fail"], toast }, b, ["t1"]);
    expect(await mayStopTasks(0, vi.fn())).toBe(true);
    expect(await mayStopTasks(1, async () => false)).toBe(false);
    const askVideoOnly = vi.fn(async () => true);
    await closeBoard({ pending: () => 2, resumablePending: () => 2, ask: askVideoOnly, closeRunner: vi.fn(), closeSessions: async () => undefined }, "k1");
    expect(askVideoOnly).toHaveBeenCalledWith(
      expect.stringContaining("重开画板时会自动续查"),
      expect.objectContaining({ okLabel: "关闭画板" }),
    );
    const askMixed = vi.fn(async () => true);
    await closeBoard({ pending: () => 3, resumablePending: () => 1, ask: askMixed, closeRunner: vi.fn(), closeSessions: async () => undefined }, "k1");
    expect(askMixed).toHaveBeenCalledWith(
      expect.stringContaining("重开画板时会自动续查"),
      expect.objectContaining({ okLabel: "确认关闭" }),
    );
    await closeBoard({ pending: () => 0, ask: async () => true, closeRunner: vi.fn(), closeSessions: async () => undefined }, "k1");
    await discardMissing({ ask: async () => true, closeRunner: vi.fn(), dropSession: vi.fn() }, "k1");
    await deleteBoardAt({ keyOf: () => "k1", pending: () => 0, ask: async () => true, closeRunner: vi.fn(), deleteSessions: async () => undefined, removeDirect: async () => undefined }, "/a");
    await archiveBoardAt({ keyOf: () => "k1", pending: () => 0, ask: async () => true, closeRunner: vi.fn(), archiveSessions: async () => undefined }, "/a");
    expect(await exportableKey({ keyOf: () => "k1", open: async () => true, toast }, "/a")).toBe("k1");
    await exportBoardAt({ keyOf: () => "k1", open: async () => true, prepareExport: async () => undefined, toast }, "/a");
    await copySendText({ copyText: async () => undefined, toast }, "hi");
    await copySendText({ copyText: async () => { throw new Error("e"); }, toast }, "hi");
  });

  it("AppShell / AppNotices / AppPackMenu / AppWorkspace / context / useBoardPack", async () => {
    const port = createFakePort();
    const s = okSession();
    const indicator = { active: [], activity: { busy: false, pending: 0, reading: 0, waiting: 0, running: 0, backoff: 0, boards: [] }, titleOf: () => "", onJump: vi.fn(), onCancelCopy: vi.fn(), onCancelWaiting: vi.fn() };
    const shellProps: ComponentProps<typeof AppShell> = {
      view: appView({ sessions: [s], activeKey: "k1", userRoot: "/root" }),
      sessions: [s], activeKey: "k1", userRoot: "/root", ready: true, version: "1.8.6", updateNotice: null,
      packMenu: { x: 1, y: 2 }, boardListOpen: true, manageBoards: false, settingsLoaded: true, runIndicator: indicator,
      updateStatus: updateStatusView({ snapshot: { ...emptySnapshot(), phase: "ready", version: "2.0" }, auto: { ...IDLE_AUTO_VIEW, counting: true } }),
      update: { snapshot: emptySnapshot(), state: { preparing: false, prepareError: "", installError: "" }, check: vi.fn(), install: vi.fn(async () => ({ ok: true as const })) },
      theme: { choice: "light", effective: "light", choose: vi.fn() },
      onDeferUpdate: vi.fn(), tableError: "tErr", settingsFileProblem: "sErr", settingsOpen: false,
      usageNotice: { level: "alert", total: 2, limit: 1 }, canvasProps: { board: s.board } as never,
      onActivate: vi.fn(), onCloseTab: vi.fn(), onRename: vi.fn(), onCreate: vi.fn(), onOpenList: vi.fn(),
      onExportPack: vi.fn(), onOpenChangelog: vi.fn(), onOpenFeedback: vi.fn(), onCloseUpdateNotice: vi.fn(),
      onOpenListItem: vi.fn(), onCloseBoardList: vi.fn(), onDeleteBoard: vi.fn(), onArchiveBoard: vi.fn(),
      onUnarchiveBoard: vi.fn(), onCopyBoard: vi.fn(), onExportBoard: vi.fn(), onTogglePackMenu: vi.fn(),
      onPackMenuPick: vi.fn(), onPackMenuClose: vi.fn(), onDismissTableError: vi.fn(), onOpenSettings: vi.fn(),
      onManageBoards: vi.fn(), onDismissUsage: vi.fn(), onUnarchive: vi.fn(), onCopyArchived: vi.fn(),
      onDismissBoardNotice: vi.fn(), onReload: vi.fn(), onRetrySave: vi.fn(), onExportFailure: vi.fn(),
      onCloseMissing: vi.fn(), onImportPack: vi.fn(), onToolbarSlot: vi.fn(),
    };
    await act(async () => root.render(createElement(ShellProvider, { port, children: createElement(AppShell, { ...shellProps, view: { ...shellProps.view, openState: "none", active: undefined, activeArchived: true, boardNotice: "bn", failures: [{ key: "k1", board: s.board, saveError: "se", missing: true, conflicted: false }] } }) })));
    expect(container.textContent).toContain("tErr");
    await act(async () => root.render(createElement(AppNotices, { ...shellProps, failures: [{ key: "k1", board: s.board, saveError: "se", missing: false, conflicted: true }], activeArchived: true, boardNotice: "bn", onExportPack: vi.fn() })));
    await act(async () => root.render(createElement(SaveFailureBar, { board: s.board, saveError: "se", missing: false, conflicted: false, onReload: vi.fn(), onRetry: vi.fn(), onExport: vi.fn(), onClose: vi.fn() })));
    await act(async () => root.render(createElement(UsageLimitBar, { level: "warn", total: 1, limit: 2, onManage: vi.fn(), onDismiss: vi.fn() })));
    await act(async () => root.render(createElement(ArchivedBar, { onUnarchive: vi.fn(), onCopy: vi.fn() })));
    await act(async () => root.render(createElement(AppPackMenu, { at: { x: 0, y: 0 }, exportDisabledReason: "none", onPick: vi.fn(), onClose: vi.fn() })));
    await act(async () => root.render(createElement(AppWorkspace, { active: { key: "k", path: "/n", status: "newer", version: 99 }, userRoot: "/r", ready: true, onCreate: vi.fn(), onImportPack: vi.fn(), canvasProps: {} as never })));

    // context + useBoardPack
    primeImageInfo("/img/p.png", { sha256: "s", bytes: 1, width: 10, height: 10, format: "png", has_alpha: false });
    expect(knownImageInfo("/img/p.png")?.width).toBe(10);
    const bWithRef = { ...newBoard("t"), nodes: [{ id: "r1", type: "reference" as const, pos: [0, 0] as [number, number], size: [100, 100] as [number, number], extra: {}, path: "a.png", sha256: "s", display_name: "a.png" }] };
    let packApi: ReturnType<typeof useBoardPack> | null = null;
    function ContextProbe() {
      useBoardActions();
      useImageInfo("/img/p.png");
      const infos = useImageInfos(["/img/p.png"]);
      useMissingImages([{ key: "r1", absPath: "/img/p.png" }], infos);
      useStoredStatuses(bWithRef, "a.ugcboard.json", "/root", new Set());
      packApi = useBoardPack("/root", { flushAll: async () => undefined, getBoard: () => s.board, boardFileName: () => "a.ugcboard.json", openImportedBoard: async () => undefined }, vi.fn());
      return null;
    }
    await act(async () => root.render(createElement(ShellProvider, { port, children: createElement(BoardContext.Provider, { value: {} as never, children: createElement(ContextProbe) }) })));
    await act(async () => { await packApi!.prepareExport("k1"); });
    await act(async () => { await packApi!.importPack(); });
  });

  it("AppShell 更新横幅手动关闭、外部隐藏与卸载清理定时器，焦点在横幅内时暂停自动关闭", async () => {
    vi.useFakeTimers();
    try {
      const port = createFakePort();
      const s = okSession();
      const baseProps: ComponentProps<typeof AppShell> = {
        view: { ...appView({ sessions: [s], activeKey: "k1", userRoot: "/root" }), openState: "none", active: undefined, activeArchived: false, boardNotice: null, failures: [] },
        sessions: [s], activeKey: "k1", userRoot: "/root", ready: true, version: "1.9.8", updateNotice: "1.9.8",
        packMenu: null, boardListOpen: false, manageBoards: false, settingsLoaded: true,
        runIndicator: { active: [], activity: { busy: false, pending: 0, reading: 0, waiting: 0, running: 0, backoff: 0, boards: [] }, titleOf: () => "", onJump: vi.fn(), onCancelCopy: vi.fn(), onCancelWaiting: vi.fn() },
        updateStatus: updateStatusView({ snapshot: emptySnapshot(), auto: IDLE_AUTO_VIEW }),
        update: { snapshot: emptySnapshot(), state: { preparing: false, prepareError: "", installError: "" }, check: vi.fn(), install: vi.fn(async () => ({ ok: true as const })) },
        theme: { choice: "light", effective: "light", choose: vi.fn() },
        onDeferUpdate: vi.fn(), tableError: null, settingsFileProblem: null, settingsOpen: false,
        usageNotice: null, canvasProps: { board: s.board } as never,
        onActivate: vi.fn(), onCloseTab: vi.fn(), onRename: vi.fn(), onCreate: vi.fn(), onOpenList: vi.fn(),
        onExportPack: vi.fn(), onOpenChangelog: vi.fn(), onOpenFeedback: vi.fn(), onCloseUpdateNotice: vi.fn(),
        onOpenListItem: vi.fn(), onCloseBoardList: vi.fn(), onDeleteBoard: vi.fn(), onArchiveBoard: vi.fn(),
        onUnarchiveBoard: vi.fn(), onCopyBoard: vi.fn(), onExportBoard: vi.fn(), onTogglePackMenu: vi.fn(),
        onPackMenuPick: vi.fn(), onPackMenuClose: vi.fn(), onDismissTableError: vi.fn(), onOpenSettings: vi.fn(),
        onManageBoards: vi.fn(), onDismissUsage: vi.fn(), onUnarchive: vi.fn(), onCopyArchived: vi.fn(),
        onDismissBoardNotice: vi.fn(), onReload: vi.fn(), onRetrySave: vi.fn(), onExportFailure: vi.fn(),
        onCloseMissing: vi.fn(), onImportPack: vi.fn(), onToolbarSlot: vi.fn(),
      };
      const closeSpy = vi.fn();
      const renderShell = (updateNotice: string | null, key?: string) =>
        createElement(ShellProvider, { key, port, children: createElement(AppShell, {
          ...baseProps, updateNotice,
          onCloseUpdateNotice: () => { closeSpy(); setNotice(null); },
        }) });
      let setNotice: (v: string | null) => void = () => undefined;
      function NoticeHost({ initial }: { initial: string | null }) {
        const [notice, setN] = useState<string | null>(initial);
        setNotice = setN;
        return renderShell(notice);
      }

      // 1. 手动提前点击「关闭」立即消失且推进时间不再二次回调
      await act(async () => root.render(createElement(NoticeHost, { key: "manual", initial: "1.9.8" })));
      await act(async () => { vi.advanceTimersByTime(3000); });
      expect(container.querySelector(".update-notice")).not.toBeNull();
      await act(async () => (container.querySelector('button[aria-label="关闭更新提示"]') as HTMLButtonElement).click());
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".update-notice")).toBeNull();
      await act(async () => { vi.advanceTimersByTime(20000); });
      expect(closeSpy).toHaveBeenCalledTimes(1);

      // 2. 焦点进入横幅内按钮后暂停自动关闭，焦点离开横幅后恢复计时
      closeSpy.mockClear();
      await act(async () => root.render(createElement(NoticeHost, { key: "focus", initial: "1.9.8" })));
      await act(async () => { vi.advanceTimersByTime(6000); });
      const changelogBtn = container.querySelector('.update-notice button:not([aria-label])') as HTMLButtonElement;
      await act(async () => { changelogBtn.focus(); });
      await act(async () => { vi.advanceTimersByTime(30000); });
      expect(container.querySelector(".update-notice")).not.toBeNull();
      expect(closeSpy).not.toHaveBeenCalled();
      await act(async () => { changelogBtn.blur(); });
      await act(async () => { vi.advanceTimersByTime(7999); });
      expect(container.querySelector(".update-notice")).not.toBeNull();
      await act(async () => { vi.advanceTimersByTime(1); });
      expect(closeSpy).toHaveBeenCalledTimes(1);
      expect(container.querySelector(".update-notice")).toBeNull();

      // 3. 横幅因外部原因隐藏（未经 onClose）时定时器被清理
      closeSpy.mockClear();
      await act(async () => root.render(renderShell("1.9.8", "external")));
      await act(async () => { vi.advanceTimersByTime(3000); });
      await act(async () => root.render(renderShell(null, "external")));
      await act(async () => { vi.advanceTimersByTime(20000); });
      expect(closeSpy).not.toHaveBeenCalled();

      // 4. 组件卸载时定时器被清理
      closeSpy.mockClear();
      await act(async () => root.render(createElement(NoticeHost, { key: "unmount", initial: "1.9.8" })));
      await act(async () => { vi.advanceTimersByTime(3000); });
      await act(async () => root.unmount());
      await act(async () => { vi.advanceTimersByTime(20000); });
      expect(closeSpy).not.toHaveBeenCalled();
      root = createRoot(container);
    } finally {
      vi.useRealTimers();
    }
  });
});
