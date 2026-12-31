import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import type { Board } from "./core/board";
import { BUILTIN_TABLE, type CapabilityTable } from "./core/capabilities";
import type { BoardChange } from "./core/edit";
import type { Runner, RunTarget } from "./core/runner";
import { useRunner } from "./ui/useRunner";
import { useAppTheme } from "./ui/useTheme";
import { useBoardPack } from "./ui/useBoardPack";
import { useResumeVideoTasks, useRunCallbacks } from "./ui/appRunHooks";
import { useBoardSessions, type Session } from "./ui/useBoardSessions";
import { errorText } from "./core/errors";
import { useShell } from "./ui/shell";
import { useFeedbackReceipts } from "./ui/useFeedbackReceipts";
import { modalOpenOf } from "./ui/appHelpers";
import type { UiState } from "./core/uiState";
import { AppOverlays } from "./ui/appDialogs";
import type { UiStateCoordinator } from "./shell/uiStateCoordinator";
import { createSubmissionGuardHub } from "./core/submissionGuards";
import { DataRootProvider } from "./slices/dataRoot/context";
import type { DataRootWorkbenchPort } from "./slices/dataRoot/ports";
import { AppShell } from "./ui/appShell";
import { ModelSourcesProvider, useModelSourcesView } from "./slices/modelSources/context";
import { renameBlockedNotice } from "./ui/tabView";
import { isPristineNewBoard, useAppState, useRestoreTabs, useStartupReads, useToastTimer, type AppStore } from "./ui/useAppState";
import {
  appView,
  archivedAction,
  handledOf,
  lockedOf,
  orEmpty,
  settingsEnabled,
  versionOrEmpty,
  versionOrUndefined,
  canvasBoard,
  createBoardOrExplain,
  dismissBoardNotice,
  focusFor,
  openFromList,
  packMenuPick,
} from "./ui/appView";
import { UpdateProvider } from "./slices/update/context";
import type { UpdateWorkbenchPort } from "./slices/update/ports";
import { UsageProvider, useOptionalUsageView } from "./slices/usage/context";
import {
  activateBoard,
  boardFileOf,
  closeBoardList,
  applyActive,
  cancelTaskOn,
  checkActive,
  jumpToTask,
  openBoardList,
  openManageBoards,
  redoOn,
  togglePackMenu,
  undoOn,
} from "./ui/appCallbacks";
import {
  applyGuarded,
  archiveBoardAt as archiveBoardAction,
  closeBoard as closeBoardAction,
  deleteBoardAt as deleteBoardAction,
  discardMissing as discardMissingAction,
  exportBoardAt as exportBoardAction,
} from "./ui/appActions";

const EMPTY_BOARD: Board = { format_version: 2, title: "", viewport: { zoom: 1, x: 0, y: 0 }, nodes: [], edges: [], extra: {} };

function hasModifier(e: KeyboardEvent): boolean {
  return e.ctrlKey || e.metaKey || e.altKey || e.shiftKey;
}

function f2BlockedByContext(
  e: KeyboardEvent,
  modalOpen: boolean,
  isEditableTarget: (target: EventTarget | null) => boolean,
): boolean {
  if (e.key !== "F2" || hasModifier(e) || modalOpen || isEditableTarget(e.target)) return true;
  return Boolean(document.querySelector('[role="dialog"], [role="menu"]'));
}

function nextRenameRequest(prev: { key: string; nonce: number } | null, key: string) {
  return { key, nonce: (prev?.nonce ?? 0) + 1 };
}

function pendingCountOf(runner: Runner | null): number {
  return runner ? runner.getSnapshot().pending() : 0;
}

function activePathOf(sessions: readonly Session[], activeKey: string | null): string | undefined {
  return sessions.find((s) => s.key === activeKey)?.path;
}

