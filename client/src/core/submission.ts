// 提交前的纯函数：脏判据快照、运行范围、二次确认清单。
import type { OptimizePromptMode, OutputOptions } from "./gateway";
import { defaultOptimizePromptMode, defaultOutputOptions, effectiveOutputOptions, isFlashShape, isGptImageShape, sameOutputOptionsValue, supportedOptimizePromptModes, supportsWatermarkParam } from "./gateway";
import { findTask, copyTaskIds, runCopies, type Board, type Region, type TaskNode, type VideoInputMode, type VideoParams } from "./board";
import { findModel, isVideoModel, type CapabilityTable, type VideoCapability } from "./capabilities";
import { estimateBoardTaskCost, type TaskCostEstimate } from "./cost";
import { defaultVideoParams, videoDurationLabel, videoModeLabel } from "./video";
import { chainedEdit, imageEdges, imageKey, imageSources, isKeyframePort, keyframeEdges, keyframePortLabel, promptText, taskImageEdges, type KeyframePort } from "./graph";
import { isDefaultPromptOptions, resolvePromptOptions, type PromptOptions, type SendPlan } from "./sendPlan";
import { taskParamsSummary } from "./sendSummary";
import type { SizeSpec } from "./size";
import { readRemoteTask } from "./remoteTask";
import { readOutcome, taskFilePath, type TaskFs, type TaskOutcome } from "./taskDir";
import { requestPreviewOf, sendPlanOf, taskView, type RequestPreview, type TaskFacts, type UnrunnableReason } from "./taskView";
import { groupCopies } from "./nodeCopies";
import type { CopiesByNode, NodeRunState, ResumeRequest } from "./runner";
import { VIDEO_RESULT_FILE } from "./videoRun";

export type SnapshotImage =
  | { kind: "reference"; path: string; sha256: string; region: Region | null; port?: KeyframePort }
  | { kind: "result"; task_id: string; file: string; source_layer: number | null; region: Region | null; port?: KeyframePort };

/** 与 last_submitted 比较的字段（画板文件格式第 9.3 节，去掉 task_id）。 */
export interface Snapshot {
  prompt: string;
  negative_prompt: string;
  model: string;
  size_spec: SizeSpec;
  layer_decomposition: boolean;
  transparent_background: boolean;
  output_options?: OutputOptions;
  prompt_options?: PromptOptions;
  optimize_prompt_mode?: OptimizePromptMode;
  layer_size?: import("./gateway").LayerSize;
  video?: VideoParams;
  images: SnapshotImage[];
}

function snapshotOutputOptions(task: TaskNode, model: ReturnType<typeof findModel>): { output_options?: OutputOptions } {
  // Flash 的默认输出也随快照固化（与既有格式一致），但必须取按模型归一后的值：历史 WebP 不能原样带进重跑基线。
  if (isFlashShape(model)) return { output_options: effectiveOutputOptions(model, task.output_options) };
  if (isGptImageShape(model)) {
    if (!task.output_options) return {};
    const effective = effectiveOutputOptions(model, task.output_options);
    return sameOutputOptionsValue(effective, defaultOutputOptions(model)) ? {} : { output_options: effective };
  }
  if (!model || !supportsWatermarkParam(model) || !task.output_options) return {};
  const effective = effectiveOutputOptions(model, task.output_options);
  return sameOutputOptionsValue(effective, defaultOutputOptions(model)) ? {} : { output_options: effective };
}

function snapshotExperimentOptions(task: TaskNode, model: ReturnType<typeof findModel>): Pick<Snapshot, "prompt_options" | "optimize_prompt_mode"> {
  const promptOpts = !isDefaultPromptOptions(task.prompt_options) ? { prompt_options: resolvePromptOptions(task.prompt_options) } : {};
  const supported = supportedOptimizePromptModes(model);
  const optMode =
    supported.length > 1 &&
    task.optimize_prompt_mode !== undefined &&
    supported.includes(task.optimize_prompt_mode) &&
    task.optimize_prompt_mode !== defaultOptimizePromptMode(model)
      ? { optimize_prompt_mode: task.optimize_prompt_mode }
      : {};
  return { ...promptOpts, ...optMode };
}

