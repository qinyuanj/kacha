import type { Board } from "../core/board";
import type { SizeTier } from "../core/boardSize";
import { errorText } from "../core/errors";
import type { Session } from "./useBoardSessions";
import { packExportDisabled, usageNoticeVisible } from "./appHelpers";
import { activeSession, archivedPath, boardNoticeText, boardOpenState, boardTitleOf, failingSessions, historyLabels, type FailingSession } from "./appCallbacks";

export interface AppView {
  active: Session | undefined;
  openState: "ok" | "none" | "newer" | "corrupt";
  activeArchived: boolean;
  archived: string | null;
  failures: FailingSession[];
  undoLabel: string | null;
  redoLabel: string | null;
  boardNotice: string | null;
  exportDisabled: string | null;
  titleOf(key: string): string;
}

export function appView(input: {
  sessions: readonly Session[];
  activeKey: string | null;
  userRoot: string | null;
}): AppView {
  const active = activeSession(input.sessions, input.activeKey);
  const labels = historyLabels(active);
  const archived = archivedPath(active, input.userRoot);
  return {
    active,
    openState: boardOpenState(active, input.userRoot),
    activeArchived: archived !== null,
    archived,
    failures: failingSessions(input.sessions),
    undoLabel: labels.undo,
    redoLabel: labels.redo,
    boardNotice: boardNoticeText(active),
    exportDisabled: packExportDisabled(active),
    titleOf: (key: string) => boardTitleOf(input.sessions, key),
  };
}

export function usageNoticeOf(notice: { level: SizeTier; total: number; limit: number } | null, dismissed: SizeTier | null): { level: SizeTier; total: number; limit: number } | null {
  if (!notice) return null;
  return usageNoticeVisible(notice.level, dismissed) ? notice : null;
}

export function updateNoticeOf(ready: boolean, version: string | null | undefined, lastSeenVersion: string | undefined, shouldShow: (version: string, lastSeen: string | undefined) => boolean): string | null {
  if (!ready || !version) return null;
  return shouldShow(version, lastSeenVersion) ? version : null;
}

export function createBoardOrExplain(
  create: (onCreated?: (key: string) => void) => Promise<string | null>,
  toast: (message: string) => void,
  onCreated?: (key: string) => void,
): Promise<void> {
  return create(onCreated).then((refusal) => {
    if (refusal) toast(refusal);
  });
}

export function canvasBoard(session: Session | undefined, empty: Board): Board {
  return session?.status === "ok" ? session.board : empty;
}

export function focusFor(focus: { boardKey: string; nodeId: string; nonce: number } | null, session: Session | undefined): { boardKey: string; nodeId: string; nonce: number } | null {
  return focus && session?.key === focus.boardKey ? focus : null;
}

export const orDefault = <T,>(value: T | null | undefined, fallback: T): T => (value === null || value === undefined ? fallback : value);

export const orEmpty = (value: string | null | undefined): string => orDefault(value, "");

const EMPTY_STRING_SET: ReadonlySet<string> = new Set<string>();

export function lockedOf(locked: ReadonlySet<string> | undefined): ReadonlySet<string> {
  return locked ?? EMPTY_STRING_SET;
}

export function handledOf(handled: ReadonlySet<string> | undefined): ReadonlySet<string> {
  return handled ?? EMPTY_STRING_SET;
}

export const versionOrUndefined = (version: string | null | undefined): string | undefined => orDefault(version, undefined);

export const versionOrEmpty = (version: string | null | undefined): string => orEmpty(version);

export const settingsEnabled = (loaded: boolean, userRoot: string | null): boolean => loaded && !!userRoot;

export const usageEnabled = (metadataReady: boolean, userRoot: string | null): boolean => metadataReady && !!userRoot;

export function dismissBoardNotice(session: Session | undefined, dismiss: (key: string) => void): void {
  if (session?.status !== "ok") return;
  dismiss(session.key);
}

export function archivedAction(
  archived: string | null,
  run: (path: string) => Promise<string | null>,
  toast: (message: string) => void,
): Promise<void> {
  if (!archived) return Promise.resolve();
  return run(archived).then(
    (refusal) => {
      if (refusal) toast(refusal);
    },
    (e) => toast(errorText(e)),
  );
}

export { packMenuPick } from "./appCallbacks";

export { openFromList } from "./appCallbacks";