function useTabActions(opts: {
  sessions: readonly Session[];
  closeOne: (key: string) => Promise<void>;
  copyAsNewBoard: (path: string) => Promise<string | null>;
  archiveBoardAtPath: (path: string) => Promise<void>;
  unarchiveBoard: (path: string) => Promise<string | null>;
  toast: (message: string) => void;
}) {
  const { sessions, closeOne, copyAsNewBoard, archiveBoardAtPath, unarchiveBoard, toast } = opts;
  const closeOtherTabs = useCallback(
    (keepKey: string) => {
      const others = sessions.filter((s) => s.key !== keepKey).map((s) => s.key);
      void (async () => {
        for (const k of others) await closeOne(k);
      })();
    },
    [sessions, closeOne],
  );
  const withSessionPath = useCallback(
    (key: string, run: (path: string) => void) => {
      const target = sessions.find((s) => s.key === key);
      if (target) run(target.path);
    },
    [sessions],
  );
  const copyTab = useCallback((key: string) => withSessionPath(key, (p) => void archivedAction(p, copyAsNewBoard, toast)), [withSessionPath, copyAsNewBoard, toast]);
  const archiveTab = useCallback((key: string) => withSessionPath(key, (p) => void archiveBoardAtPath(p).catch((e) => toast(errorText(e)))), [withSessionPath, archiveBoardAtPath, toast]);
  const unarchiveTab = useCallback((key: string) => withSessionPath(key, (p) => void archivedAction(p, unarchiveBoard, toast)), [withSessionPath, unarchiveBoard, toast]);
  return { closeOtherTabs, copyTab, archiveTab, unarchiveTab };
}

function useF2Rename(
  active: Session | undefined,
  archived: boolean,
  modalOpen: boolean,
  isEditableTarget: (target: EventTarget | null) => boolean,
  toast: (message: string) => void,
) {
  const [renameRequest, setRenameRequest] = useState<{ key: string; nonce: number } | null>(null);
  const f2Ref = useRef({ active, archived, modalOpen });
  f2Ref.current = { active, archived, modalOpen };
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const { active: cur, archived: isArch, modalOpen: modal } = f2Ref.current;
      if (!cur || f2BlockedByContext(e, modal, isEditableTarget)) return;
      e.preventDefault();
      const blocked = renameBlockedNotice(cur, isArch);
      if (blocked) toast(blocked);
      else setRenameRequest((prev) => nextRenameRequest(prev, cur.key));
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [isEditableTarget, toast]);
  return renameRequest;
}

interface UiPersistenceSnapshot {
  metadataReady: boolean;
}

function favoritesReadyOf(settings: { loaded: boolean; favoritesReadFailed: boolean }): boolean {
  return settings.loaded && !settings.favoritesReadFailed;
}

async function persistRepairedUi(persistUi: () => Promise<void>, toast: (message: string) => void): Promise<void> {
  try {
    await persistUi();
  } catch (e) {
    toast(`界面偏好保存失败：${errorText(e)}`);
  }
}

type UiPersistenceBoards = {
  snapshot(): { sessions: Session[]; activeKey: string | null };
  openPath(path: string, activate?: boolean): Promise<boolean>;
  dropSession(key: string): void;
  setActiveKey(next: string | null | ((prev: string | null) => string | null)): void;
  keyOf(path: string): string | null;
};

interface WorkbenchRecoveryDeps {
  coordinator: UiStateCoordinator;
  boards: UiPersistenceBoards;
  toast: (message: string) => void;
  fallbackKeyRef: { current: string | null };
  initialUiRef: { current: UiState | null };
  uiRef: { current: UiPersistenceSnapshot };
}

function dropFallbackAfterRestore(
  boards: UiPersistenceBoards,
  fallbackKeyRef: { current: string | null },
  openedAny: boolean,
): void {
  const fallbackKey = fallbackKeyRef.current;
  if (!fallbackKey) return;
  const fallback = boards.snapshot().sessions.find((s) => s.key === fallbackKey);
  if (fallback && openedAny && isPristineNewBoard(fallback)) boards.dropSession(fallback.key);
  fallbackKeyRef.current = null;
}

function focusRecoveredBoard(boards: UiPersistenceBoards, activeBoard: string | null): void {
  if (!activeBoard) return;
  const activeKey = boards.keyOf(activeBoard);
  if (activeKey) boards.setActiveKey(activeKey);
}