export function snapshotOf(board: Board, table: CapabilityTable, taskId: string): Snapshot | null {
  const task = findTask(board, taskId);
  if (!task) return null;
  const model = findModel(table, task.model);
  const flash = isFlashShape(model);
  const images = taskImageEdges(board, taskId).flatMap((e): SnapshotImage[] => {
    const src = board.nodes.find((n) => n.id === e.from[0]);
    const port = isKeyframePort(e.to[1]) ? { port: e.to[1] } : {};
    if (src?.type === "reference") return [{ kind: "reference", path: src.path, sha256: src.sha256, region: e.region, ...port }];
    if (src?.type === "result") return [{ kind: "result", task_id: src.task_id, file: src.file, source_layer: e.source_layer, region: e.region, ...port }];
    return [];
  });
  return {
    prompt: promptText(board, taskId, "positive"),
    negative_prompt: promptText(board, taskId, "negative"),
    model: task.model,
    size_spec: { tier: task.size_spec.tier, ratio: task.size_spec.ratio, width: task.size_spec.width, height: task.size_spec.height },
    layer_decomposition: task.layer_decomposition,
    ...(task.layer_decomposition && flash ? { layer_size: task.layer_size ?? "auto" } : {}),
    ...snapshotOutputOptions(task, model),
    ...snapshotExperimentOptions(task, model),
    ...(isVideoModel(model) ? { video: task.video ?? defaultVideoParams(model.video) } : {}),
    transparent_background: task.transparent_background,
    images,
  };
}

/** 键序无关的 JSON，用于快照比较。 */
function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
    return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`).join(",")}}`;
  }
  return JSON.stringify(value) ?? "null";
}

const SNAPSHOT_KEYS: (keyof Snapshot)[] = ["prompt", "negative_prompt", "model", "size_spec", "layer_decomposition", "layer_size", "transparent_background", "output_options", "prompt_options", "optimize_prompt_mode", "video", "images"];

export function isDirty(board: Board, table: CapabilityTable, taskId: string): boolean {
  const task = findTask(board, taskId);
  const current = snapshotOf(board, table, taskId);
  if (!task || !current) return false;
  const last = task.last_submitted;
  if (last === null) return true;
  // size_spec 只比四个已知字段，未来加进来的字段不让旧快照全部变脏。
  const pick = (s: Record<string, unknown>) =>
    SNAPSHOT_KEYS.map((k) => {
      const v = s[k];
      if (k !== "size_spec" || typeof v !== "object" || v === null) return v;
      const spec = v as Record<string, unknown>;
      return { tier: spec.tier, ratio: spec.ratio, width: spec.width, height: spec.height };
    });
  return canonical(pick(current as unknown as Record<string, unknown>)) !== canonical(pick(last));
}

/**
 * 最近一次提交的各份任务编号：last_submitted.task_id 加上同一次提交已派发的各份（copy_task_ids，份数 > 1 时才有）。
 * 不参与脏判据；没有新字段的旧画板只有 task_id。
 */
export function submittedTaskIds(last: TaskNode["last_submitted"]): string[] {
  if (!last) return [];
  return [...new Set([...copyTaskIds(last), last.task_id].filter((id): id is string => typeof id === "string"))];
}

const hasResult = (board: Board, taskId: string) => board.nodes.some((n) => n.type === "result" && n.task_id === taskId);

/** 已执行 = 最近一次提交的任一份产出了画板上的结果节点；全部失败或中断的提交没有结果，仍需运行。 */
function hasExecuted(board: Board, task: TaskNode): boolean {
  return submittedTaskIds(task.last_submitted).some((id) => hasResult(board, id));
}

/** 已中断的候选份：最近一次提交里画板上没有结果、且本次程序运行期间队列没经手过的各份任务编号。 */
function candidateCopies(board: Board, task: TaskNode, handled: ReadonlySet<string>): string[] {
  return submittedTaskIds(task.last_submitted).filter((id) => !handled.has(id) && !hasResult(board, id));
}

/**
 * 画板上已中断的候选份：[任务节点 id, 该份的 task_id]。候选 = 提交过、该份在画板上没有结果，且本次程序运行期间
 * 队列没经手过这一份；storedStatuses 再读任务目录的结局记录：有失败 / 取消记录的按记录，没有才是已中断。不持久化到画板。
 */
export function interruptedCandidates(board: Board, handled: ReadonlySet<string>): [nodeId: string, taskId: string][] {
  return board.nodes.flatMap((n) => (n.type === "task" ? candidateCopies(board, n, handled).map((id) => [n.id, id] as [string, string]) : []));
}

/** 重开后推导出的一份的状态：有结局记录按记录，未配置 API 密钥的续查任务为待续查，没有 = 已中断。 */
export type StoredStatus = TaskOutcome | { kind: "interrupted" } | { kind: "awaiting_resume"; detail: string };
export type AwaitingResumePredicate = (request: ResumeRequest) => boolean;
export interface StoredStatusOptions {
  /** 旧单来源或未提供按来源谓词时的全局密钥布尔值。 */
  apiKeyConfigured?: boolean;
  /** 按 remote.json 的冻结来源/地址判断是否应等待配置密钥；false 表示交给运行器恢复或明确失败。 */
  awaitingResume?: AwaitingResumePredicate;
}

