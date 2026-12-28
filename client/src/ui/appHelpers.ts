import type { Board } from "../core/board";
import type { SizeTier } from "../core/boardSize";
import { effectiveTable, type CapabilityTable } from "../core/capabilities";
import { errorText } from "../core/errors";
import { normalizeFavoriteModels, toggleFavoriteModel } from "../core/modelFavorites";
import { regenerateDispatch, runDispatch, type ConfirmItem } from "../core/submission";
import { parseUiState, serializeUiState, type UiState } from "../core/uiState";
import { MISSING_BOARD_RECOVERY_TEXT } from "./boardText";

export interface StartupReads { capabilityOverride(): Promise<string | null>; uiState(): Promise<string | null> }
export interface StartupResult { table: CapabilityTable; tableError: string | null; ui: UiState; uiReadFailed: boolean }
export interface RestoreResult { opened: string[]; notices: string[]; activate: string | null }
export interface SessionSnapshot { sessions: { key: string; path: string }[]; activeKey: string | null }

export async function readStartup(reads: StartupReads): Promise<StartupResult> {
  let tableError: string | null = null;
  const override = await reads.capabilityOverride().catch((e) => { tableError = `读取自定义模型配置失败：${e}`; return null; });
  const effective = effectiveTable(override);
  let uiReadFailed = false;
  const raw = await reads.uiState().catch(() => { uiReadFailed = true; return null; });
  return { table: effective.table, tableError: tableError ?? effective.error, ui: parseUiState(raw), uiReadFailed };
}

export function restorePlan(ui: UiState, opened: readonly string[], failed: readonly string[] = []): RestoreResult {
  const notices: string[] = [];
  const open = ui.open_boards.filter((p) => {
    if (opened.includes(p)) return true;
    if (!failed.includes(p)) notices.push(`找不到画板文件：${p}`);
    return false;
  });
  const activate = ui.active_board && open.includes(ui.active_board) ? ui.active_board : (open[0] ?? null);
  return { opened: open, notices, activate };
}

export const shouldRecordVersion = (version: string | undefined, lastSeenVersion: string | undefined, uiReadFailed: boolean): boolean =>
  !!version && lastSeenVersion === undefined && !uiReadFailed;

export function stopTasksText(count: number, resumable = 0): string {
  const videoCount = Math.min(count, Math.max(0, resumable));
  if (videoCount === 0) {
    return `还有 ${count} 个任务在排队或执行。关闭后不会在后台继续；已在执行的只停止本地等待，网关侧计算可能仍在继续。`;
  }
  const other = count - videoCount;
  if (other === 0) {
    return `还有 ${videoCount} 个视频任务正在运行。关闭画板不会取消这些任务，重开画板时会自动续查。`;
  }
  return `还有 ${other} 个任务在排队或执行（关闭后不会继续），以及 ${videoCount} 个正在运行的视频任务（重开画板时会自动续查）。`;
}
export const discardMissingText = `画板文件已不存在，关闭后本页内容将丢失。${MISSING_BOARD_RECOVERY_TEXT}。`;
export const boardMissingText = "画板不存在，可能已在别处改名或删除；请刷新列表";
export const boardRenamedText = "画板不存在，可能已在别处改名；请刷新列表";
export const errorMessage = (e: unknown) => errorText(e);

export function uiStateOf(
  snapshot: SessionSnapshot,
  lastSeenVersion: string | undefined,
  favoriteModels: readonly string[] = [],
  extra?: UiState["extra"],
): UiState {
  const active = snapshot.sessions.find((s) => s.key === snapshot.activeKey);
  const state: UiState = { open_boards: snapshot.sessions.map((s) => s.path), active_board: active?.path ?? null };
  if (lastSeenVersion !== undefined) state.last_seen_version = lastSeenVersion;
  const favorites = normalizeFavoriteModels(favoriteModels);
  if (favorites.length > 0) state.favorite_models = favorites;
  if (extra && Object.keys(extra).length > 0) state.extra = { ...extra };
  return state;
}
export const uiStateText = (state: UiState) => serializeUiState(state);