async function restoreRecoveredWorkbench(deps: WorkbenchRecoveryDeps): Promise<boolean> {
  const latest = await deps.coordinator.workbench.read();
  if (latest.readFailed) return false;
  let openedAny = false;
  for (const path of latest.state.open_boards) {
    try {
      if (await deps.boards.openPath(path, false)) openedAny = true;
    } catch (e) {
      deps.toast(errorText(e));
    }
  }
  dropFallbackAfterRestore(deps.boards, deps.fallbackKeyRef, openedAny);
  focusRecoveredBoard(deps.boards, latest.state.active_board);
  deps.initialUiRef.current = latest.state;
  return true;
}

interface UiPersistenceDeps {
  coordinator: UiStateCoordinator;
  boards: UiPersistenceBoards;
  store: AppStore;
  toast: (message: string) => void;
  fallbackKeyRef: { current: string | null };
  favoritesReady: boolean;
}

function useUiPersistence({ coordinator, boards, store, toast, fallbackKeyRef, favoritesReady }: UiPersistenceDeps) {
  const { state, initialUi: initialUiRef, uiReadFailedRef } = store;
  const boardsRef = useRef(boards);
  boardsRef.current = boards;
  const uiRef = useRef<UiPersistenceSnapshot>({ metadataReady: state.metadataReady });
  uiRef.current = { metadataReady: state.metadataReady };
  const writeUi = useCallback(() => {
    const ui = uiRef.current;
    if (!ui.metadataReady || uiReadFailedRef.current) return Promise.resolve();
    const snapshot = boardsRef.current.snapshot();
    const active = snapshot.sessions.find((s) => s.key === snapshot.activeKey);
    return coordinator.workbench.write({
      openBoards: snapshot.sessions.map((s) => s.path),
      activeBoard: active?.path ?? null,
    }).then(() => undefined);
  }, [coordinator, uiReadFailedRef]);
  const persistUi = writeUi;
  const workbenchRecovered = useRef(false);

  // 界面状态恢复由切片收藏面驱动：收藏读取/合并成功后，工作台重新载入磁盘上的标签页与已读版本再恢复写盘。
  useEffect(() => {
    if (!favoritesReady || !state.metadataReady || !uiReadFailedRef.current || workbenchRecovered.current) return;
    workbenchRecovered.current = true;
    void (async () => {
      const restored = await restoreRecoveredWorkbench({
        coordinator,
        boards: boardsRef.current,
        toast,
        fallbackKeyRef,
        initialUiRef,
        uiRef,
      });
      if (!restored) {
        workbenchRecovered.current = false;
        return;
      }
      uiReadFailedRef.current = false;
      await persistRepairedUi(persistUi, toast);
    })();
  }, [favoritesReady, state.metadataReady, coordinator, fallbackKeyRef, initialUiRef, persistUi, toast, uiReadFailedRef]);

  return { persistUi };
}

export interface AppProps {
  version?: string | null;
}

export function App({ version }: AppProps) {
  const port = useShell();
  const store = useAppState();
  const [table, setTable] = useState<CapabilityTable>(BUILTIN_TABLE);
  const toast = useCallback((message: string) => store.setToastText(message), [store.setToastText]);
  // 工作台根部挂载存储用量切片上下文：顶栏提醒、高级设置面板与窄刷新触发器共享同一控制器。
  return (
    <UsageProvider host={port.usage} enabled={store.state.metadataReady && !!port.userRoot}>
      <ModelSourcesProvider port={port.core.modelSources} table={table} onNotice={toast}>
        <AppWorkbench version={version} store={store} table={table} setTable={setTable} />
      </ModelSourcesProvider>
    </UsageProvider>
  );
}

