import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { type Board } from "./core/board";
import { BUILTIN_TABLE, type CapabilityTable } from "./core/capabilities";
import type { BoardChange } from "./core/edit";
import type { Runner, RunTarget } from "./core/runner";
import type { UpdatePreparationPorts } from "./core/updatePreparation";
import { shouldShowUpdateNotice } from "./core/changelog";
import { useUsageLimit } from "./ui/useUsageLimit";
import { useRunner } from "./ui/useRunner";
import { useSettings } from "./ui/useSettings";
import { useAppTheme } from "./ui/useAppTheme";
import { useBoardPack } from "./ui/useBoardPack";
import { useRunCallbacks } from "./ui/appRunHooks";
import { useBoardSessions } from "./ui/useBoardSessions";
import { errorText } from "./core/errors";
import { useShell } from "./ui/shell";
import { useUpdate } from "./ui/useUpdate";
import { useUpdateAutoInstall } from "./ui/useUpdateAutoInstall";
import { updateStatusView } from "./ui/updateStatusView";
import { modalOpenOf, uiStateOf, uiStateText } from "./ui/appUiState";
import { AppOverlays } from "./ui/appDialogs";
import { createDataRootActions } from "./ui/dataRootMove";
import { AppShell } from "./ui/appShell";
import { useAppState, useRestoreTabs, useStartupReads, useToastTimer, useUiStateWriter, useVersionNotice } from "./ui/useAppState";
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

/** 没有画板时的占位画板（工作区这时不渲染画布）。 */
const EMPTY_BOARD: Board = { format_version: 2, title: "", viewport: { zoom: 1, x: 0, y: 0 }, nodes: [], edges: [], extra: {} };

/** 工作台的 props。 */
export interface AppProps {
  version?: string | null;
}

