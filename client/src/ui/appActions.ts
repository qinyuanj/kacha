import type { Board } from "../core/board";
import type { RegenerateRequest, RunTarget } from "../core/runner";
import { buildConfirmItems, collectRunFacts, copiesByNode, runScope, type ConfirmItem } from "../core/submission";
import { copyTextDone, copyTextFailed, decideRegenerate, decideRun, NEED_KEY_TEXT } from "./appHelpers";
import { boardMissingText, discardMissingText, stopTasksText, errorMessage } from "./appHelpers";

export interface ConfirmContext {
  table: Parameters<typeof buildConfirmItems>[1];
  discovery: Parameters<typeof buildConfirmItems>[3]["discovery"];
  /** 多来源状态：确认框与节点用同一份按来源判断的事实。 */
  sources?: Parameters<typeof buildConfirmItems>[3]["sources"];
  concurrency: number;
  probe: Parameters<typeof collectRunFacts>[0];
}

export async function confirmItemsOf(ctx: ConfirmContext, board: Board, ids: string[], userRoot: string): Promise<ConfirmItem[]> {
  const { missingNodes, alphaByNode } = await collectRunFacts(ctx.probe, board, ids, userRoot);
  return buildConfirmItems(board, ctx.table, ids, { discovery: ctx.discovery, concurrency: ctx.concurrency, missingNodes, alphaByNode, ...(ctx.sources ? { sources: ctx.sources } : {}) });
}

export interface RunDeps {
  activeKey: string | null;
  userRoot: string | null;
  hasApiKey: boolean;
  board: Board | null;
  locked: ReadonlySet<string>;
  selectedIds: string[];
  ctx: ConfirmContext;
  startRun(boardKey: string, board: Board, taskIds: string[]): void;
  toast(message: string): void;
  openSettings(): void;
  confirm(boardKey: string, board: Board, items: ConfirmItem[], scope: "selection" | "board"): void;
}

export async function openRunConfirm(deps: RunDeps): Promise<string | null> {
  if (!deps.activeKey || !deps.userRoot) return null;
  const board = deps.board;
  if (!board) return null;
  const items = await confirmItemsOf(deps.ctx, board, runScope(board, deps.ctx.table, deps.selectedIds, deps.locked), deps.userRoot);
  return applyRunDecision(deps, board, decideRun(items, deps.selectedIds.length, deps.hasApiKey));
}

export function applyRunDecision(deps: RunDeps, board: Board, decision: ReturnType<typeof decideRun>): string | null {
  if (decision.kind === "toast") {
    deps.toast(decision.message);
    return null;
  }
  if (decision.kind === "needKey") {
    deps.toast(NEED_KEY_TEXT);
    deps.openSettings();
    return null;
  }
  if (decision.kind === "submit") {
    deps.startRun(deps.activeKey!, board, [decision.taskId]);
    return null;
  }
  deps.confirm(deps.activeKey!, board, decision.items, decision.scope);
  return null;
}

export interface RegenerateDeps {
  activeKey: string | null;
  userRoot: string | null;
  hasApiKey: boolean;
  board: Board | null;
  ctx: ConfirmContext;
  ask(text: string, options: { title: string; okLabel: string; cancelLabel: string }): Promise<boolean>;
  regenerate(target: RunTarget, board: Board, taskNodeId: string, request: RegenerateRequest): Promise<string | null>;
  targetOf(boardKey: string): RunTarget;
  toast(message: string): void;
  openSettings(): void;
}

export async function regenerate(deps: RegenerateDeps, taskNodeId: string, fromTaskId?: string): Promise<string | null> {
  if (!deps.activeKey || !deps.userRoot) return null;
  if (!deps.hasApiKey) {
    deps.toast(NEED_KEY_TEXT);
    deps.openSettings();
    return null;
  }
  const board = deps.board;
  if (!board) return null;
  const decision = decideRegenerate(board, deps.ctx.table, taskNodeId, deps.ctx.concurrency, fromTaskId);
  if (decision.kind === "confirm") {
    const ok = await deps.ask(decision.text, { title: "确认重新生成", okLabel: `重新生成 ${decision.copies} 份`, cancelLabel: "取消" });
    if (!ok) return null;
  }
  return submitRegenerate(deps, board, taskNodeId, fromTaskId, decision.copies);
}

export async function submitRegenerate(
  deps: RegenerateDeps,
  board: Board,
  taskNodeId: string,
  fromTaskId: string | undefined,
  copies: number,
): Promise<string | null> {
  const request: RegenerateRequest = fromTaskId === undefined ? { kind: "regenerate", copies } : { kind: "variant", fromTaskId };
  const problem = await deps.regenerate(deps.targetOf(deps.activeKey!), board, taskNodeId, request);
  if (problem) deps.toast(`${fromTaskId ? "生成变体" : "重新生成"}失败：${problem}`);
  return null;
}

