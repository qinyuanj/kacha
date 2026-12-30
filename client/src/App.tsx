import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { newBoard, type Board } from "./core/board";
import { BUILTIN_TABLE, type CapabilityTable } from "./core/capabilities";
import type { BoardChange } from "./core/edit";
import type { Runner, RunTarget } from "./core/runner";
import type { Discovery, SourceState } from "./core/settings";
import { toggleFavoriteModel } from "./core/modelFavorites";
import { resumeNeedsSourceKey } from "./core/modelSources";
import type { AwaitingResumePredicate } from "./core/submission";
import type { UpdatePreparationPorts } from "./core/updatePreparation";
import { shouldShowUpdateNotice } from "./core/changelog";
import { useUsageLimit } from "./ui/useUsageLimit";
import { useRunner } from "./ui/useRunner";
import { useSettings } from "./ui/useSettings";
import { useAppTheme } from "./ui/useTheme";
import { useBoardPack } from "./ui/useBoardPack";
import { useResumeVideoTasks, useRunCallbacks } from "./ui/appRunHooks";
import { useBoardSessions, type Session } from "./ui/useBoardSessions";
import { samePath } from "./ui/boardSessions";
import { errorText } from "./core/errors";
import { useShell } from "./ui/shell";
import { useUpdate } from "./ui/useUpdate";
import { useUpdateAutoInstall } from "./ui/useUpdateAutoInstall";
import { useFeedbackReceipts } from "./ui/useFeedbackReceipts";
import { updateStatusView } from "./ui/updateView";
import { modalOpenOf } from "./ui/appHelpers";
import type { UiState } from "./core/uiState";
import { AppOverlays } from "./ui/appDialogs";
import { createDataRootActions } from "./ui/dataRootMove";
import { AppShell } from "./ui/appShell";
import { renameBlockedNotice } from "./ui/tabView";
import { createUiStateCoordinator, type UiStateCoordinator } from "./shell/uiStateCoordinator";
import { useAppState, useRestoreTabs, useStartupReads, useToastTimer, useVersionNotice, type AppStore } from "./ui/useAppState";
import {
  appView,
  archivedAction,
  handledOf,
  lockedOf,
  orEmpty,
  settingsEnabled,
  usageEnabled,
  versionOrEmpty,
  versionOrUndefined,
  canvasBoard,
  createBoardOrExplain,
  dismissBoardNotice,
  focusFor,
  openFromList,
  packMenuPick,
  updateNoticeOf,
  usageNoticeOf,
} from "./ui/appView";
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
  lastSeenVersion: string | undefined;
  favoriteModels: readonly string[];
}

async function persistRepairedUi(persistUi: () => Promise<void>, toast: (message: string) => void): Promise<void> {
  try {
    await persistUi();
  } catch (e) {
    toast(`界面偏好保存失败：${errorText(e)}`);
  }
}

function isPristineNewBoard(session: Session): boolean {
  return session.status === "ok" && JSON.stringify(session.board) === JSON.stringify(newBoard());
}

function sameFavorites(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index]);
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
  store: Pick<AppStore, "setLastSeenVersion">;
  toast: (message: string) => void;
  fallbackPathRef: { current: string | null };
  initialUiRef: { current: UiState | null };
  uiRef: { current: UiPersistenceSnapshot };
}

function dropFallbackAfterRestore(
  boards: UiPersistenceBoards,
  fallbackPathRef: { current: string | null },
  openedAny: boolean,
): void {
  const fallbackPath = fallbackPathRef.current;
  if (!fallbackPath) return;
  const fallback = boards.snapshot().sessions.find((s) => samePath(s.path, fallbackPath));
  if (fallback && openedAny && isPristineNewBoard(fallback)) boards.dropSession(fallback.key);
  fallbackPathRef.current = null;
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
  dropFallbackAfterRestore(deps.boards, deps.fallbackPathRef, openedAny);
  focusRecoveredBoard(deps.boards, latest.state.active_board);
  deps.initialUiRef.current = latest.state;
  deps.uiRef.current = { ...deps.uiRef.current, lastSeenVersion: latest.state.last_seen_version };
  deps.store.setLastSeenVersion(latest.state.last_seen_version);
  return true;
}

