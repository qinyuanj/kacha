// 工作台的运行相关接线（#137）：从 src/App.tsx 拆出的 hook，让 App 只留界面。
import { useCallback, useEffect, useRef } from "react";
import { isArchivedPath } from "../core/archive";
import type { Board } from "../core/board";
import type { CapabilityTable } from "../core/capabilities";
import type { ResumeRequest, Runner, RunTarget } from "../core/runner";
import { resumeNeedsCredentialRevision, resumeNeedsSourceKey } from "../core/modelSources";
import { interruptedCandidates, storedStatuses, type ConfirmItem } from "../core/submission";
import type { Discovery } from "../core/settings";
import type { TaskFacts } from "../core/taskView";
import { storedStatusFs } from "./context";
import { useShell } from "./shell";
import type { Session } from "./useBoardSessions";
import { confirmItemsOf, copySendText, openRunConfirm, regenerate as regenerateAction, startRun } from "./appActions";

/** 运行与确认需要的上下文。 */
export interface RunContext {
  table: CapabilityTable;
  discovery: Discovery;
  /** 多来源状态；与画布节点共用 taskView 事实。 */
  sources?: TaskFacts["sources"];
  concurrency: number;
  probe: { inspectImage(absPath: string): Promise<{ has_alpha: boolean }> };
}

/** 运行相关的回调。 */
export interface RunCallbacks {
  /** 运行：单个干净任务直接提交，其余弹二次确认。 */
  openRun(selectedIds: string[]): Promise<void>;
  /** 查看发送文本。 */
  viewSendText(taskNodeId: string): Promise<void>;
  /** 复制发送文本。 */
  copyText(text: string): void;
  /** 重新生成 / 生成变体。 */
  doRegenerate(taskNodeId: string, fromTaskId?: string): Promise<void>;
  /** 提交一次运行（二次确认框点了「运行」之后调它）。 */
  runNow(boardKey: string, board: Board, taskIds: string[]): Promise<void>;
  /** 当前画板是否在运行。 */
  runState: RunSnapshot;
}

/** 运行器的快照形状（避免在这里依赖 useRunner 的内部类型）。 */
export interface RunSnapshot {
  board(key: string): { locked: ReadonlySet<string>; nodes: ReadonlyMap<string, unknown>; handled: ReadonlySet<string> };
}

/** 运行相关的接线。 */
export function useRunCallbacks(options: {
  activeKey: string | null;
  userRoot: string | null;
  /** 旧调用方可传明文占位；生产只传 hasApiKey 布尔，不再把密钥交给界面层。 */
  apiKey?: string;
  hasApiKey?: boolean;
  boards: { getBoard(key: string): Board | null; boardFileName(key: string): string | null };
  runner: Runner;
  runState: RunSnapshot;
  ctx: RunContext;
  targetOf(boardKey: string): RunTarget;
  toast(message: string): void;
  openSettings(): void;
  setConfirm(confirm: { boardKey: string; board: Board; items: ConfirmItem[]; scope: "selection" | "board" } | null): void;
  setSendText(item: ConfirmItem): void;
}): RunCallbacks {
  const { activeKey, userRoot, boards, runner, runState, ctx, targetOf, toast, openSettings, setConfirm, setSendText } = options;
  // 确认框/图片探测可能等待很久；到真正提交时才读取最新设置，避免沿用作废闭包里的启用态和来源快照。
  const targetOfRef = useRef(targetOf);
  targetOfRef.current = targetOf;
  const latestTargetOf = useCallback((boardKey: string) => targetOfRef.current(boardKey), []);
  // 内部下游只判断“是否任一来源已配置”；生产路径没有任何明文密钥可传。
  const apiKey = (options.hasApiKey ?? Boolean(options.apiKey)) ? "configured" : "";
  const run = useRunSubmit({ userRoot, runner, ctx, targetOf: latestTargetOf, toast, setConfirm });
  const actions = useRunActions({ activeKey, userRoot, apiKey, boards, runner, runState, ctx, targetOf: latestTargetOf, toast, openSettings, setConfirm, setSendText, runNow: run.runNow });
  return { ...actions, runState, runNow: run.runNow };
}