/** 推导出已中断时要记的日志事件（task 类别）；「每个 task_id 只记一次」的去重见 createInterruptedLog。 */
export interface InterruptedEvent {
  task_id: string;
  board_file: string;
  task_node_id: string;
  from_status: "running";
  to_status: "interrupted";
}

type StoredStatusFs = Pick<TaskFs, "readFile"> & {
  /** 检查成片文件是否存在（避免已落盘 result.mp4 的任务被重复续查）。 */
  isFile?(absPath: string): Promise<boolean>;
};

type CandidateResult =
  | { kind: "status"; nodeId: string; taskId: string; status: StoredStatus }
  | { kind: "resumable"; task: ResumeRequest };

async function hasVideoResultFile(fs: StoredStatusFs, userRoot: string, taskId: string): Promise<boolean> {
  if (!fs.isFile) return false;
  const path = taskFilePath(userRoot, taskId, VIDEO_RESULT_FILE);
  return path ? fs.isFile(path).catch(() => false) : false;
}

async function inspectCandidate(
  fs: StoredStatusFs,
  userRoot: string,
  nodeId: string,
  taskId: string,
  total: number,
): Promise<CandidateResult> {
  const outcome = await readOutcome(fs, userRoot, taskId);
  if (outcome) return { kind: "status", nodeId, taskId, status: outcome };
  const remote = await readRemoteTask(fs, userRoot, taskId);
  if (!remote) return { kind: "status", nodeId, taskId, status: { kind: "interrupted" } };
  const hasLocalVideo = await hasVideoResultFile(fs, userRoot, taskId);
  return { kind: "resumable", task: { taskNodeId: nodeId, taskId, remote, total, ...(hasLocalVideo ? { hasLocalVideo: true } : {}) } };
}

/**
 * 已存状态（#128 / #285）：对无结果且本次运行未经手的候选份逐份检查任务目录：
 * - 有结局记录（outcome.json）→ 按失败 / 已取消展示；
 * - 无结局但有 remote.json → 归入 resumable 交运行器自动续查或补全已落盘成片的结果节点（绝不误判已中断）；
 *   若未配置 API 密钥且尚无本地成片，额外给出 awaiting_resume 提示；
 * - 无结局也无 remote.json → 推导为已中断，并产出 running → interrupted 日志事件。
 */
export async function storedStatuses(
  fs: StoredStatusFs,
  board: Board,
  handled: ReadonlySet<string>,
  userRoot: string,
  boardFile: string,
  options?: StoredStatusOptions,
): Promise<{ statuses: Map<string, NodeRunState>; interruptedEvents: InterruptedEvent[]; resumable: ResumeRequest[] }> {
  const interruptedEvents: InterruptedEvent[] = [];
  const resumable: ResumeRequest[] = [];
  const total = (nodeId: string) => submittedTaskIds(findTask(board, nodeId)?.last_submitted ?? null).length;
  const inspected = await Promise.all(
    interruptedCandidates(board, handled).map(([nodeId, taskId]) => inspectCandidate(fs, userRoot, nodeId, taskId, total(nodeId))),
  );
  const statusEntries: { taskNodeId: string; total: number; copy: { taskId: string; status: StoredStatus } }[] = [];
  for (const item of inspected) {
    if (item.kind === "resumable") {
      resumable.push(item.task);
      if (needsKeyBeforeResume(item.task, options)) {
        statusEntries.push({
          taskNodeId: item.task.taskNodeId,
          total: item.task.total ?? total(item.task.taskNodeId),
          copy: { taskId: item.task.taskId, status: { kind: "awaiting_resume", detail: "请配置 API 密钥，配置后将自动续查" } },
        });
      }
      continue;
    }
    statusEntries.push({ taskNodeId: item.nodeId, total: total(item.nodeId), copy: { taskId: item.taskId, status: item.status } });
    if (item.status.kind === "interrupted") {
      interruptedEvents.push({ task_id: item.taskId, board_file: boardFile, task_node_id: item.nodeId, from_status: "running", to_status: "interrupted" });
    }
  }
  return { statuses: groupCopies(statusEntries), interruptedEvents, resumable };
}

function needsKeyBeforeResume(task: ResumeRequest, options?: StoredStatusOptions): boolean {
  if (task.hasLocalVideo) return false;
  return options?.awaitingResume ? options.awaitingResume(task) : options?.apiKeyConfigured === false;
}