interface FavoriteDrainDeps {
  coordinator: UiStateCoordinator;
  persistUi: () => Promise<void>;
  toast: (message: string) => void;
  pendingFavoriteToggles: { current: string[] };
  workbenchRecovered: { current: boolean };
  uiReadFailedRef: { current: boolean };
  publishFavorites(confirmed: readonly string[]): void;
  restoreWorkbench(): Promise<boolean>;
}

async function finishWorkbenchRecovery(deps: FavoriteDrainDeps): Promise<boolean> {
  if (!deps.workbenchRecovered.current || deps.pendingFavoriteToggles.current.length > 0 || !deps.uiReadFailedRef.current) return false;
  deps.uiReadFailedRef.current = false;
  await persistRepairedUi(deps.persistUi, deps.toast);
  return true;
}

async function drainFavoriteToggles(deps: FavoriteDrainDeps): Promise<void> {
  while (true) {
    while (deps.pendingFavoriteToggles.current.length > 0) {
      const favoriteId = deps.pendingFavoriteToggles.current[0];
      const result = await deps.coordinator.favorites.toggle(favoriteId);
      if (!result.ok && result.reason === "read") {
        deps.toast(`读取界面偏好失败，收藏暂未保存：${errorText(result.error)}`);
        break;
      }
      deps.pendingFavoriteToggles.current.shift();
      if (!result.ok) deps.toast(`界面偏好保存失败：${errorText(result.error)}`);
      if (deps.uiReadFailedRef.current && !deps.workbenchRecovered.current) {
        deps.workbenchRecovered.current = await deps.restoreWorkbench();
      }
      deps.publishFavorites(result.favorites);
    }
    const recovered = await finishWorkbenchRecovery(deps);
    if (!recovered || deps.pendingFavoriteToggles.current.length === 0) break;
  }
}

interface UiPersistenceDeps {
  coordinator: UiStateCoordinator;
  boards: UiPersistenceBoards;
  store: AppStore;
  toast: (message: string) => void;
  fallbackPathRef: { current: string | null };
}

function useUiPersistence({ coordinator, boards, store, toast, fallbackPathRef }: UiPersistenceDeps) {
  const { state, initialUi: initialUiRef, uiReadFailedRef } = store;
  const boardsRef = useRef(boards);
  boardsRef.current = boards;
  const uiRef = useRef<UiPersistenceSnapshot>({
    metadataReady: state.metadataReady,
    lastSeenVersion: state.lastSeenVersion,
    favoriteModels: state.favoriteModels,
  });
  uiRef.current = {
    metadataReady: state.metadataReady,
    lastSeenVersion: state.lastSeenVersion,
    favoriteModels: state.favoriteModels,
  };
  const writeUi = useCallback(() => {
    const ui = uiRef.current;
    if (!ui.metadataReady || uiReadFailedRef.current) return Promise.resolve();
    const snapshot = boardsRef.current.snapshot();
    const active = snapshot.sessions.find((s) => s.key === snapshot.activeKey);
    return coordinator.workbench.write({
      openBoards: snapshot.sessions.map((s) => s.path),
      activeBoard: active?.path ?? null,
      lastSeenVersion: ui.lastSeenVersion,
    }).then(() => undefined);
  }, [coordinator, uiReadFailedRef]);
  const persistUi = writeUi;
  const pendingFavoriteToggles = useRef<string[]>([]);
  const favoriteDrain = useRef<Promise<void> | null>(null);
  const workbenchRecovered = useRef(false);

  const publishFavorites = useCallback((confirmed: readonly string[]) => {
    store.setFavoriteModels((previous) => {
      const next = pendingFavoriteToggles.current.reduce((current, id) => toggleFavoriteModel(current, id), confirmed);
      return sameFavorites(previous, next) ? previous : next;
    });
  }, [store]);

  const restoreWorkbench = useCallback(
    () => restoreRecoveredWorkbench({
      coordinator,
      boards: boardsRef.current,
      store,
      toast,
      fallbackPathRef,
      initialUiRef,
      uiRef,
    }),
    [coordinator, fallbackPathRef, initialUiRef, store, toast],
  );

  const startFavoriteDrain = useCallback(() => {
    if (favoriteDrain.current) return;
    const run = drainFavoriteToggles({
      coordinator,
      persistUi,
      toast,
      pendingFavoriteToggles,
      workbenchRecovered,
      uiReadFailedRef,
      publishFavorites,
      restoreWorkbench,
    });
    favoriteDrain.current = run;
    void run.catch((e) => toast(`界面偏好保存失败：${errorText(e)}`)).finally(() => {
      if (favoriteDrain.current === run) favoriteDrain.current = null;
    });
  }, [coordinator, persistUi, publishFavorites, restoreWorkbench, toast, uiReadFailedRef]);

  const toggleFavorite = useCallback((favoriteId: string) => {
    store.setFavoriteModels((previous) => toggleFavoriteModel(previous, favoriteId));
    pendingFavoriteToggles.current.push(favoriteId);
    startFavoriteDrain();
  }, [startFavoriteDrain, store]);
  return { persistUi, toggleFavorite };
}