/** 提交一次运行的接线。 */
function useRunSubmit(options: {
  userRoot: string | null;
  runner: Runner;
  ctx: RunContext;
  targetOf(boardKey: string): RunTarget;
  toast(message: string): void;
  setConfirm(confirm: { boardKey: string; board: Board; items: ConfirmItem[]; scope: "selection" | "board" } | null): void;
}): { runNow(boardKey: string, board: Board, taskIds: string[]): Promise<void> } {
  const { userRoot, runner, ctx, targetOf, toast, setConfirm } = options;
  const runNow = useCallback(
    async (boardKey: string, board: Board, taskIds: string[]) => {
      setConfirm(null);
      await startRun(
        {
          userRoot,
          target: targetOf(boardKey),
          concurrency: ctx.concurrency,
          submit: (t, b, ids, copies) => runner.submit(t, b, ids, copies),
          toast,
        },
        board,
        taskIds,
      );
    },
    [userRoot, targetOf, ctx.concurrency, runner, toast, setConfirm],
  );
  return { runNow };
}

/** 运行的分派：单个干净任务直接提交，其余弹二次确认。 */
function useOpenRun(options: {
  activeKey: string | null;
  userRoot: string | null;
  apiKey: string;
  boards: { getBoard(key: string): Board | null };
  runner: Runner;
  runState: RunSnapshot;
  ctx: RunContext;
  toast(message: string): void;
  openSettings(): void;
  setConfirm(confirm: { boardKey: string; board: Board; items: ConfirmItem[]; scope: "selection" | "board" } | null): void;
  runNow(boardKey: string, board: Board, taskIds: string[]): Promise<void>;
}): { openRun(selectedIds: string[]): Promise<void> } {
  const { activeKey, userRoot, apiKey, boards, runState, ctx, toast, openSettings, setConfirm, runNow } = options;
  // 单个干净任务直接提交，单个标红 / 没有任务只提示；其余弹二次确认（分派规则见 runDispatch）。
  const openRun = useCallback(
    async (selectedIds: string[]) => {
      await openRunConfirm({
        activeKey,
        userRoot,
        hasApiKey: !!apiKey,
        board: activeKey ? boards.getBoard(activeKey) : null,
        locked: runState.board(activeKey ?? "").locked,
        selectedIds,
        ctx,
        startRun: (k, b, ids) => void runNow(k, b, ids),
        toast,
        openSettings,
        confirm: (boardKey, board, items, scope) => setConfirm({ boardKey, board, items, scope }),
      });
    },
    [activeKey, userRoot, apiKey, boards, runState, ctx, runNow, toast, openSettings, setConfirm],
  );
  return { openRun };
}

/** 读取单个任务节点的发送文本确认项；无画板或无该节点时直接返回。 */
export async function loadSendTextForNode(
  input: {
    activeKey: string | null;
    userRoot: string | null;
    boards: { getBoard(key: string): Board | null };
    ctx: RunContext;
    setSendText(item: ConfirmItem): void;
  },
  taskNodeId: string,
): Promise<void> {
  if (!input.activeKey || !input.userRoot) return;
  const board = input.boards.getBoard(input.activeKey);
  if (!board) return;
  const [item] = await confirmItemsOf(input.ctx, board, [taskNodeId], input.userRoot);
  if (item) input.setSendText(item);
}

/** 查看发送文本与复制。 */
function useTextActions(options: {
  activeKey: string | null;
  userRoot: string | null;
  boards: { getBoard(key: string): Board | null };
  ctx: RunContext;
  toast(message: string): void;
  setSendText(item: ConfirmItem): void;
}): { viewSendText(taskNodeId: string): Promise<void>; copyText(text: string): void } {
  const { activeKey, userRoot, boards, ctx, toast, setSendText } = options;
  const port = useShell();
  const viewSendText = useCallback(
    (taskNodeId: string) => loadSendTextForNode({ activeKey, userRoot, boards, ctx, setSendText }, taskNodeId),
    [activeKey, userRoot, boards, ctx, setSendText],
  );
  const copyText = useCallback(
    // 文本复制经桌面端口交给 Go 原生系统剪贴板。
    (text: string) => void copySendText({ copyText: (t) => port.media.copyText(t), toast }, text),
    [toast],
  );
  return { viewSendText, copyText };
}

