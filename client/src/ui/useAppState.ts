import { useEffect, useRef, useState, type SetStateAction } from "react";
import { newBoard } from "../core/board";
import type { SizeTier } from "../core/boardSize";
import type { UiState } from "../core/uiState";
import type { ConfirmItem } from "../core/submission";
import { readStartup, restorePlan, shouldRecordVersion, type StartupReads } from "./appHelpers";
import type { Session } from "./useBoardSessions";

export interface AppState {
  settingsOpen: boolean;
  changelogOpen: boolean;
  lastSeenVersion: string | undefined;
  boardListOpen: boolean;
  manageBoards: boolean;
  usageDismissed: SizeTier | null;
  packMenu: { x: number; y: number } | null;
  confirm: { boardKey: string; board: import("../core/board").Board; items: ConfirmItem[]; scope: "selection" | "board" } | null;
  sendText: ConfirmItem | null;
  tableError: string | null;
  fatal: string | null;
  ready: boolean;
  metadataReady: boolean;
  toastText: string | null;
  focus: { boardKey: string; nodeId: string; nonce: number } | null;
}

export interface AppStore {
  state: AppState;
  setSettingsOpen(open: boolean): void;
  setChangelogOpen(open: boolean): void;
  setLastSeenVersion(version: SetStateAction<string | undefined>): void;
  setBoardListOpen(open: boolean): void;
  setManageBoards(manage: boolean): void;
  setUsageDismissed(level: SetStateAction<SizeTier | null>): void;
  setPackMenu(menu: { x: number; y: number } | null): void;
  setConfirm(confirm: AppState["confirm"]): void;
  setSendText(item: ConfirmItem | null): void;
  setTableError(error: string | null): void;
  setFatal(error: string | null): void;
  setReady(ready: boolean): void;
  setMetadataReady(ready: boolean): void;
  setToastText(text: string | null): void;
  setFocus(focus: SetStateAction<AppState["focus"]>): void;
  initialUi: { current: UiState | null };
  uiReadFailedRef: { current: boolean };
}

export function useAppState(): AppStore {
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [changelogOpen, setChangelogOpen] = useState(false);
  const [lastSeenVersion, setLastSeenVersion] = useState<string | undefined>();
  const [boardListOpen, setBoardListOpen] = useState(false);
  const [manageBoards, setManageBoards] = useState(false);
  const [usageDismissed, setUsageDismissed] = useState<SizeTier | null>(null);
  const [packMenu, setPackMenu] = useState<{ x: number; y: number } | null>(null);
  const [confirm, setConfirm] = useState<AppState["confirm"]>(null);
  const [sendText, setSendText] = useState<ConfirmItem | null>(null);
  const [tableError, setTableError] = useState<string | null>(null);
  const [fatal, setFatal] = useState<string | null>(null);
  const [ready, setReady] = useState(false);
  const [metadataReady, setMetadataReady] = useState(false);
  const [toastText, setToastText] = useState<string | null>(null);
  const [focus, setFocus] = useState<AppState["focus"]>(null);
  const initialUi = useRef<UiState | null>(null);
  const uiReadFailedRef = useRef(false);
  return {
    state: {
      settingsOpen,
      changelogOpen,
      lastSeenVersion,
      boardListOpen,
      manageBoards,
      usageDismissed,
      packMenu,
      confirm,
      sendText,
      tableError,
      fatal,
      ready,
      metadataReady,
      toastText,
      focus,
    },
    setSettingsOpen,
    setChangelogOpen,
    setLastSeenVersion,
    setBoardListOpen,
    setManageBoards,
    setUsageDismissed,
    setPackMenu,
    setConfirm,
    setSendText,
    setTableError,
    setFatal,
    setReady,
    setMetadataReady,
    setToastText,
    setFocus,
    initialUi,
    uiReadFailedRef,
  };
}

export function useStartupReads(
  reads: StartupReads,
  store: Pick<AppStore, "setTableError" | "setLastSeenVersion" | "setMetadataReady" | "setFatal" | "initialUi" | "uiReadFailedRef">,
  setTable: (table: import("../core/capabilities").CapabilityTable) => void,
): void {
  useEffect(() => {
    void (async () => {
      try {
        const startup = await readStartup(reads);
        setTable(startup.table);
        if (startup.tableError) store.setTableError(startup.tableError);
        store.initialUi.current = startup.ui;
        store.uiReadFailedRef.current = startup.uiReadFailed;
        store.setLastSeenVersion(startup.ui.last_seen_version);
        if (!startup.uiReadFailed) {
          try {
            await reads.syncFavorites?.();
          } catch {
            // 校准失败不阻断启动；保留失败标记，由工作台恢复路径继续重试。
          }
        }
        store.setMetadataReady(true);
      } catch (e) {
        store.setFatal(String(e));
      }
    })();
  }, []);
}

async function finishRestore(
  activate: string | null,
  deps: {
    openPath(path: string, activate: boolean): Promise<boolean>;
    createBoardOrExplain(onCreated?: (key: string) => void): Promise<void>;
    toast(message: string): void;
  },
  onCreated?: (key: string) => void,
): Promise<void> {
  try {
    if (activate) await deps.openPath(activate, true);
    else await deps.createBoardOrExplain(onCreated);
  } catch (e) {
    deps.toast(errorMessage(e));
  }
}