/** 启动读取失败后的修复：以磁盘偏好为底，重放用户显式切换过的收藏，保留未知字段。 */
export function applyFavoriteTogglesToUi(disk: UiState, toggles: readonly string[]): UiState {
  let favorites = normalizeFavoriteModels(disk.favorite_models);
  for (const id of toggles) favorites = toggleFavoriteModel(favorites, id);
  const next: UiState = { ...disk };
  if (favorites.length > 0) next.favorite_models = favorites;
  else delete next.favorite_models;
  return next;
}

/** 写回本机界面偏好；启动读取失败时内存里是回退值，绝不拿它覆盖磁盘上的收藏与未知字段。 */
export function persistUiState(
  write: (text: string) => Promise<void>,
  snapshot: SessionSnapshot,
  lastSeenVersion: string | undefined,
  favoriteModels: readonly string[],
  extra: UiState["extra"],
  uiReadFailed: boolean,
): Promise<void> {
  if (uiReadFailed) return Promise.resolve();
  return write(uiStateText(uiStateOf(snapshot, lastSeenVersion, favoriteModels, extra)));
}
export const usageNoticeVisible = (level: SizeTier | null, dismissed: SizeTier | null): boolean =>
  !!level && !(dismissed === "alert" || dismissed === level);

export const modalOpenOf = (s: {
  settingsOpen: boolean; changelogOpen: boolean; boardListOpen: boolean; confirmOpen: boolean;
  sendTextOpen: boolean; packDialogOpen: boolean; packMenuOpen?: boolean; tabMenuOpen?: boolean; feedbackOpen?: boolean;
}): boolean =>
  Boolean(s.settingsOpen || s.changelogOpen || s.boardListOpen || s.confirmOpen || s.sendTextOpen || s.packDialogOpen || s.packMenuOpen || s.tabMenuOpen || s.feedbackOpen);

export const packExportDisabled = (active: { status: string } | undefined): string | null =>
  !active ? "没有打开的画板" : active.status === "ok" ? null : "画板无法打开，不能导出";

export function saveFailureNotice(s: { saveError: string; missing: boolean; conflicted: boolean }): { note: string; actions: ("reload" | "retry" | "export" | "close")[] } {
  if (s.missing) return { note: "", actions: ["retry", "export", "close"] };
  if (s.conflicted) return { note: "（改动保留在本页，不会自动合并）", actions: ["reload", "export"] };
  return { note: "（之后每次修改都会重试）", actions: ["retry", "export"] };
}

export type RunDecision =
  | { kind: "toast"; message: string }
  | { kind: "needKey" }
  | { kind: "submit"; taskId: string }
  | { kind: "confirm"; items: ConfirmItem[]; scope: "selection" | "board" };

export function decideRun(items: ConfirmItem[], selectedCount: number, hasApiKey: boolean): RunDecision {
  const d = runDispatch(items);
  if (d.kind === "toast") return { kind: "toast", message: d.message };
  if (!hasApiKey) return { kind: "needKey" };
  if (d.kind === "submit") return { kind: "submit", taskId: d.taskId };
  return { kind: "confirm", items, scope: selectedCount ? "selection" : "board" };
}

export type RegenerateDecision = { kind: "confirm"; text: string; copies: number } | { kind: "regenerate"; copies: number };

export function decideRegenerate(board: Board, table: CapabilityTable, taskNodeId: string, concurrency: number, fromTaskId?: string): RegenerateDecision {
  if (fromTaskId !== undefined) return { kind: "regenerate", copies: 1 };
  const d = regenerateDispatch(board, table, taskNodeId, concurrency);
  if (d.kind === "confirm") {
    return { kind: "confirm", text: `将生成 ${d.copies} 份，模型 ${d.modelName}。${d.note ? `\n${d.note}。` : ""}`, copies: d.copies };
  }
  return { kind: "regenerate", copies: d.copies };
}

export const NEED_KEY_TEXT = "请先在高级设置中填写 API 密钥";
export const copyTextDone = "已复制发送文本";
export const copyTextFailed = (reason: string) => `复制失败：${reason}`;