/** 重新生成。 */
function useRegenerateActions(options: {
  activeKey: string | null;
  userRoot: string | null;
  apiKey: string;
  boards: { getBoard(key: string): Board | null };
  runner: Runner;
  ctx: RunContext;
  targetOf(boardKey: string): RunTarget;
  toast(message: string): void;
  openSettings(): void;
}): { doRegenerate(taskNodeId: string, fromTaskId?: string): Promise<void> } {
  const { activeKey, userRoot, apiKey, boards, runner, ctx, targetOf, toast, openSettings } = options;
  const port = useShell();
  const doRegenerate = useCallback(
    async (taskNodeId: string, fromTaskId?: string) => {
      await regenerateAction(
        {
          activeKey,
          userRoot,
          hasApiKey: !!apiKey,
          board: activeKey ? boards.getBoard(activeKey) : null,
          ctx,
          ask: (text, o) => port.ui.ask(text, o),
          regenerate: (t, b, id, request) => runner.regenerate(t, b, id, request),
          targetOf,
          toast,
          openSettings,
        },
        taskNodeId,
        fromTaskId,
      );
    },
    [activeKey, userRoot, apiKey, boards, ctx, runner, targetOf, toast, openSettings],
  );
  return { doRegenerate };
}

/** 运行相关的其余接线：确认、查看文本、复制与重新生成。 */
function useRunActions(options: {
  activeKey: string | null;
  userRoot: string | null;
  apiKey: string;
  boards: { getBoard(key: string): Board | null; boardFileName(key: string): string | null };
  runner: Runner;
  runState: RunSnapshot;
  ctx: RunContext;
  targetOf(boardKey: string): RunTarget;
  toast(message: string): void;
  openSettings(): void;
  setConfirm(confirm: { boardKey: string; board: Board; items: ConfirmItem[]; scope: "selection" | "board" } | null): void;
  setSendText(item: ConfirmItem): void;
  runNow(boardKey: string, board: Board, taskIds: string[]): Promise<void>;
}): Omit<RunCallbacks, "runState" | "runNow"> {
  const { activeKey, userRoot, apiKey, boards, runner, runState, ctx, targetOf, toast, openSettings, setConfirm, setSendText, runNow } = options;
  const open = useOpenRun({ activeKey, userRoot, apiKey, boards, runner, runState, ctx, toast, openSettings, setConfirm, runNow });
  const text = useTextActions({ activeKey, userRoot, boards, ctx, toast, setSendText });
  const regen = useRegenerateActions({ activeKey, userRoot, apiKey, boards, runner, ctx, targetOf, toast, openSettings });
  return { openRun: open.openRun, viewSendText: text.viewSendText, copyText: text.copyText, doRegenerate: regen.doRegenerate };
}

type OkSession = Extract<Session, { status: "ok" }>;

function resumableSessions(sessions: readonly Session[], userRoot: string | null): OkSession[] {
  if (!userRoot) return [];
  return sessions.filter((s): s is OkSession => s.status === "ok" && !isArchivedPath(userRoot, s.path));
}

/**
 * 按每条 remote.json 冻结的来源与地址分流续查：来源删除、地址变更、导出脱敏记录都立即交运行器明确失败并落结局；
 * 仍路由到同址来源但缺该来源密钥的记录等待配置（旧单来源无 sources 时沿用全局 hasApiKey 判断）；
 * 已配置但凭据修订尚未取得时暂缓入队，避免冻结请求被拒后写入终局，待修订可用时重新扫描。本地成片始终先恢复。
 */
export function planVideoResume(
  target: RunTarget,
  resumable: readonly ResumeRequest[],
  hasApiKey: boolean,
): { toResume: ResumeRequest[]; waiting: number; deferred: number } {
  const toResume: ResumeRequest[] = [];
  let waiting = 0;
  let deferred = 0;
  for (const request of resumable) {
    if (request.hasLocalVideo) {
      toResume.push(request);
      continue;
    }
    if (resumeNeedsSourceKey(target, request.remote.model, request.remote, hasApiKey)) waiting++;
    else if (resumeNeedsCredentialRevision(target, request.remote.model, request.remote)) deferred++;
    else toResume.push(request);
  }
  return { toResume, waiting, deferred };
}