/** 启动回退或补建的空画板：未改动、未保存冲突的新画板才允许在恢复后丢弃。 */
export function isPristineNewBoard(session: Session): boolean {
  return session.status === "ok" && JSON.stringify(session.board) === JSON.stringify(newBoard());
}

interface RestoreTabsDeps {
  metadataReady: boolean;
  settingsLoaded: boolean;
  openPath(path: string, activate: boolean): Promise<boolean>;
  createBoardOrExplain(onCreated?: (key: string) => void): Promise<void>;
  toast(message: string): void;
  snapshot(): { sessions: Session[] };
  dropSession(key: string): void;
  keyOf(path: string): string | null;
  setActiveKey(key: string | null): void;
}

type RestoreTabsStore = Pick<AppStore, "initialUi" | "setReady" | "uiReadFailedRef">;

async function openRestoreBoards(
  deps: Pick<RestoreTabsDeps, "openPath" | "toast">,
  paths: readonly string[],
): Promise<{ opened: string[]; failed: string[] }> {
  const opened: string[] = [];
  const failed: string[] = [];
  for (const p of paths) {
    try {
      if (await deps.openPath(p, false)) opened.push(p);
    } catch (e) {
      failed.push(p);
      deps.toast(errorMessage(e));
    }
  }
  return { opened, failed };
}

function applyRecoveredFallback(deps: RestoreTabsDeps, store: RestoreTabsStore, createdKey: string): void {
  // 恢复已先完成：回退画板不得抢占恢复出的旧标签与原活动画板，丢弃本次实际创建的空画板。
  const fallback = deps.snapshot().sessions.find((s) => s.key === createdKey);
  if (fallback && isPristineNewBoard(fallback)) deps.dropSession(createdKey);
  const recoveredActive = store.initialUi.current?.active_board ?? null;
  const activeKey = recoveredActive ? deps.keyOf(recoveredActive) : null;
  if (activeKey) deps.setActiveKey(activeKey);
}

function reconcileFallback(
  deps: RestoreTabsDeps,
  store: RestoreTabsStore,
  readFailed: boolean,
  fallbackKeyRef: { current: string | null } | undefined,
  createdKey: string | null,
): void {
  if (!readFailed || !fallbackKeyRef || !createdKey) return;
  if (store.uiReadFailedRef.current) {
    // 只记录本次调用实际创建的会话 key，恢复同时打开旧标签时不会误认原有空画板。
    fallbackKeyRef.current = createdKey;
    return;
  }
  applyRecoveredFallback(deps, store, createdKey);
}

async function runRestoreTabs(
  deps: RestoreTabsDeps,
  store: RestoreTabsStore,
  fallbackKeyRef?: { current: string | null },
): Promise<void> {
  const ui = store.initialUi.current!;
  const readFailed = store.uiReadFailedRef.current;
  const { opened, failed } = await openRestoreBoards(deps, ui.open_boards);
  const plan = restorePlan(ui, opened, failed);
  for (const notice of plan.notices) deps.toast(notice);
  let createdKey: string | null = null;
  await finishRestore(plan.activate, deps, (key) => { createdKey = key; });
  reconcileFallback(deps, store, readFailed, fallbackKeyRef, createdKey);
  store.setReady(true);
}

export function useRestoreTabs(
  deps: RestoreTabsDeps,
  store: RestoreTabsStore,
  fallbackKeyRef?: { current: string | null },
): void {
  const started = useRef(false);
  useEffect(() => {
    if (!deps.metadataReady || !deps.settingsLoaded || started.current) return;
    started.current = true;
    void runRestoreTabs(deps, store, fallbackKeyRef);
  }, [deps.metadataReady, deps.settingsLoaded, deps.openPath, deps.createBoardOrExplain, deps.toast, deps.snapshot, deps.dropSession, deps.keyOf, deps.setActiveKey]);
}

export function useVersionNotice(
  metadataReady: boolean,
  version: string | null | undefined,
  lastSeenVersion: string | undefined,
  uiReadFailed: boolean,
  setLastSeenVersion: (version: string | undefined) => void,
): void {
  useEffect(() => {
    if (metadataReady && shouldRecordVersion(version ?? undefined, lastSeenVersion, uiReadFailed)) setLastSeenVersion(version ?? undefined);
  }, [metadataReady, version, lastSeenVersion, uiReadFailed]);
}

export function useToastTimer(toastText: string | null, setToastText: (text: string | null) => void): void {
  useEffect(() => {
    if (!toastText) return;
    const timer = setTimeout(() => setToastText(null), 4000);
    return () => clearTimeout(timer);
  }, [toastText]);
}

const UPDATE_NOTICE_AUTO_CLOSE_MS = 8000;

/** 更新后横幅 8 秒自动关闭：回调经 ref 取最新避免重置计时；横幅内有键盘焦点时暂停，离开后重新计时。 */
export function useUpdateNoticeTimer(updateNotice: string | null, onClose: () => void, paused = false): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    if (!updateNotice || paused) return;
    const timer = setTimeout(() => onCloseRef.current(), UPDATE_NOTICE_AUTO_CLOSE_MS);
    return () => clearTimeout(timer);
  }, [updateNotice, paused]);
}

const errorMessage = (e: unknown): string => (e instanceof Error ? e.message : String(e));