function AppWorkbench({ version, store, table, setTable }: AppProps & {
  store: AppStore;
  table: CapabilityTable;
  setTable: Dispatch<SetStateAction<CapabilityTable>>;
}) {
  const port = useShell();
  const uiState = port.uiState;
  const userRoot = port.userRoot;
  const feedbackReceipts = useFeedbackReceipts(port);
  const { state } = store;
  const usage = useOptionalUsageView();
  const modelSources = useModelSourcesView();
  const settings = modelSources.snapshot;
  const settingsController = modelSources.controller;
  const theme = useAppTheme({
    settings: { loaded: settings.loaded, settings: settings.settings, setTheme: (choice) => { void settingsController.setTheme(choice); } },
    ui: port.ui,
  });
  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [tabMenuOpen, setTabMenuOpen] = useState(false);
  // 来源投影由切片快照统一提供：旧编辑/成本辅助读内置发现，多来源任务视图直接用按前缀索引。
  const builtinDiscovery = settings.builtinDiscovery;
  const sourcesRecord = settings.sourcesByPrefix;
  const envRef = useRef({ table, discovery: builtinDiscovery, sources: sourcesRecord });
  envRef.current = { table, discovery: builtinDiscovery, sources: sourcesRecord };
  const runnerRef = useRef<Runner | null>(null);
  const boards = useBoardSessions(
    userRoot,
    useCallback((key: string) => ({ ...envRef.current, locked: runnerRef.current!.getSnapshot().board(key).locked }), []),
  );
  const { sessions, activeKey, openPath, createBoard } = boards;
  const startupFallbackKeyRef = useRef<string | null>(null);

  const { apply, check, undoBoard, redoBoard } = boards;
  const applyOne = useCallback(
    (key: string, change: BoardChange) => applyGuarded(apply, boards.flushNow, key, change),
    [apply, boards],
  );
  const { runner, snapshot: runState } = useRunner(applyOne, settings.settings.concurrency);
  runnerRef.current = runner;

  const toast = useCallback((message: string) => store.setToastText(message), [store.setToastText]);
  const submissionGuards = useMemo(
    () => createSubmissionGuardHub((guard) => runner.setSubmissionGuard(guard)),
    [runner],
  );

  const pack = useBoardPack(userRoot, boards, toast);
  const packBusy = pack.dialog?.state.stage === "progress";
  const dataRootWorkbench = useMemo<DataRootWorkbenchPort>(() => ({
    pendingTasks: () => pendingCountOf(runner),
    packBusy: () => packBusy,
    flushBoards: () => boards.flushAll(),
    hasUnsavedChanges: () => boards.hasUnsavedChanges(),
    setSubmissionGuard: submissionGuards.scope("data-root").set,
  }), [boards, packBusy, runner, submissionGuards]);

  useToastTimer(state.toastText, store.setToastText);
  useStartupReads(
    {
      capabilityOverride: () => port.meta.readCapabilityOverride(),
      uiState: () => uiState.workbench.read(),
      syncFavorites: () => settingsController.reloadFavorites(),
    },
    store,
    setTable,
  );

  const confirmCtx = useMemo(
    () => ({ table, discovery: builtinDiscovery, sources: sourcesRecord, concurrency: settings.settings.concurrency, probe: port.core.imageProbe }),
    [table, builtinDiscovery, sourcesRecord, settings.settings.concurrency],
  );

  const currentSettings = settingsController.currentState;
  const targetOf = useCallback(
    (boardKey: string): RunTarget => {
      // 探测/确认可能跨过保存并发生在下一次 React 渲染前；提交目标必须同步读取最新已发布设置。
      const latest = currentSettings();
      return { boardKey, boardFile: boards.boardFileName(boardKey), table, userRoot, ...latest.runTarget };
    },
    [boards, table, userRoot, currentSettings],
  );
  const { openRun, viewSendText, copyText, doRegenerate, runNow } = useRunCallbacks({
    activeKey,
    userRoot,
    hasApiKey: settings.anyApiKeyConfigured,
    boards,
    runner,
    runState,
    ctx: confirmCtx,
    targetOf,
    toast,
    openSettings: () => store.setSettingsOpen(true),
    setConfirm: (c) => store.setConfirm(c),
    setSendText: (item) => store.setSendText(item),
  });

  useResumeVideoTasks({
    sessions,
    userRoot,
    enabled: settings.loaded && state.metadataReady,
    hasApiKey: settings.anyApiKeyConfigured,
    runner,
    targetOf,
    onNeedsApiKey: (n) => toast(`有 ${n} 个视频任务待续查，请先配置 API 密钥，配置后将自动续查`),
    onCredentialRevisionMissing: settingsController.reloadMissingCredentialRevisions,
  });

  const cancelTask = useCallback((taskNodeId: string) => cancelTaskOn(runner, activeKey, taskNodeId), [runner, activeKey]);
  const canvasHandlersRef = useRef({ apply, check, undoBoard, redoBoard, activeKey, openRun, viewSendText });
  canvasHandlersRef.current = { apply, check, undoBoard, redoBoard, activeKey, openRun, viewSendText };
  const onCanvasApply = useCallback((change: BoardChange) => applyActive(canvasHandlersRef.current.apply, canvasHandlersRef.current.activeKey, change) as ReturnType<typeof apply>, []);
  const onCanvasCheck = useCallback((change: BoardChange) => checkActive(canvasHandlersRef.current.check, canvasHandlersRef.current.activeKey, change) as ReturnType<typeof check>, []);
  const onCanvasUndo = useCallback(() => undoOn(canvasHandlersRef.current.undoBoard, canvasHandlersRef.current.activeKey), []);
  const onCanvasRedo = useCallback(() => redoOn(canvasHandlersRef.current.redoBoard, canvasHandlersRef.current.activeKey), []);
  const onCanvasRun = useCallback((ids: string[]) => void canvasHandlersRef.current.openRun(ids), []);
  const onCanvasViewSendText = useCallback((id: string) => void canvasHandlersRef.current.viewSendText(id), []);

  const closeOne = useCallback(
    async (key: string) => {
      await closeBoardAction(
        {
          pending: (k) => runner.getSnapshot().pending(k),
          resumablePending: (k) => runner.getSnapshot().resumablePending(k),
          ask: (text, options) => port.ui.ask(text, options),
          closeRunner: (k) => runner.closeBoard(k),
          closeSessions: (k) => boards.closeBoard(k),
        },
        key,
      );
    },
    [runner, boards],
  );

  const deleteBoardAt = useCallback(
    async (path: string) => {
      await deleteBoardAction(
        {
          keyOf: (p) => boards.keyOf(p),
          pending: (k) => runner.getSnapshot().pending(k),
          ask: (text, options) => port.ui.ask(text, options),
          closeRunner: (k) => runner.closeBoard(k),
          deleteSessions: (k) => boards.deleteBoard(k),
          removeDirect: (p) => port.board.remove(p),
        },
        path,
      );
    },
    [boards, runner],
  );

  const archiveBoardAtPath = useCallback(
    async (path: string) => {
      await archiveBoardAction(
        {
          keyOf: (p) => boards.keyOf(p),
          pending: (k) => runner.getSnapshot().pending(k),
          ask: (text, options) => port.ui.ask(text, options),
          closeRunner: (k) => runner.closeBoard(k),
          archiveSessions: (p) => boards.archiveBoard(p),
        },
        path,
      );
    },
    [boards, runner],
  );

  const exportBoardAt = useCallback(
    async (path: string) => {
      await exportBoardAction(
        {
          keyOf: (p) => boards.keyOf(p),
          open: (p, activate) => openPath(p, activate),
          prepareExport: (k) => pack.prepareExport(k),
          toast,
        },
        path,
      );
    },
    [boards, openPath, pack, toast],
  );

  const discardMissingBoard = useCallback(
    async (key: string) => {
      await discardMissingAction(
        {
          ask: (text, options) => port.ui.ask(text, options),
          closeRunner: (k) => runner.closeBoard(k),
          dropSession: (k) => boards.dropSession(k),
        },
        key,
      );
    },
    [runner, boards],
  );

  const createOne = useCallback((onCreated?: (key: string) => void) => createBoardOrExplain(createBoard, toast, onCreated), [createBoard, toast]);

  useRestoreTabs(
    {
      metadataReady: state.metadataReady,
      settingsLoaded: settings.loaded,
      openPath,
      createBoardOrExplain: createOne,
      toast,
      snapshot: boards.snapshot,
      dropSession: boards.dropSession,
      keyOf: boards.keyOf,
      setActiveKey: boards.setActiveKey,
    },
    store,
    startupFallbackKeyRef,
  );

  const { persistUi } = useUiPersistence({
    coordinator: uiState,
    boards,
    store,
    toast,
    fallbackKeyRef: startupFallbackKeyRef,
    favoritesReady: favoritesReadyOf(settings),
  });
  const updateWorkbench = useMemo<UpdateWorkbenchPort>(() => ({
    facts: () => ({
      version: versionOrUndefined(version),
      metadataReady: state.metadataReady,
      ready: state.ready,
      boardsReady: state.ready,
      settingsLoaded: settings.loaded,
      pendingTasks: runner.getSnapshot().pending(),
      unsavedChanges: boards.hasUnsavedChanges(),
    }),
    setSubmissionGuard: submissionGuards.scope("update").set,
    saveBoards: () => boards.flushAll(),
    saveUi: async () => { await persistUi(); },
  }), [version, state.metadataReady, state.ready, settings.loaded, runner, boards, persistUi, submissionGuards]);

  const uiSignature = JSON.stringify([sessions.map((s) => s.path), activePathOf(sessions, activeKey)]);
  const persistRef = useRef(persistUi);
  persistRef.current = persistUi;
  const ready = state.ready;
  useEffect(() => {
    if (!ready) return;
    void persistRef.current().catch((e) => toast(`界面偏好保存失败：${errorText(e)}`));
  }, [ready, uiSignature, toast]);

  const view = appView({ sessions, activeKey, userRoot });
  const modalOpen = modalOpenOf({
    settingsOpen: state.settingsOpen, boardListOpen: state.boardListOpen,
    confirmOpen: state.confirm !== null, sendTextOpen: state.sendText !== null, packDialogOpen: pack.dialog !== null,
    packMenuOpen: state.packMenu !== null, tabMenuOpen, feedbackOpen,
  });
  const { closeOtherTabs, copyTab, archiveTab, unarchiveTab } = useTabActions({
    sessions,
    closeOne,
    copyAsNewBoard: boards.copyAsNewBoard,
    archiveBoardAtPath,
    unarchiveBoard: boards.unarchiveBoard,
    toast,
  });
  const renameRequest = useF2Rename(view.active, view.activeArchived, modalOpen, port.ui.isEditableTarget, toast);

  if (state.fatal) return <div className="fatal">启动失败：{state.fatal}</div>;

  const activeRun = runState.board(orEmpty(activeKey));
  return (
    <DataRootProvider
      host={port.dataRoot}
      confirm={(text) => port.ui.ask(text)}
      reload={() => window.location.reload()}
      notify={toast}
      preferences={uiState.workbench}
      workbench={dataRootWorkbench}
    >
    <UpdateProvider host={port.update} preferences={uiState.lastSeenVersion} workbench={updateWorkbench}>
      <AppShell
        view={view} sessions={sessions} activeKey={activeKey} userRoot={userRoot} ready={ready}
        renameRequest={renameRequest}
        packMenu={state.packMenu}
        boardListOpen={state.boardListOpen} manageBoards={state.manageBoards}
        settingsLoaded={settingsEnabled(settings.loaded, userRoot)} tableError={state.tableError}
        settingsFileProblem={settings.fileProblem} settingsOpen={state.settingsOpen}
        feedbackUnread={feedbackReceipts.unreadCount} feedbackNeedsInfo={feedbackReceipts.needsInfoCount}
        runIndicator={{
          active: runState.active, activity: runState.activity, titleOf: view.titleOf,
          onJump: (t) => jumpToTask(boards.setActiveKey, store.setFocus, state.focus, t),
          onCancelCopy: (taskId) => runner.cancel({ kind: "copy", taskId }),
          onCancelWaiting: () => runner.cancel({ kind: "waiting" }),
        }}
        canvasProps={{
          board: canvasBoard(view.active, EMPTY_BOARD), boardFile: boardFileOf(view.active), table, userRoot: orEmpty(userRoot),
          apply: onCanvasApply, check: onCanvasCheck, locked: lockedOf(activeRun.locked),
          onUndo: onCanvasUndo, onRedo: onCanvasRedo, undoLabel: view.undoLabel, redoLabel: view.redoLabel, toast,
          runNodes: activeRun.nodes, handled: handledOf(activeRun.handled),
          onRun: onCanvasRun, onCancelTask: cancelTask, onRegenerate: doRegenerate, onViewSendText: onCanvasViewSendText,
          toolbarSlot, theme: theme.effective, readOnly: view.activeArchived, modalOpen, focus: focusFor(state.focus, view.active),
        }}
        onActivate={(key) => activateBoard(boards.setActiveKey, () => store.setFocus(null), key)}
        onCloseTab={(key) => void closeOne(key)} onCloseOtherTabs={closeOtherTabs}
        onRename={(key, title) => void boards.renameBoard(key, title)}
        onCreate={() => void createOne()} onOpenList={() => openBoardList(boards.flushAll, store.setBoardListOpen)}
        onExportPack={(key) => void pack.prepareExport(key)}
        onCopyTab={copyTab} onArchiveTab={archiveTab} onUnarchiveTab={unarchiveTab} onNotify={toast}
        onTabMenuOpenChange={setTabMenuOpen}
        onOpenListItem={(path) => openFromList(openPath, toast, path)}
        onCloseBoardList={() => { closeBoardList(store.setBoardListOpen, store.setManageBoards); usage?.trigger.refresh(); }}
        onDeleteBoard={deleteBoardAt} onRenameBoard={boards.renameBoardAt} onArchiveBoard={archiveBoardAtPath}
        onUnarchiveBoard={boards.unarchiveBoard} onCopyBoard={boards.copyAsNewBoard}
        onExportBoard={(path) => void exportBoardAt(path).catch((e) => toast(errorText(e)))}
        onTogglePackMenu={(at) => store.setPackMenu(togglePackMenu(state.packMenu, at))}
        onPackMenuPick={(action) => packMenuPick(action, view.active, () => void pack.importPack(), (k) => void pack.prepareExport(k))}
        onPackMenuClose={() => store.setPackMenu(null)} onDismissTableError={() => store.setTableError(null)}
        onOpenSettings={() => store.setSettingsOpen(true)}
        onManageBoards={() => openManageBoards(boards.flushAll, store.setManageBoards, store.setBoardListOpen)}
        onUnarchive={() => void archivedAction(view.archived, boards.unarchiveBoard, toast)}
        onCopyArchived={() => void archivedAction(view.archived, boards.copyAsNewBoard, toast)}
        onDismissBoardNotice={() => dismissBoardNotice(view.active, boards.dismissNotice)}
        onReload={(key) => void boards.reload(key)} onRetrySave={(key) => void boards.retrySave(key)}
        onExportFailure={(key) => void pack.prepareExport(key)} onCloseMissing={(key) => void discardMissingBoard(key)}
        onImportPack={() => void pack.importPack()} onOpenFeedback={() => { setFeedbackOpen(true); feedbackReceipts.activate(); }}
        theme={theme} onToolbarSlot={setToolbarSlot}
      />
      <AppOverlays
        settingsOpen={state.settingsOpen} onSettingsClose={() => store.setSettingsOpen(false)}
        version={versionOrEmpty(version)}
        build={versionOrEmpty(version)} feedbackOpen={feedbackOpen} onFeedbackClose={() => setFeedbackOpen(false)}
        feedbackReceipts={feedbackReceipts}
        feedbackBoardName={activeKey ? view.titleOf(activeKey) : ""}
        confirm={state.confirm}
        onConfirmCancel={() => store.setConfirm(null)}
        onConfirm={(ids) => void runNow(state.confirm!.boardKey, state.confirm!.board, ids)}
        sendText={state.sendText}
        onCopyText={copyText}
        onSendTextClose={() => store.setSendText(null)}
        packDialog={pack.dialog}
        toastText={state.toastText}
        table={table}
      />
    </UpdateProvider>
    </DataRootProvider>

  );
}