function scanSessionForResume(input: {
  session: OkSession;
  fs: ReturnType<typeof storedStatusFs>;
  userRoot: string;
  hasApiKey: boolean;
  runner: Runner;
  isAlive(): boolean;
  targetOf(boardKey: string): RunTarget;
  notifiedBoards: Set<string>;
  onNeedsApiKey?: (count: number) => void;
  onCredentialRevisionMissing?: () => void;
}): void {
  const { session, fs, userRoot, hasApiKey, runner, isAlive, targetOf, notifiedBoards, onNeedsApiKey, onCredentialRevisionMissing } = input;
  const handled = runner.getSnapshot().board(session.key).handled;
  if (interruptedCandidates(session.board, handled).length === 0) return;
  const boardFile = session.path.slice(session.path.lastIndexOf("/") + 1);
  void storedStatuses(fs, session.board, handled, userRoot, boardFile, { apiKeyConfigured: hasApiKey }).then(({ resumable }) => {
    if (!isAlive() || resumable.length === 0) return;
    const target = targetOf(session.key);
    const { toResume, waiting, deferred } = planVideoResume(target, resumable, hasApiKey);
    if (toResume.length > 0) void runner.resume(target, session.board, toResume);
    if (deferred > 0) onCredentialRevisionMissing?.();
    if (waiting > 0 && !notifiedBoards.has(session.key)) {
      notifiedBoards.add(session.key);
      onNeedsApiKey?.(waiting);
    }
  }, () => undefined);
}

/** 扫描已打开的非归档画板：发现可续查的视频任务时自动纳入运行器，缺 API 密钥则提示配置后自动续查（#285）。 */
export function useResumeVideoTasks(options: {
  sessions: readonly Session[];
  userRoot: string | null;
  enabled: boolean;
  hasApiKey: boolean;
  runner: Runner;
  targetOf(boardKey: string): RunTarget;
  onNeedsApiKey?: (count: number) => void;
  /** 同址续查因已配置来源缺失凭据修订而暂缓时调用，由控制器重新读取并发布修订，触发下一次重扫。 */
  onCredentialRevisionMissing?: () => void | Promise<void>;
}): void {
  const { sessions, userRoot, enabled, hasApiKey, runner, targetOf, onNeedsApiKey, onCredentialRevisionMissing } = options;
  const port = useShell();
  const open = resumableSessions(sessions, userRoot);
  const openRef = useRef(open);
  openRef.current = open;
  const targetRef = useRef(targetOf);
  targetRef.current = targetOf;
  const notifyRef = useRef(onNeedsApiKey);
  notifyRef.current = onNeedsApiKey;
  const credentialRefreshRef = useRef(onCredentialRevisionMissing);
  credentialRefreshRef.current = onCredentialRevisionMissing;
  const notifiedBoardsRef = useRef(new Set<string>());
  if (hasApiKey && notifiedBoardsRef.current.size > 0) notifiedBoardsRef.current.clear();
  const routing = open.map((s) => {
    const target = targetRef.current(s.key);
    return [
      s.key, s.path, interruptedCandidates(s.board, new Set()), target.baseUrl,
      target.sources ?? null, target.sourceKeys ?? null, target.sourceCredentials ?? null,
      target.sourceStates
        ? Object.entries(target.sourceStates).map(([prefix, state]) => [prefix, state.credentialRevision ?? ""]).sort(([a], [b]) => a.localeCompare(b))
        : null,
    ];
  });
  const signature = enabled
    ? JSON.stringify([userRoot, hasApiKey, routing])
    : "";
  useEffect(() => {
    if (!enabled || !userRoot || !signature) return;
    let alive = true;
    const fs = storedStatusFs(port);
    for (const session of openRef.current) {
      scanSessionForResume({
        session,
        fs,
        userRoot,
        hasApiKey,
        runner,
        isAlive: () => alive,
        targetOf: (k) => targetRef.current(k),
        notifiedBoards: notifiedBoardsRef.current,
        onNeedsApiKey: (n) => notifyRef.current?.(n),
        onCredentialRevisionMissing: () => { void credentialRefreshRef.current?.(); },
      });
    }
    return () => {
      alive = false;
    };
  }, [enabled, hasApiKey, userRoot, signature, runner, port]);
}