export interface SubmitDeps {
  userRoot: string | null;
  target: RunTarget;
  concurrency: number;
  submit(target: RunTarget, board: Board, taskIds: string[], copies: ReturnType<typeof copiesByNode>): Promise<string[]>;
  toast(message: string): void;
}

export async function startRun(deps: SubmitDeps, board: Board, taskIds: string[]): Promise<void> {
  if (!deps.userRoot) return;
  const problems = await deps.submit(deps.target, board, taskIds, copiesByNode(board, taskIds, deps.concurrency));
  if (problems.length) deps.toast(`${problems.length} 个任务提交失败：${problems[0]}`);
}

export async function confirmStopTasks(
  ask: (text: string, options: Record<string, unknown>) => Promise<boolean>,
  count: number,
  resumable = 0,
): Promise<boolean> {
  const videoCount = Math.min(count, Math.max(0, resumable));
  const okLabel = videoCount === 0 ? "取消全部并关闭" : videoCount === count ? "关闭画板" : "确认关闭";
  return ask(stopTasksText(count, videoCount), {
    title: "任务未完成",
    kind: "warning",
    okLabel,
    cancelLabel: "留在画板",
  });
}

export async function closeBoard(
  deps: {
    pending(key: string): number;
    resumablePending?(key: string): number;
    ask(text: string, options: Record<string, unknown>): Promise<boolean>;
    closeRunner(key: string): void;
    closeSessions(key: string): Promise<void>;
  },
  key: string,
): Promise<void> {
  if (!(await mayStopTasks(deps.pending(key), deps.ask, deps.resumablePending?.(key) ?? 0))) return;
  deps.closeRunner(key);
  await deps.closeSessions(key);
}

export async function mayStopTasks(
  count: number,
  ask: (text: string, options: Record<string, unknown>) => Promise<boolean>,
  resumable = 0,
): Promise<boolean> {
  if (count === 0) return true;
  return confirmStopTasks(ask, count, resumable);
}

export async function deleteBoardAt(
  deps: {
    keyOf(path: string): string | null;
    pending(key: string): number;
    ask(text: string, options: Record<string, unknown>): Promise<boolean>;
    closeRunner(key: string): void;
    deleteSessions(key: string): Promise<void>;
    removeDirect(path: string): Promise<void>;
  },
  path: string,
): Promise<void> {
  const key = deps.keyOf(path);
  if (!key) return deps.removeDirect(path);
  if (!(await mayStopTasks(deps.pending(key), deps.ask))) return;
  deps.closeRunner(key);
  await deps.deleteSessions(key);
}

export async function archiveBoardAt(
  deps: {
    keyOf(path: string): string | null;
    pending(key: string): number;
    ask(text: string, options: Record<string, unknown>): Promise<boolean>;
    closeRunner(key: string): void;
    archiveSessions(path: string): Promise<void>;
  },
  path: string,
): Promise<void> {
  const key = deps.keyOf(path);
  if (key) {
    if (!(await mayStopTasks(deps.pending(key), deps.ask))) return;
    deps.closeRunner(key);
  }
  await deps.archiveSessions(path);
}

export async function exportBoardAt(
  deps: {
    keyOf(path: string): string | null;
    open(path: string, activate: boolean): Promise<boolean>;
    prepareExport(key: string): Promise<void>;
    toast(message: string): void;
  },
  path: string,
): Promise<void> {
  const key = await exportableKey(deps, path);
  if (!key) return;
  await deps.prepareExport(key);
}

export async function exportableKey(
  deps: {
    keyOf(path: string): string | null;
    open(path: string, activate: boolean): Promise<boolean>;
    toast(message: string): void;
  },
  path: string,
): Promise<string | null> {
  const key = deps.keyOf(path);
  if (key) return key;
  if (!(await deps.open(path, true))) {
    deps.toast(boardMissingText);
    return null;
  }
  return deps.keyOf(path);
}

export async function discardMissing(
  deps: {
    ask(text: string, options: Record<string, unknown>): Promise<boolean>;
    closeRunner(key: string): void;
    dropSession(key: string): void;
  },
  key: string,
): Promise<void> {
  const ok = await deps.ask(discardMissingText, {
    title: "关闭画板",
    kind: "warning",
    okLabel: "关闭",
    cancelLabel: "返回",
  });
  if (!ok) return;
  deps.closeRunner(key);
  deps.dropSession(key);
}

export async function copySendText(deps: { copyText(text: string): Promise<void>; toast(message: string): void }, text: string): Promise<void> {
  try {
    await deps.copyText(text);
    deps.toast(copyTextDone);
  } catch (e) {
    deps.toast(copyTextFailed(errorMessage(e)));
  }
}

export { applyWithFlush as applyGuarded } from "./appCallbacks";