/** 已中断日志的去重：本次运行里每个 task_id 只记一次（跨画板共用，一个应用实例一份）。 */
export interface InterruptedLog {
  /** 返回其中本次运行首次出现的 task_id 对应的事件（同一批里重复的只留首次），并记下这些 task_id。 */
  take(events: readonly InterruptedEvent[]): InterruptedEvent[];
}

export function createInterruptedLog(): InterruptedLog {
  const logged = new Set<string>();
  return {
    take: (events) =>
      events.filter((event) => {
        if (logged.has(event.task_id)) return false;
        logged.add(event.task_id);
        return true;
      }),
  };
}

/** 有选中时只跑选中子图（选中的任务 + 选中节点直接下游的任务），否则整个画板；跳过不脏的已执行任务与正在排队 / 执行的。 */
export function runScope(board: Board, table: CapabilityTable, selectedIds: string[], busy: ReadonlySet<string> = new Set()): string[] {
  const selected = new Set(selectedIds);
  const downstream = new Set(board.edges.filter((e) => selected.has(e.from[0])).map((e) => e.to[0]));
  return board.nodes
    .filter((n): n is TaskNode => n.type === "task")
    .filter((n) => selected.size === 0 || selected.has(n.id) || downstream.has(n.id))
    .filter((n) => !busy.has(n.id) && (isDirty(board, table, n.id) || !hasExecuted(board, n)))
    .map((n) => n.id);
}

/** 视频任务二次确认高亮所需的结构化信息：模式、份数（含截断）、单条时长与输入图摘要。 */
export interface VideoConfirmInfo {
  mode: VideoInputMode;
  modeLabel: string;
  durationLabel: string;
  copiesSet: number;
  copiesActual: number;
  inputSummary: string;
}

export interface ConfirmItem {
  taskId: string;
  modelName: string;
  firstLine: string;
  /** 当前会发给模型的内容；模型不在能力表内时为 null（任务本就标红、不可运行）。 */
  send: SendPlan | null;
  /** 白话参数摘要（保存格式、AI 水印、提示词润色、只发原词等）；无摘要时为 null。 */
  paramsSummary?: string | null;
  /** 视频任务高亮展示信息（份数、截断与单条时长）；图片任务为 undefined。 */
  video?: VideoConfirmInfo;
  /** 当前参数与实际执行份数下的运行前成本预估；模型无 pricing 或无法估算时为 null。 */
  cost?: TaskCostEstimate | null;
  /** 与实际发送同源的请求体 JSON 预览（image 为占位说明）。 */
  requestPreview?: RequestPreview | null;
  /** 生成任务视图的不可运行原因（两类都拦）；非空 = 不可勾选。 */
  reasons: UnrunnableReason[];
  /** 生成任务视图的警告：仅提示，不阻断。 */
  warnings: string[];
}

/** 运行前探测参考图的端口（壳层 inspectImage）。 */
export interface ImageProbe {
  inspectImage(absPath: string): Promise<{ has_alpha: boolean }>;
}

/**
 * 运行前事实采集（#128）：逐张探测这些任务的图片输入。探测抛任何错都算缺失（含文件在但不可解码）；
 * 成功则记透明通道。与运行时相同的上下文，供 buildConfirmItems 使用。
 */
export async function collectRunFacts(
  probe: ImageProbe,
  board: Board,
  taskIds: string[],
  userRoot: string,
): Promise<{ missingNodes: Set<string>; alphaByNode: Map<string, boolean> }> {
  const missingNodes = new Set<string>();
  const alphaByNode = new Map<string, boolean>();
  await Promise.all(
    taskIds
      .flatMap((id) => imageSources(board, id, userRoot).map((src) => ({ ...src, key: imageKey(src.nodeId, src.sourceLayer) })))
      .map((src) =>
        // 无效来源图层身份（absPath 为 null）不探测也不算缺图：任务视图给出「来源图层无效」的明确原因。
        src.absPath === null
          ? Promise.resolve()
          : probe.inspectImage(src.absPath).then(
              (info) => void alphaByNode.set(src.key, info.has_alpha),
              () => void missingNodes.add(src.key),
            ),
      ),
  );
  return { missingNodes, alphaByNode };
}

function videoInputSummary(board: Board, taskId: string, mode: VideoInputMode): string {
  if (mode === "keyframe") {
    const labels = keyframeEdges(board, taskId).map((e) => keyframePortLabel(e.to[1] as KeyframePort));
    if (labels.length === 0) return "文生视频";
    return labels.length === 1 ? `仅${labels[0]}` : labels.join(" + ");
  }
  const refs = imageEdges(board, taskId).length;
  return refs === 0 ? "文生视频" : `${refs} 张参考图`;
}

