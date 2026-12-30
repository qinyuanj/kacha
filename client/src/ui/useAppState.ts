import { useEffect, useRef, useState, type SetStateAction } from "react";
import type { SizeTier } from "../core/boardSize";
import type { UiState } from "../core/uiState";
import type { ConfirmItem } from "../core/submission";
import { readStartup, restorePlan, shouldRecordVersion, type StartupReads } from "./appHelpers";

export interface AppState {
  settingsOpen: boolean;
  changelogOpen: boolean;
  lastSeenVersion: string | undefined;
  favoriteModels: readonly string[];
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
  setFavoriteModels(favorites: SetStateAction<readonly string[]>): void;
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
  const [favoriteModels, setFavoriteModels] = useState<readonly string[]>([]);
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
      favoriteModels,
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
    setFavoriteModels,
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
  store: Pick<AppStore, "setTableError" | "setLastSeenVersion" | "setFavoriteModels" | "setMetadataReady" | "setFatal" | "initialUi" | "uiReadFailedRef">,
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
        store.setFavoriteModels(startup.ui.favorite_models ?? []);
        store.setMetadataReady(true);
      } catch (e) {
        store.setFatal(String(e));
      }
    })();
  }, []);
}

async function finishRestore(
  activate: string | null,
  deps: { openPath(path: string, activate: boolean): Promise<boolean>; createBoardOrExplain(): Promise<void>; toast(message: string): void },
  setReady: (ready: boolean) => void,
): Promise<void> {
  try {
    if (activate) await deps.openPath(activate, true);
    else await deps.createBoardOrExplain();
  } catch (e) {
    deps.toast(errorMessage(e));
  } finally {
    setReady(true);
  }
}

interface RestoreTabsDeps {
  metadataReady: boolean;
  settingsLoaded: boolean;
  openPath(path: string, activate: boolean): Promise<boolean>;
  createBoardOrExplain(): Promise<void>;
  toast(message: string): void;
  snapshot(): { sessions: { key: string; path: string }[] };
}

type RestoreTabsStore = Pick<AppStore, "initialUi" | "setReady" | "uiReadFailedRef">;

async function runRestoreTabs(
  deps: RestoreTabsDeps,
  store: RestoreTabsStore,
  fallbackPathRef?: { current: string | null },
): Promise<void> {
  const ui = store.initialUi.current!;
  const readFailed = store.uiReadFailedRef.current;
  const before = new Set(deps.snapshot().sessions.map((s) => s.key));
  const opened: string[] = [];
  const failed: string[] = [];
  for (const p of ui.open_boards) {
    try {
      if (await deps.openPath(p, false)) opened.push(p);
    } catch (e) {
      failed.push(p);
      deps.toast(errorMessage(e));
    }
  }
  const plan = restorePlan(ui, opened, failed);
  for (const notice of plan.notices) deps.toast(notice);
  await finishRestore(plan.activate, deps, store.setReady);
  if (readFailed && fallbackPathRef) {
    const created = deps.snapshot().sessions.find((s) => !before.has(s.key));
    fallbackPathRef.current = created?.path ?? null;
  }
}

export function useRestoreTabs(
  deps: RestoreTabsDeps,
  store: RestoreTabsStore,
  fallbackPathRef?: { current: string | null },
): void {
  const started = useRef(false);
  useEffect(() => {
    if (!deps.metadataReady || !deps.settingsLoaded || started.current) return;
    started.current = true;
    void runRestoreTabs(deps, store, fallbackPathRef);
  }, [deps.metadataReady, deps.settingsLoaded, deps.openPath, deps.createBoardOrExplain, deps.toast, deps.snapshot]);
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