export function App({ version }: AppProps) {
  const port = useShell();
  const userRoot = port.userRoot;
  const store = useAppState();
  const { state } = store;
  const settings = useSettings();
  // 主题（#221）：接线收在 ui/useAppTheme，这里只拿到当前档位与切换动作。
  const theme = useAppTheme({ settings, ui: port.ui });
  const [table, setTable] = useState<CapabilityTable>(BUILTIN_TABLE);
  const [toolbarSlot, setToolbarSlot] = useState<HTMLElement | null>(null);
  const [feedbackOpen, setFeedbackOpen] = useState(false);
  // 编辑环境随渲染更新（能力表、网关发现），锁定集按画板现取运行器的最新快照；sessions 在每次画板变更时取。
  const envRef = useRef({ table, discovery: settings.discovery });
  envRef.current = { table, discovery: settings.discovery };
  const runnerRef = useRef<Runner | null>(null);
  const boards = useBoardSessions(
    userRoot,
    useCallback((key: string) => ({ ...envRef.current, locked: runnerRef.current!.getSnapshot().board(key).locked }), []),
  );
  const { sessions, activeKey, openPath, createBoard } = boards;

  const { apply, check, undoBoard, redoBoard } = boards;
  const applyOne = useCallback(
    (key: string, change: BoardChange) => applyGuarded(apply, boards.flushNow, key, change),
    [apply, boards],
  );
  const { runner, snapshot: runState } = useRunner(applyOne, settings.settings.concurrency);
  runnerRef.current = runner;

  const toast = useCallback((message: string) => store.setToastText(message), [store.setToastText]);

  // 导入与导出是两项能力（#131）：桌面壳能导入、还不能导出。
  const pack = useBoardPack(userRoot, boards, toast);
  const movingRootRef = useRef(false);
  const packBusy = pack.dialog?.state.stage === "progress";
  const dataRootActions = useMemo(
    () =>
      createDataRootActions({
        movingRef: movingRootRef,
        flushAll: () => boards.flushAll(),
        hasUnsavedChanges: () => boards.hasUnsavedChanges(),
        pendingCount: () => runnerRef.current?.getSnapshot().pending() ?? 0,
        packBusy,
        setSubmissionGuard: (guard) => runner.setSubmissionGuard(guard),
        toast,
        reload: () => window.location.reload(),
      }),
    [boards, packBusy, runner, toast],
  );

  useToastTimer(state.toastText, store.setToastText);
  useStartupReads(
    { capabilityOverride: () => port.meta.readCapabilityOverride(), uiState: () => port.meta.readUiState() },
    store,
    setTable,
  );
  useVersionNotice(state.metadataReady, version, state.lastSeenVersion, store.uiReadFailedRef.current, store.setLastSeenVersion);

  const confirmCtx = useMemo(
    () => ({ table, discovery: settings.discovery, concurrency: settings.settings.concurrency, probe: port.core.imageProbe }),
    [table, settings.discovery, settings.settings.concurrency],
  );

  const targetOf = useCallback(
    (boardKey: string): RunTarget => ({ boardKey, boardFile: boards.boardFileName(boardKey), table, userRoot, baseUrl: settings.settings.base_url, apiKey: settings.apiKey }),
    [boards, table, userRoot, settings.settings.base_url, settings.apiKey],
  );

  const { openRun, viewSendText, copyText, doRegenerate, runNow } = useRunCallbacks({
    activeKey,
    userRoot,
    apiKey: settings.apiKey,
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
          ask: (text, options) => port.ui.ask(text, options),
          closeRunner: (k) => runner.closeBoard(k),
          closeSessions: (k) => boards.closeBoard(k),
        },
        key,
      );
    },
    [runner, boards],
  );

  /**
   * 从画板列表删除：本页开着的先保存再带版本删、成功后关标签页；没开的直接删（#68）。失败以错误抛回列表；
   * 用户不肯停掉未完成的任务时什么都不做。
   */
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

  /** 归档（#90）：本页开着且有未完成的任务时先确认停掉（结果写不进只读画板），再保存、搬进归档子目录。 */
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

  /** 删除前导出画板包：没打开的先打开（导出流程以已打开的画板为准）。 */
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

  /** 放弃一块本机存储已不存在的画板：本页内容随之丢弃，先确认。 */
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

  /** 新建画板；画板位满时提示统一文案（#89）。 */
  const createOne = useCallback(() => createBoardOrExplain(createBoard, toast), [createBoard, toast]);

  useRestoreTabs(
    {
      metadataReady: state.metadataReady,
      settingsLoaded: settings.loaded,
      openPath,
      createBoardOrExplain: createOne,
      toast,
    },
    store,
  );

  const openChangelog = useCallback(() => {
    store.setLastSeenVersion(versionOrUndefined(version));
    store.setChangelogOpen(true);
  }, [version, store]);

  const writeUi = useCallback(() => {
    const uiState = uiStateOf(boards.snapshot(), state.lastSeenVersion);
    const text = uiStateText(uiState);
    return port.meta.writeUiState(text);
  }, [boards, state.lastSeenVersion, port]);
  const persistUi = useUiStateWriter(writeUi);

  // 更新安装前的准备依赖（#164）：任务队列用 runner 的真实份数与提交守护，
  // 保存用画板会话的严格落盘与界面状态写入；准备失败时界面恢复创作，旧版本照常可用。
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
  // 更新的接线（#180）：一份快照、一份动作、一处空闲判定；高级设置、主界面提示条与
  // 空闲自动安装共用它们，所以只有一个轮询、一个排程与一个准备协调器。
  const update = useUpdate(updateDeps);
  // 画板列表与设置读出来没有也交给空闲判定（#180）：启动时快照往往先到，
  // 这时自动安装会把半载入的界面状态写回去。判定只在 core/updateAutoInstall 一处。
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

  const uiSignature = JSON.stringify([sessions.map((s) => s.path), sessions.find((s) => s.key === activeKey)?.path, state.lastSeenVersion]);
  const persistRef = useRef(persistUi);
  persistRef.current = persistUi;
  const ready = state.ready;
  useEffect(() => {
    if (ready) void persistRef.current();
  }, [ready, uiSignature]);

  // 导入与导出是两项能力（#131）：桌面壳能导入、还不能导出。
  const packImportOff = port.features.packImport === false;
  const view = appView({ sessions, activeKey, userRoot, packImportOff });
  // 用量上限提醒（#88）：只提醒，生成照常。
  const usageLimit = useUsageLimit(usageEnabled(state.metadataReady, userRoot));
  const usageNotice = usageNoticeOf(usageLimit.notice, state.usageDismissed);
  if (state.fatal) return <div className="fatal">启动失败：{state.fatal}</div>;

  const updateNotice = updateNoticeOf(ready, versionOrEmpty(version), state.lastSeenVersion, shouldShowUpdateNotice);
  /** 页面级模态开着（设置、更新说明、画板列表、运行确认、发送文本、画板包对话框）：粘贴放行给弹窗，不落到背后的画板（#96）。 */
  const modalOpen = modalOpenOf({
    settingsOpen: state.settingsOpen,
    changelogOpen: state.changelogOpen,
    boardListOpen: state.boardListOpen,
    confirmOpen: state.confirm !== null,
    sendTextOpen: state.sendText !== null,
    packDialogOpen: pack.dialog !== null,
    packMenuOpen: state.packMenu !== null,
    feedbackOpen,
  });
  return (

    <>
      <AppShell
        view={view}
        sessions={sessions}
        activeKey={activeKey}
        userRoot={userRoot}
        ready={ready}
        version={versionOrEmpty(version)}
        updateNotice={updateNotice}
        packMenu={state.packMenu}
        boardListOpen={state.boardListOpen}
        manageBoards={state.manageBoards}
        settingsLoaded={settingsEnabled(settings.loaded, userRoot)}
        tableError={state.tableError}
        settingsFileProblem={settings.fileProblem}
        settingsOpen={state.settingsOpen}
        usageNotice={usageNotice}
        updateStatus={updateStatus}
        update={update}
        onDeferUpdate={autoInstall.defer}
        runIndicator={{
          active: runState.active,
          activity: runState.activity,
          titleOf: view.titleOf,
          onJump: (t) => jumpToTask(boards.setActiveKey, store.setFocus, state.focus, t),
          onCancelCopy: (taskId) => runner.cancel({ kind: "copy", taskId }),
          onCancelWaiting: () => runner.cancel({ kind: "waiting" }),
        }}
        canvasProps={{
          board: canvasBoard(view.active, EMPTY_BOARD),
          boardFile: boardFileOf(view.active),
          table,
          userRoot: orEmpty(userRoot),
          apply: onCanvasApply,
          check: onCanvasCheck,
          locked: lockedOf(runState.board(orEmpty(activeKey)).locked),
          onUndo: onCanvasUndo,
          onRedo: onCanvasRedo,
          undoLabel: view.undoLabel,
          redoLabel: view.redoLabel,
          toast,
          discovery: settings.discovery,
          concurrency: settings.settings.concurrency,
          runNodes: runState.board(orEmpty(activeKey)).nodes,
          handled: handledOf(runState.board(orEmpty(activeKey)).handled),
          onRun: onCanvasRun,
          onCancelTask: cancelTask,
          onRegenerate: doRegenerate,
          onViewSendText: onCanvasViewSendText,
          toolbarSlot,
          theme: theme.effective,
          readOnly: view.activeArchived,
          modalOpen,
          focus: focusFor(state.focus, view.active),
        }}
        onActivate={(key) => activateBoard(boards.setActiveKey, () => store.setFocus(null), key)}
        onCloseTab={(key) => void closeOne(key)}
        onRename={(key, title) => void boards.renameBoard(key, title)}
        onCreate={() => void createOne()}
        onOpenList={() => openBoardList(boards.flushAll, store.setBoardListOpen)}
        onExportPack={(key) => void pack.prepareExport(key)}
        onOpenChangelog={openChangelog}
        onCloseUpdateNotice={() => store.setLastSeenVersion(versionOrUndefined(version))}
        onOpenListItem={(path) => openFromList(openPath, toast, path)}
        onCloseBoardList={() => {
          closeBoardList(store.setBoardListOpen, store.setManageBoards);
          usageLimit.refresh();
        }}
        onDeleteBoard={deleteBoardAt}
        onArchiveBoard={archiveBoardAtPath}
        onUnarchiveBoard={boards.unarchiveBoard}
        onCopyBoard={boards.copyAsNewBoard}
        onExportBoard={(path) => void exportBoardAt(path).catch((e) => toast(errorText(e)))}
        onTogglePackMenu={(at) => store.setPackMenu(togglePackMenu(state.packMenu, at))}
        onPackMenuPick={(action) => packMenuPick(action, view.active, () => void pack.importPack(), (k) => void pack.prepareExport(k))}
        onPackMenuClose={() => store.setPackMenu(null)}
        onDismissTableError={() => store.setTableError(null)}
        onOpenSettings={() => store.setSettingsOpen(true)}
        onManageBoards={() => openManageBoards(boards.flushAll, store.setManageBoards, store.setBoardListOpen)}
        onDismissUsage={() => store.setUsageDismissed(usageNotice?.level ?? null)}
        onUnarchive={() => void archivedAction(view.archived, boards.unarchiveBoard, toast)}
        onCopyArchived={() => void archivedAction(view.archived, boards.copyAsNewBoard, toast)}
        onDismissBoardNotice={() => dismissBoardNotice(view.active, boards.dismissNotice)}
        onReload={(key) => void boards.reload(key)}
        onRetrySave={(key) => void boards.retrySave(key)}
        onExportFailure={(key) => void pack.prepareExport(key)}
        onCloseMissing={(key) => void discardMissingBoard(key)}
        onImportPack={() => void pack.importPack()}
        importDisabled={view.importDisabled}
        onOpenFeedback={() => setFeedbackOpen(true)}
        feedbackAvailable={port.features.feedback}
        theme={theme}
        onToolbarSlot={setToolbarSlot}
      />
      <AppOverlays
        settings={settings}
        settingsOpen={state.settingsOpen}
        onSettingsClose={() => store.setSettingsOpen(false)}
        changelogOpen={state.changelogOpen}
        version={versionOrEmpty(version)}
        onChangelogClose={() => store.setChangelogOpen(false)}
        // 构建标识来自唯一产品版本源（mygo.config.ts → Shell.Info.Version / build-info.json 的 version）；
        // 不再传空字符串，否则预览永远显示「未知」。源码运行退回 dev 也是真实构建身份。
        build={versionOrEmpty(version)}
        feedbackOpen={feedbackOpen}
        onFeedbackClose={() => setFeedbackOpen(false)}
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
      />
    </>

  );
}