function buildVideoConfirmInfo(board: Board, task: TaskNode, video: VideoCapability, concurrency: number): VideoConfirmInfo {
  const params = task.video ?? defaultVideoParams(video);
  const copies = runCopies(task, concurrency);
  return {
    mode: params.mode,
    modeLabel: videoModeLabel(params.mode),
    durationLabel: videoDurationLabel(params.duration),
    copiesSet: copies.set,
    copiesActual: copies.actual,
    inputSummary: videoInputSummary(board, task.id, params.mode),
  };
}

/** 任务视图 + 发送计划 → 二次确认项；原因与警告原样取自任务视图，节点上显示的与这里拦下的是同一份。 */
export function buildConfirmItems(board: Board, table: CapabilityTable, taskIds: string[], facts: TaskFacts): ConfirmItem[] {
  return taskIds.flatMap((taskId) => {
    const task = findTask(board, taskId);
    const view = taskView(board, table, taskId, facts);
    if (!task || !view) return [];
    const prompt = promptText(board, taskId, "positive");
    const model = findModel(table, task.model);
    const allImages = taskImageEdges(board, taskId);
    const paramsSummary = taskParamsSummary(task, model, {
      hasImages: allImages.length > 0,
      chained: chainedEdit(board, taskId),
      hasRegions: allImages.some((e) => (e.region?.rects.length ?? 0) > 0),
    });
    return [
      {
        taskId,
        modelName: model?.display_name ?? task.model,
        firstLine: prompt.split("\n").find((line) => line.trim())?.trim() ?? "",
        send: sendPlanOf(board, table, taskId),
        paramsSummary,
        ...(isVideoModel(model) ? { video: buildVideoConfirmInfo(board, task, model.video, facts.concurrency) } : {}),
        cost: estimateBoardTaskCost(board, table, taskId, facts.concurrency),
        requestPreview: requestPreviewOf(board, table, taskId),
        reasons: view.reasons,
        warnings: view.warnings,
      },
    ];
  });
}

/** 点「运行」后的分派：空 / 单项标红不弹窗；单项视频任务、单项带警告或两项及以上均弹二次确认；单项干净图片任务直接提交。 */
export type RunDispatch = { kind: "toast"; message: string } | { kind: "submit"; taskId: string } | { kind: "confirm" };

export function runDispatch(items: ConfirmItem[]): RunDispatch {
  if (items.length === 0) return { kind: "toast", message: "没有需要运行的任务" };
  if (items.length > 1) return { kind: "confirm" };
  const [item] = items;
  if (item.reasons.length > 0) {
    const more = item.reasons.length > 1 ? ` 等另外 ${item.reasons.length - 1} 项` : "";
    return { kind: "toast", message: `无法运行：${item.reasons[0].text}${more}` };
  }
  return item.warnings.length > 0 || item.video ? { kind: "confirm" } : { kind: "submit", taskId: item.taskId };
}

/**
 * 点「重新生成」后的分派：实际份数见 runCopies，为 1 时直接提交；大于 1 时先弹轻量确认，
 * 写明份数与所用模型（重新生成重跑上次提交，取上次提交的模型），截断时 note 说明设定值与本次值。
 * 不含发送文本清单。生成变体固定一份，不经过这里。
 */
export type RegenerateDispatch =
  | { kind: "submit"; copies: number }
  | { kind: "confirm"; copies: number; modelName: string; note: string | null };

export function regenerateDispatch(board: Board, table: CapabilityTable, taskId: string, concurrency: number): RegenerateDispatch {
  const task = findTask(board, taskId);
  if (!task) return { kind: "submit", copies: 1 };
  const { set, actual } = runCopies(task, concurrency);
  if (actual <= 1) return { kind: "submit", copies: actual };
  const lastModel = task.last_submitted?.model;
  const model = typeof lastModel === "string" ? lastModel : task.model;
  return { kind: "confirm", copies: actual, modelName: findModel(table, model)?.display_name ?? model, note: actual < set ? `节点设为 ${set}，本次按 ${actual}` : null };
}

/** 一次运行各任务节点的实际份数（runCopies），交给运行器随任务固化。 */
export function copiesByNode(board: Board, taskIds: readonly string[], concurrency: number): CopiesByNode {
  return Object.fromEntries(
    taskIds.flatMap((id) => {
      const task = findTask(board, id);
      return task ? [[id, runCopies(task, concurrency).actual]] : [];
    }),
  );
}