export interface AppProps {
  version?: string | null;
}

export function App({ version }: AppProps) {
  const port = useShell();
  const uiState = useMemo(() => createUiStateCoordinator(port.meta), [port.meta]);
  const userRoot = port.userRoot;
  const feedbackReceipts = useFeedbackReceipts(port);
  const store = useAppState();
  const { state } = store;
  const settings = useSettings();
  const theme = useAppTheme({ settings, ui: port.ui });
  const [table, setTable] = useState<CapabilityTable>(BUILTIN_TABLE);
  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  const [tabMenuOpen, setTabMenuOpen] = useState(false);
  // 旧编辑/成本辅助仍消费单一 Discovery：这里只镜像内置来源，多来源任务视图直接用 sourcesRecord。
  const builtinDiscovery = useMemo<Discovery>(
    () => settings.sources.find((state) => state.source.prefix === "lzxsvn")?.discovery ?? { source: "none" },
    [settings.sources],
  );
  const sourcesRecord = useMemo<Record<string, SourceState>>(
    () => Object.fromEntries(settings.sources.map((state) => [state.source.prefix, state])),
    [settings.sources],
  );
  const envRef = useRef({ table, discovery: builtinDiscovery, sources: sourcesRecord });
  envRef.current = { table, discovery: builtinDiscovery, sources: sourcesRecord };
  const runnerRef = useRef<Runner | null>(null);
  const boards = useBoardSessions(
    userRoot,
    useCallback((key: string) => ({ ...envRef.current, locked: runnerRef.current!.getSnapshot().board(key).locked }), []),
  );
  const { sessions, activeKey, openPath, createBoard } = boards;
  const startupFallbackPathRef = useRef<string | null>(null);

  const { apply, check, undoBoard, redoBoard } = boards;
  const applyOne = useCallback(
    (key: string, change: BoardChange) => applyGuarded(apply, boards.flushNow, key, change),
    [apply, boards],
  );
  const { runner, snapshot: runState } = useRunner(applyOne, settings.settings.concurrency);
  runnerRef.current = runner;

  const toast = useCallback((message: string) => store.setToastText(message), [store.setToastText]);

  const pack = useBoardPack(userRoot, boards, toast);
  const movingRootRef = useRef(false);
  const packBusy = pack.dialog?.state.stage === "progress";
  const dataRootActions = useMemo(
    () =>
      createDataRootActions({
        movingRef: movingRootRef,
        flushAll: () => boards.flushAll(),
        hasUnsavedChanges: () => boards.hasUnsavedChanges(),
        pendingCount: () => pendingCountOf(runnerRef.current),
        packBusy,
        setSubmissionGuard: (guard) => runner.setSubmissionGuard(guard),
        toast,
        reload: () => window.location.reload(),
        rebaseUiState: (fromRoot, toRoot) => uiState.workbench.remapDataRoot(fromRoot, toRoot),
      }),
    [boards, packBusy, runner, toast, uiState],
  );

  useToastTimer(state.toastText, store.setToastText);
  useStartupReads(
    { capabilityOverride: () => port.meta.readCapabilityOverride(), uiState: () => uiState.workbench.read() },
    store,
    setTable,
  );
  useVersionNotice(state.metadataReady, version, state.lastSeenVersion, store.uiReadFailedRef.current, store.setLastSeenVersion);

  const confirmCtx = useMemo(
    () => ({ table, discovery: builtinDiscovery, sources: sourcesRecord, concurrency: settings.settings.concurrency, probe: port.core.imageProbe }),
    [table, builtinDiscovery, sourcesRecord, settings.settings.concurrency],
  );

  const currentSettings = settings.currentState;
  const targetOf = useCallback(
    (boardKey: string): RunTarget => {
      // 探测/确认可能跨过保存并发生在下一次 React 渲染前；提交目标必须同步读取最新已发布设置。
      const latest = currentSettings();
      return {
        boardKey, boardFile: boards.boardFileName(boardKey), table, userRoot,
        baseUrl: latest.settings.base_url, apiKey: "",
        sources: latest.settings.model_sources,
        sourceKeys: Object.fromEntries(latest.sources.map((state) => [state.source.prefix, state.keyConfigured])),
        sourceCredentials: Object.fromEntries(latest.sources.map((state) => [state.source.prefix, state.credentialRevision ?? ""])),
        sourceStates: Object.fromEntries(latest.sources.map((state) => [state.source.prefix, state])),
      };
    },
    [boards, table, userRoot, currentSettings],
  );
  const awaitingResume = useCallback<AwaitingResumePredicate>(
    (request) => resumeNeedsSourceKey(targetOf(activeKey ?? ""), request.remote.model, request.remote, settings.anyApiKeyConfigured),
    [targetOf, activeKey, settings.anyApiKeyConfigured],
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

  const createOne = useCallback(() => createBoardOrExplain(createBoard, toast), [createBoard, toast]);

  useRestoreTabs(
    {
      metadataReady: state.metadataReady,
      settingsLoaded: settings.loaded,
      openPath,
      createBoardOrExplain: createOne,
      toast,
      snapshot: boards.snapshot,
    },
    store,
    startupFallbackPathRef,
  );

  const openChangelog = useCallback(() => {
    store.setLastSeenVersion(versionOrUndefined(version));
    store.setChangelogOpen(true);
  }, [version, store]);

  const { persistUi, toggleFavorite } = useUiPersistence({
    coordinator: uiState,
    boards,
    store,
    toast,
    fallbackPathRef: startupFallbackPathRef,
  });

  const updateDeps = useMemo<UpdatePreparationPorts>(
    () => ({
      queue: {
        pending: () => runner.getSnapshot().pending(),
        setSubmissionGuard: (guard) => runner.setSubmissionGuard(guard),
      },
      saveBoards: () => boards.flushAll(),
      saveUi: async () => {
        await persistUi();
      },
      unsavedChanges: () => boards.hasUnsavedChanges(),
    }),
    [runner, boards, persistUi],
  );
  const update = useUpdate(updateDeps);
  const updateIdle = useCallback(
    () => ({
      boardsReady: state.ready,
      settingsLoaded: settings.loaded,
      pendingTasks: runner.getSnapshot().pending(),
      unsavedChanges: boards.hasUnsavedChanges(),
    }),
    [state.ready, settings.loaded, runner, boards],
  );
  const autoInstall = useUpdateAutoInstall({ snapshot: update.snapshot, loaded: update.loaded, idle: updateIdle, install: update.install });
  const updateStatus = updateStatusView({ snapshot: update.snapshot, auto: autoInstall.view });

  const uiSignature = JSON.stringify([sessions.map((s) => s.path), activePathOf(sessions, activeKey), state.lastSeenVersion]);
  const persistRef = useRef(persistUi);
  persistRef.current = persistUi;
  const ready = state.ready;
  useEffect(() => {
    if (!ready) return;
    void persistRef.current().catch((e) => toast(`界面偏好保存失败：${errorText(e)}`));
  }, [ready, uiSignature, toast]);

  const view = appView({ sessions, activeKey, userRoot });
  const usageLimit = useUsageLimit(usageEnabled(state.metadataReady, userRoot));
  const usageNotice = usageNoticeOf(usageLimit.notice, state.usageDismissed);
  const modalOpen = modalOpenOf({
    settingsOpen: state.settingsOpen, changelogOpen: state.changelogOpen, boardListOpen: state.boardListOpen,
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

  const updateNotice = updateNoticeOf(ready, versionOrEmpty(version), state.lastSeenVersion, shouldShowUpdateNotice);

  const activeRun = runState.board(orEmpty(activeKey));
  return (
    <>
      <AppShell
        view={view} sessions={sessions} activeKey={activeKey} userRoot={userRoot} ready={ready}
        renameRequest={renameRequest}
        version={versionOrEmpty(version)} updateNotice={updateNotice} packMenu={state.packMenu}
        boardListOpen={state.boardListOpen} manageBoards={state.manageBoards}
        settingsLoaded={settingsEnabled(settings.loaded, userRoot)} tableError={state.tableError}
        settingsFileProblem={settings.fileProblem} settingsOpen={state.settingsOpen}
        feedbackUnread={feedbackReceipts.unreadCount} feedbackNeedsInfo={feedbackReceipts.needsInfoCount}
        usageNotice={usageNotice} updateStatus={updateStatus} update={update} onDeferUpdate={autoInstall.defer}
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
          discovery: builtinDiscovery, sources: settings.sources, concurrency: settings.settings.concurrency,
          favoriteModels: state.favoriteModels,
          onToggleFavoriteModel: toggleFavorite,
          runNodes: activeRun.nodes, handled: handledOf(activeRun.handled),
          apiKeyConfigured: !settings.loaded || settings.anyApiKeyConfigured,
          awaitingResume,
          onRun: onCanvasRun, onCancelTask: cancelTask, onRegenerate: doRegenerate, onViewSendText: onCanvasViewSendText,
          toolbarSlot, theme: theme.effective, readOnly: view.activeArchived, modalOpen, focus: focusFor(state.focus, view.active),
        }}
        onActivate={(key) => activateBoard(boards.setActiveKey, () => store.setFocus(null), key)}
        onCloseTab={(key) => void closeOne(key)} onCloseOtherTabs={closeOtherTabs}
        onRename={(key, title) => void boards.renameBoard(key, title)}
        onCreate={() => void createOne()} onOpenList={() => openBoardList(boards.flushAll, store.setBoardListOpen)}
        onExportPack={(key) => void pack.prepareExport(key)} onOpenChangelog={openChangelog}
        onCopyTab={copyTab} onArchiveTab={archiveTab} onUnarchiveTab={unarchiveTab} onNotify={toast}
        onTabMenuOpenChange={setTabMenuOpen}
        onCloseUpdateNotice={() => store.setLastSeenVersion(versionOrUndefined(version))}
        onOpenListItem={(path) => openFromList(openPath, toast, path)}
        onCloseBoardList={() => { closeBoardList(store.setBoardListOpen, store.setManageBoards); usageLimit.refresh(); }}
        onDeleteBoard={deleteBoardAt} onRenameBoard={boards.renameBoardAt} onArchiveBoard={archiveBoardAtPath}
        onUnarchiveBoard={boards.unarchiveBoard} onCopyBoard={boards.copyAsNewBoard}
        onExportBoard={(path) => void exportBoardAt(path).catch((e) => toast(errorText(e)))}
        onTogglePackMenu={(at) => store.setPackMenu(togglePackMenu(state.packMenu, at))}
        onPackMenuPick={(action) => packMenuPick(action, view.active, () => void pack.importPack(), (k) => void pack.prepareExport(k))}
        onPackMenuClose={() => store.setPackMenu(null)} onDismissTableError={() => store.setTableError(null)}
        onOpenSettings={() => store.setSettingsOpen(true)}
        onManageBoards={() => openManageBoards(boards.flushAll, store.setManageBoards, store.setBoardListOpen)}
        onDismissUsage={() => store.setUsageDismissed(usageNotice?.level ?? null)}
        onUnarchive={() => void archivedAction(view.archived, boards.unarchiveBoard, toast)}
        onCopyArchived={() => void archivedAction(view.archived, boards.copyAsNewBoard, toast)}
        onDismissBoardNotice={() => dismissBoardNotice(view.active, boards.dismissNotice)}
        onReload={(key) => void boards.reload(key)} onRetrySave={(key) => void boards.retrySave(key)}
        onExportFailure={(key) => void pack.prepareExport(key)} onCloseMissing={(key) => void discardMissingBoard(key)}
        onImportPack={() => void pack.importPack()} onOpenFeedback={() => { setFeedbackOpen(true); feedbackReceipts.activate(); }}
        theme={theme} onToolbarSlot={setToolbarSlot}
      />
      <AppOverlays
        settings={settings} settingsOpen={state.settingsOpen} onSettingsClose={() => store.setSettingsOpen(false)}
        changelogOpen={state.changelogOpen} version={versionOrEmpty(version)} onChangelogClose={() => store.setChangelogOpen(false)}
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
        dataRoot={dataRootActions}
        table={table}
      />
    </>

  );
}
