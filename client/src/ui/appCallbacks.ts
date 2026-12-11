import type { Board } from "../core/board";
import type { BoardChange } from "../core/edit";
import type { RunTarget } from "../core/runner";
import type { Session } from "./useBoardSessions";
import { boardRenamedText } from "./appHelpers";
import { errorText } from "../core/errors";
import { isArchivedPath } from "../core/archive";
import { redoLabel, undoLabel } from "../core/history";

export interface AppRunner {
  getSnapshot(): { board(key: string): { locked: ReadonlySet<string>; nodes: ReadonlyMap<string, unknown>; handled: ReadonlySet<string> }; active: readonly { boardKey: string; taskNodeId: string; state: string }[]; pending(key: string): number };
  closeBoard(key: string): void;
  cancel(arg: { kind: "task"; boardKey: string; taskNodeId: string } | { kind: "copy"; taskId: string } | { kind: "waiting" }): void;
  submit(target: RunTarget, board: Board, taskIds: string[], copies: Record<string, number>): Promise<string[]>;
  regenerate(target: RunTarget, board: Board, taskNodeId: string, request: { kind: "regenerate"; copies: number } | { kind: "variant"; fromTaskId: string }): Promise<string | null>;
}

export function activeSession(sessions: readonly Session[], activeKey: string | null): Session | undefined {
  return sessions.find((s) => s.key === activeKey);
}

export interface FailingSession {
  key: string;
  board: Board;
  saveError: string;
  missing: boolean;
  conflicted: boolean;
}

export function failingSessions(sessions: readonly Session[]): FailingSession[] {
  const failing: FailingSession[] = [];
  for (const s of sessions) {
    if (s.status !== "ok" || !s.saveError) continue;
    failing.push({ key: s.key, board: s.board, saveError: s.saveError, missing: s.missing, conflicted: s.conflicted });
  }
  return failing;
}

export type BoardOpenState = "ok" | "none" | "newer" | "corrupt";

export function boardOpenState(session: Session | undefined, userRoot: string | null): BoardOpenState {
  if (!session || !userRoot) return "none";
  if (session.status === "newer") return "newer";
  if (session.status === "corrupt") return "corrupt";
  return "ok";
}

export function archivedPath(session: Session | undefined, userRoot: string | null): string | null {
  if (session?.status !== "ok" || !userRoot) return null;
  return isArchivedPath(userRoot, session.path) ? session.path : null;
}

export function applyWithFlush(apply: (key: string, change: BoardChange) => unknown, flushNow: (key: string) => Promise<void>, key: string, change: BoardChange): unknown {
  const result = apply(key, change);
  if (result && (change.kind === "submitted" || change.kind === "runResult")) void flushNow(key);
  return result;
}

export function applyActive(apply: (key: string, change: BoardChange) => unknown, activeKey: string | null, change: BoardChange): unknown {
  return activeKey ? apply(activeKey, change) : null;
}

export function checkActive(check: (key: string, change: BoardChange) => unknown, activeKey: string | null, change: BoardChange): unknown {
  return activeKey ? check(activeKey, change) : null;
}

export const undoOn = (undoBoard: (key: string) => void, activeKey: string | null) => (activeKey ? undoBoard(activeKey) : undefined);
export const redoOn = (redoBoard: (key: string) => void, activeKey: string | null) => (activeKey ? redoBoard(activeKey) : undefined);

export const cancelTaskOn = (runner: AppRunner, activeKey: string | null, taskNodeId: string) =>
  activeKey ? runner.cancel({ kind: "task", boardKey: activeKey, taskNodeId }) : undefined;

export function activateBoard(setActiveKey: (key: string) => void, clearFocus: () => void, key: string): void {
  clearFocus();
  setActiveKey(key);
}

export function togglePackMenu(current: { x: number; y: number } | null, at: { x: number; y: number }): { x: number; y: number } | null {
  return current ? null : at;
}

export function closeBoardList(setBoardListOpen: (open: boolean) => void, setManageBoards: (manage: boolean) => void): void {
  setBoardListOpen(false);
  setManageBoards(false);
}

export function openBoardList(flushAll: () => Promise<void>, setBoardListOpen: (open: boolean) => void): void {
  void flushAll().then(() => {
    setBoardListOpen(true);
  });
}

export function openManageBoards(flushAll: () => Promise<void>, setManageBoards: (manage: boolean) => void, setBoardListOpen: (open: boolean) => void): void {
  void flushAll().then(() => {
    setManageBoards(true);
    setBoardListOpen(true);
  });
}

export function boardNoticeText(session: Session | undefined): string | null {
  return session?.status === "ok" ? session.notice : null;
}

export function boardFileOf(session: Session | undefined): string {
  return session ? session.path.slice(session.path.lastIndexOf("/") + 1) : "";
}

export function boardTitleOf(sessions: readonly Session[], key: string): string {
  const s = sessions.find((x) => x.key === key);
  return s?.status === "ok" ? s.board.title : "（已关闭的画板）";
}

export function jumpToTask(setActiveKey: (key: string) => void, setFocus: (next: { boardKey: string; nodeId: string; nonce: number }) => void, current: { boardKey: string; nodeId: string; nonce: number } | null, task: { boardKey: string; taskNodeId: string }): void {
  setActiveKey(task.boardKey);
  setFocus({ boardKey: task.boardKey, nodeId: task.taskNodeId, nonce: (current?.nonce ?? 0) + 1 });
}

export function packMenuPick(action: "importPack" | "exportPack", session: Session | undefined, importPack: () => void, prepareExport: (key: string) => void): void {
  if (action === "importPack") return void importPack();
  if (session?.status !== "ok") return;
  void prepareExport(session.key);
}

export function openFromList(open: (path: string, activate: boolean) => Promise<boolean>, toast: (message: string) => void, path: string): void {
  void open(path, true).then((opened) => {
    if (!opened) toast(boardRenamedText);
  }, (e) => toast(errorText(e)));
}

export function historyLabels(session: Session | undefined): { undo: string | null; redo: string | null } {
  if (session?.status !== "ok") return { undo: null, redo: null };
  return { undo: undoLabel(session.history), redo: redoLabel(session.history) };
}
