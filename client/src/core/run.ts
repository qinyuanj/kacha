// 单个任务从提交到出结果的内部件：读参考图（提交）→ 写任务目录（派发，不可变）→ 调网关 → 存结果图。
// 副作用全部由调用方注入；调用顺序与状态由任务运行器（runner.ts）负责，界面不直接调用。
import type { Board, ResultRecord, TaskNode } from "./board";
import { findModel, inputImageRuleOf, isQwenImage35Protocol, isRetiredModel, isSupported, isVideoModel, LITE_RETIRED_HINT, maxReferencesOf, sizeRuleOf, transparentRuleOf, transparentSizeError, workflowFor, type CapabilityTable, type InputImageRule, type ModelCapability, type VideoCapability, type WorkflowName } from "./capabilities";
import { fitImage, type FittedBytes, type ImageCodec } from "./fitImage";
import { ERROR_CATEGORY_LABELS, fetchResultImage, GatewayError, generate, isFlashShape, isGptImageShape, isQwenImage35Shape, normalizedOutputOptionsForRegenerate, qwenImage35SizeError, type FetchLike, type GenerationInput, type LayerMetadata, validLayerBox } from "./gateway";
import { chainedEdit, chainedSubmission, imagePortSlots, imageSources, imageRuleViolations, keyframeEdges, referencePolicy, workflowOf, type KeyframePort } from "./graph";
import type { RunResult } from "./layout";
import { firstRegionOf, slotsFromReferences } from "./region";
import { planSend, resolvePromptOptions } from "./sendPlan";
import { isAutoRatio, resolveSize } from "./size";
import { snapshotOf } from "./submission";
import { layerSplitReferenceText, missingImageText, submissionBlockers, unshelvedModelReason } from "./taskView";
import { LocalError, newTaskId, readSubmission, readTaskRecord, taskDirOfTaskId, saveLayers, saveResult, sniffImage, writeSubmission, type LayerRecord, type ReferenceSource, type SubmissionPlan, type TaskFailure, type TaskFs, type TaskRecord } from "./taskDir";
import type { RemoteTaskRecord } from "./remoteTask";
import { CancelledError, errorText } from "./errors";
import { defaultVideoParams, videoModeOf } from "./video";
import type { VideoGatewayProtocol } from "./videoGateway";
import type { VideoPosterExtractor } from "./videoPoster";
import { executeVideoJob, videoNominalSize, type VideoExecutionCallbacks, type VideoPollPolicy } from "./videoRun";
import { canonicalSourceModel } from "./modelSources";

export { CancelledError };

export type TaskStatus =
  | { kind: "queued" }
  | { kind: "running"; startedAt: number }
  /** 429 退避中，到 retryAt（毫秒）后回到派发。 */
  | { kind: "backoff"; retryAt: number }
  | TaskFailure
  /** 已取消；gatewayMayContinue = 请求已发出，网关侧可能仍在计算（限流退避中取消则不会）。 */
  | { kind: "cancelled"; gatewayMayContinue: boolean }
  /** 上次程序非正常退出时仍在排队 / 执行；重开时推导，不持久化。 */
  | { kind: "interrupted" }
  /** 存在可续查的远端视频任务，但当前未配置 API 密钥；配置后自动续查。 */
  | { kind: "awaiting_resume"; detail: string };

export interface DownloadToFileRequest {
  url: string;
  targetPath: string;
  headers?: Record<string, string>;
  maxBytes?: number;
  signal?: AbortSignal;
  /** 同源视频成片下载时携带；外部 CDN / 临时图片地址不传。 */
  sourcePrefix?: string;
  /** 提交或续查入队时冻结的来源基础地址；Go 侧精确比对防改址漂移。 */
  expectedBaseUrl?: string;
  /** 提交或续查入队时冻结的不透明凭据修订标识；Go 侧精确比对防同址换钥。 */
  expectedCredentialRevision?: string;
}

export interface DownloadToFileResult {
  bytes: number;
  format: string;
  status: number;
}

export type DownloadToFileLike = (request: DownloadToFileRequest) => Promise<DownloadToFileResult>;

/** readFile 兼读画板上的源图与任务目录。 */
export interface RunDeps extends TaskFs {
  fetch: FetchLike;
  now(): Date;
  /** 定时：ms 毫秒后调 fn，返回取消函数。运行器不直接调 setTimeout。 */
  schedule(ms: number, fn: () => void): () => void;
  /** 把区域矩形以高亮叠加画到源图上，返回编码后的图片（壳层 canvas 实现）；有区域任务时必须注入。 */
  composeOverlay?(image: Uint8Array, rects: [number, number, number, number][], firstRegion: number): Promise<Uint8Array>;
  /** 按模型输入规则缩放 / 转码参考图快照用的解码 / 编码（壳层 canvas 实现）；未注入时原样发送。 */
  imageCodec?: ImageCodec;
  /** 数据根里的文件在不在（与界面探针同源）；有它时缺图按界面同一句话拒绝，不等读取报错。 */
  isFile?(absPath: string): Promise<boolean>;
  /** 流式下载大体积视频成片直写任务目录（不经前端内存与 base64 IPC）。 */
  downloadToFile?: DownloadToFileLike;
  /** 零依赖提取视频首帧封面（壳层原生 <video> + <canvas> 实现）；未注入时降级为无封面。 */
  extractVideoPoster?: VideoPosterExtractor;
  /** 异步视频轮询策略覆写（缺省取 DEFAULT_VIDEO_POLL_POLICY）。 */
  videoPollPolicy?: Partial<VideoPollPolicy>;
  /** 异步视频网关协议覆写（供测试注入受控协议或定制网关接入）。 */
  videoProtocol?: VideoGatewayProtocol;
}

export interface PreparedJob {
  taskNodeId: string;
  taskId: string;
  /** 派发时写入任务目录的内容；排队中取消不留痕迹。 */
  plan: SubmissionPlan;
  /** writeJob 之后 references 才填上。 */
  input: GenerationInput;
  record: ResultRecord;
}

/** 任务目录已写的任务；relDir 由写提交带出（相对数据根）。 */
export interface WrittenJob extends PreparedJob {
  relDir: string;
  /** 与 input.references 同序的关键帧端口标记（用于视频首尾帧映射，不侵入图片 ReferenceImage 类型）。 */
  referencePorts?: (KeyframePort | undefined)[];
}

export function failureLabel(error: unknown): string {
  if (error instanceof GatewayError) return ERROR_CATEGORY_LABELS[error.category];
  return "本地文件错误";
}

/** 状态、结局与日志共用的具体说明（截断以免整段回显网关原文）。 */
export function failureDetail(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return text.slice(0, 200);
}

export function failureOf(error: unknown): { kind: "failed"; label: string; detail: string } {
  return { kind: "failed", label: failureLabel(error), detail: failureDetail(error) };
}

/** 发给模型的那份按规则处理；画板上的原文件不动。 */
async function fitForModel(deps: RunDeps, bytes: Uint8Array, model: ModelCapability): Promise<FittedBytes> {
  const rule = isQwenImage35Protocol(model) ? inputImageRuleOf(model, "image_edit") : model.input_image_rule;
  const fitted = deps.imageCodec ? await fitImage(bytes, rule, deps.imageCodec) : { bytes };
  if (isFlashShape(model)) await validateStrictReference(deps, fitted.bytes, rule, "Flash");
  else if (isQwenImage35Shape(model)) await validateStrictReference(deps, fitted.bytes, rule, "Qwen-Image-3.5");
  return fitted;
}

async function validateStrictReference(deps: RunDeps, bytes: Uint8Array, rule: InputImageRule, label: string): Promise<void> {
  if (!deps.imageCodec) throw new LocalError(`${label} 参考图需要实际图片解码校验`);
  const kind = sniffImage(bytes);
  if (!kind) throw new LocalError(`${label} 参考图格式无法识别`);
  let decoded;
  try { decoded = await deps.imageCodec.decode(bytes); }
  catch { throw new LocalError(`${label} 参考图无法解码`); }
  try {
    if (!validImageDimensions(decoded)) throw new LocalError(`${label} 参考图尺寸无效`);
    const violations = imageRuleViolations({ format: kind.ext === "jpg" ? "jpeg" : kind.ext, bytes: bytes.length, width: decoded.width, height: decoded.height }, rule);
    if (violations.length) throw new LocalError(`${label} 参考图不合规：${violations.join("；")}`);
  } finally { decoded.close(); }
}

function validImageDimensions(image: { width: number; height: number }): boolean {
  return Number.isInteger(image.width) && Number.isInteger(image.height) && image.width > 0 && image.height > 0;
}

function layerSourceFormat(bytes: Uint8Array, rule: InputImageRule): string {
  const kind = sniffImage(bytes);
  const format = kind ? (kind.ext === "jpg" ? "jpeg" : kind.ext) : "";
  if (!kind || !rule.formats.includes(format) || (rule.max_bytes !== null && bytes.length > rule.max_bytes)) {
    throw new LocalError(`图层拆分参考图只接受 ${rule.formats.map((f) => f.toUpperCase()).join(" / ")}`);
  }
  return format;
}

/** 拆分场景的参考图：格式 / 字节 / 像素下限全按能力表的拆分声明验（#176），不在这里写死 262144。 */
async function validateLayerReference(deps: RunDeps, bytes: Uint8Array, rule: InputImageRule): Promise<void> {
  if (!deps.imageCodec) throw new LocalError("Flash 图层参考图需要实际图片解码校验");
  const format = layerSourceFormat(bytes, rule);
  const decoded = await deps.imageCodec.decode(bytes);
  try {
    if (!validImageDimensions(decoded)) throw new LocalError("图层参考图尺寸无效");
    const violations = imageRuleViolations({ format, bytes: bytes.length, width: decoded.width, height: decoded.height }, rule);
    if (violations.length) throw new LocalError(`图层参考图不合规：${violations.join("；")}`);
  } finally { decoded.close(); }
}

async function validateOrdinaryOutput(deps: RunDeps, bytes: Uint8Array, label: string): Promise<void> {
  if (!deps.imageCodec) throw new GatewayError("invalid_response", `${label}结果需要实际图片解码校验`);
  let decoded;
  try { decoded = await deps.imageCodec.decode(bytes); }
  catch { throw new GatewayError("invalid_response", `${label}结果图片无法解码`); }
  try {
    if (!validImageDimensions(decoded)) throw new GatewayError("invalid_response", `${label}结果图片尺寸无效`);
  } finally { decoded.close(); }
}

function readError(label: string, e: unknown): LocalError {
  return new LocalError(`读取${label}失败：${errorText(e)}`);
}

/** 准备好的任务与派发时要写到任务节点上的 last_submitted；undefined = 不改（生成变体）。 */
export interface Prepared {
  job: PreparedJob;
  lastSubmitted: TaskNode["last_submitted"] | undefined;
}

function submissionContext(board: Board, table: CapabilityTable, taskNodeId: string) {
  const task = board.nodes.find((n) => n.id === taskNodeId);
  if (task?.type === "task" && isRetiredModel(task.model)) throw new LocalError(LITE_RETIRED_HINT);
  const snapshot = snapshotOf(board, table, taskNodeId);
  const model = task?.type === "task" ? findModel(table, task.model) : undefined;
  if (task?.type !== "task" || !snapshot || !model) throw new LocalError("任务节点或模型不存在");
  return { task, snapshot, model };
}

/** 3.5 不支持任何形式的负向提示词：历史快照或绕过界面进入的负向文本都在发送前拒绝。 */
function rejectQwen35NegativePrompt(model: ModelCapability, negativePrompt: string): void {
  if (isQwenImage35Protocol(model) && negativePrompt.trim()) throw new LocalError("Qwen-Image-3.5 不支持负向提示词");
}

/** 3.5 未实测图层拆分：覆盖或历史任务里的开关都不能进入发送链。 */
function rejectQwen35LayerDecomposition(model: ModelCapability, layerDecomposition: boolean): void {
  if (isQwenImage35Protocol(model) && layerDecomposition) throw new LocalError("Qwen-Image-3.5 不支持图层拆分");
}

function layerSend(send: ReturnType<typeof planSend>, layers: boolean, prompt: string, negative: string): ReturnType<typeof planSend> {
  return layers && !prompt.trim() && !negative.trim() ? { ...send, text: "" } : send;
}

function validateQwen35TransparentSize(model: ModelCapability, workflow: WorkflowName, size: { width: number; height: number } | null, transparent: boolean): void {
  if (!transparent || !isQwenImage35Protocol(model)) return;
  const error = transparentSizeError(model, workflow, size);
  if (error) throw new LocalError(error);
}

function layerOptions(enabled: boolean, layerSize: SubmissionPlan["layerSize"], layerMaxImages: SubmissionPlan["layerMaxImages"], textRecognition: SubmissionPlan["layerTextRecognition"]): Pick<SubmissionPlan, "layerSize" | "layerMaxImages" | "layerTextRecognition"> {
  if (!enabled) return {};
  return {
    layerSize: layerSize ?? "auto",
    ...(layerMaxImages === undefined ? {} : { layerMaxImages }),
    ...(textRecognition ? { layerTextRecognition: true } : {}),
  };
}

/**
 * 提交前拦下不合规输入：名额、区域、负向与越界引用对所有模型一视同仁，
 * 文案与任务视图同源（taskView.submissionBlockers），界面标红的和这里拦下的是同一句话。
 */
function validateSubmissionInputs(board: Board, table: CapabilityTable, taskNodeId: string, sourceCount: number, slotCount: number, flashLayers: boolean): void {
  const blockers = submissionBlockers(board, table, taskNodeId);
  if (blockers.length) throw new LocalError(blockers.map((b) => b.text).join("；"));
  // 先按用户连线读全部源图，再按展开槽组装：叠加槽由其原图合成。
  // 读到即按该任务模型的输入规则处理成参考图快照；叠加图从处理后的快照合成，两者尺寸一致。
  // 张数取拆分声明（#176），不再在这里写死一张。
  const max = referencePolicy(board, table, taskNodeId)?.maxReferences ?? 1;
  if (flashLayers && (sourceCount !== max || slotCount !== 1)) throw new LocalError(layerSplitReferenceText(max));
}

/** 读取并固化用户接入的源图，图层任务先校验原图，其余按模型处理。 */
async function readSourceImages(deps: RunDeps, sources: ReturnType<typeof imageSources>, model: ModelCapability, flashLayers: boolean): Promise<FittedBytes[]> {
  const sourceBytes: FittedBytes[] = [];
  for (const [i, src] of sources.entries()) {
    // 无效来源图层身份：明确失败，不回落底图、不猜 layers/NN 路径。
    if (src.absPath === null) throw new LocalError(`图${i + 1}（${src.label}）的来源图层身份无效`);
    // 缺图说界面标的同一句话（missingImageText）：界面标红与提交拦下一致，不是两套说法。
    if (deps.isFile && !(await deps.isFile(src.absPath))) throw new LocalError(missingImageText(i, src.label, src.portLabel));
    let bytes: Uint8Array;
    try {
      bytes = await deps.readFile(src.absPath);
    } catch (e) {
      throw readError(`图${i + 1}（${src.label}）`, e);
    }
    if (flashLayers) { await validateLayerReference(deps, bytes, inputImageRuleOf(model, "image_edit", "layer_split")); sourceBytes.push({ bytes }); }
    else sourceBytes.push(await fitForModel(deps, bytes, model));
  }
  return sourceBytes;
}

/** 按发送槽组装参考图快照，区域叠加图紧随对应原图。 */
async function prepareReferences(deps: RunDeps, slots: ReturnType<typeof imagePortSlots>, snapshot: NonNullable<ReturnType<typeof snapshotOf>>, sourceBytes: FittedBytes[], model: ModelCapability): Promise<SubmissionPlan["references"]> {
  const references: SubmissionPlan["references"] = [];
  const firstRegion = firstRegionOf(slots);
  let imageIndex = 0;
  for (const slot of slots) {
    if (slot.kind === "image") {
      const i = imageIndex++;
      const image = snapshot.images[i];
      const source: ReferenceSource =
        image.kind === "reference"
          ? { kind: "reference", path: image.path, sha256: image.sha256 }
          : { kind: "result", task_id: image.task_id, file: image.file, ...(image.source_layer !== null ? { source_layer: image.source_layer } : {}) };
      references.push({ ...sourceBytes[i], source, ...(slot.coordinateRegion ? { region: { ...slot.coordinateRegion, source_port: slot.port } } : {}) });
    } else {
      if (!deps.composeOverlay) throw new LocalError("框选修改区域需要叠加合成能力，当前环境不支持");
      const sourcePort = slot.sourcePort!;
      const region = slot.edge.region!;
      const composed = await deps.composeOverlay(sourceBytes[slot.userPort - 1].bytes, region.rects, firstRegion.get(slot.port)!);
      const overlay = await fitForModel(deps, composed, model);
      references.push({ ...overlay, source: { kind: "overlay", of: sourcePort }, region: { rects: region.rects, render: "highlight_overlay", source_port: sourcePort } });
    }
  }
  return references;
}

/** 视频关键帧模式按 snapshot.images 与已读源图一一配对，保留 first_frame / last_frame 端口角色。 */
function prepareKeyframeReferences(snapshot: NonNullable<ReturnType<typeof snapshotOf>>, sourceBytes: FittedBytes[]): SubmissionPlan["references"] {
  return snapshot.images.map((image, i) => {
    const source: ReferenceSource =
      image.kind === "reference"
        ? { kind: "reference", path: image.path, sha256: image.sha256 }
        : { kind: "result", task_id: image.task_id, file: image.file, ...(image.source_layer !== null ? { source_layer: image.source_layer } : {}) };
    return { ...sourceBytes[i], source, ...(image.port ? { port: image.port } : {}) };
  });
}

async function prepareVideoJob(
  deps: RunDeps,
  args: {
    board: Board;
    table: CapabilityTable;
    tableSha256: string;
    userRoot: string;
    taskNodeId: string;
    task: TaskNode;
    snapshot: NonNullable<ReturnType<typeof snapshotOf>>;
    model: ModelCapability & { video: VideoCapability };
    submittedAt?: Date;
  },
): Promise<Prepared> {
  const { board, table, userRoot, taskNodeId, task, snapshot, model } = args;
  const video = snapshot.video ?? defaultVideoParams(model.video);
  const videoMode = videoModeOf(task, model)!;
  const sources = imageSources(board, taskNodeId, userRoot);
  const slots = videoMode === "multi_reference" ? imagePortSlots(board, table, taskNodeId) : [];
  validateSubmissionInputs(board, table, taskNodeId, sources.length, slots.length, false);
  const sourceBytes = await readSourceImages(deps, sources, model, false);
  const references =
    videoMode === "keyframe"
      ? prepareKeyframeReferences(snapshot, sourceBytes)
      : await prepareReferences(deps, slots, snapshot, sourceBytes, model);
  const send = planSend(model, slots, snapshot.prompt, snapshot.negative_prompt, {
    videoMode,
    keyframeCount: keyframeEdges(board, taskNodeId).length,
  });
  const { size, sizeSpec } = videoNominalSize(model.video, video, sources.length > 0);
  const submittedAt = args.submittedAt ?? deps.now();
  const taskId = newTaskId(submittedAt);
  const plan: SubmissionPlan = {
    taskId,
    submittedAt,
    model: canonicalSourceModel(task.model),
    prompt: snapshot.prompt,
    negativePrompt: snapshot.negative_prompt,
    send,
    sizeSpec,
    size,
    layerDecomposition: false,
    transparentBackground: false,
    video,
    capabilityFormatVersion: table.format_version,
    capabilityTableSha256: args.tableSha256,
    references,
  };
  return { job: jobOf(taskNodeId, plan, model, false), lastSubmitted: { task_id: taskId, ...snapshot } };
}

/**
 * 提交：读参考图、组装任务目录内容（快照在此固化于内存，与上游节点脱钩），返回派发时要写的 last_submitted。调用前应已通过二次确认（任务无标红）。
 * 不写盘：任务目录与画板上的 last_submitted 都在派发时落地，排队中取消不留痕迹。
 */
export async function prepareJob(
  deps: RunDeps,
  args: { board: Board; table: CapabilityTable; tableSha256: string; userRoot: string; taskNodeId: string; submittedAt?: Date },
): Promise<Prepared> {
  const { board, table, userRoot, taskNodeId } = args;
  const { task, snapshot, model } = submissionContext(board, table, taskNodeId);
  const unshelved = unshelvedModelReason(model);
  if (unshelved) throw new LocalError(unshelved.text);
  if (isVideoModel(model)) {
    return prepareVideoJob(deps, { board, table, tableSha256: args.tableSha256, userRoot, taskNodeId, task, snapshot, model, submittedAt: args.submittedAt });
  }
  const flashLayers = isFlashShape(model) && task.layer_decomposition;
  // 尺寸解析失败明确失败；图层拆分同样不静默兜底——写进 task.json 的尺寸必须是用户选的。
  const size = resolveSize(sizeRuleOf(model, workflowOf(board, taskNodeId)), task.size_spec);
  validateQwen35TransparentSize(model, workflowOf(board, taskNodeId), size, task.transparent_background);
  if (!size) throw new LocalError("生成尺寸不在模型尺寸表内");

  const sources = imageSources(board, taskNodeId, userRoot);
  const slots = imagePortSlots(board, table, taskNodeId);
  // 链式编辑：本轮的输入里有上一轮结果时，背景默认不透明，发送文本自动要求保持未编辑区域不变（#177）。
  const chained = chainedEdit(board, taskNodeId);
  const send = planSend(model, slots, snapshot.prompt, snapshot.negative_prompt, { chained, promptOptions: task.prompt_options });
  validateSubmissionInputs(board, table, taskNodeId, sources.length, slots.length, flashLayers);
  rejectQwen35NegativePrompt(model, snapshot.negative_prompt);
  rejectQwen35LayerDecomposition(model, snapshot.layer_decomposition);
  const sourceBytes = await readSourceImages(deps, sources, model, flashLayers);
  const references = await prepareReferences(deps, slots, snapshot, sourceBytes, model);
  // 同一次提交按份数展开的各份共用提交时刻，任务记录除任务编号外相同。
  const submittedAt = args.submittedAt ?? deps.now();
  const taskId = newTaskId(submittedAt);
  const plan: SubmissionPlan = {
    taskId,
    submittedAt,
    model: canonicalSourceModel(snapshot.model),
    prompt: snapshot.prompt,
    negativePrompt: snapshot.negative_prompt,
    send: layerSend(send, flashLayers, snapshot.prompt, snapshot.negative_prompt),
    sizeSpec: snapshot.size_spec,
    size,
    layerDecomposition: snapshot.layer_decomposition,
    ...layerOptions(flashLayers, task.layer_size, task.layer_max_images, task.layer_text_recognition),
    ...(snapshot.output_options ? { outputOptions: snapshot.output_options } : {}),
    ...(snapshot.prompt_options ? { promptOptions: snapshot.prompt_options } : {}),
    ...(snapshot.optimize_prompt_mode ? { optimizePromptMode: snapshot.optimize_prompt_mode } : {}),
    transparentBackground: snapshot.transparent_background,
    capabilityFormatVersion: table.format_version,
    capabilityTableSha256: args.tableSha256,
    references,
  };
  await validateTransparency(deps, plan, model);
  return { job: jobOf(taskNodeId, plan, model, chained), lastSubmitted: { task_id: taskId, ...snapshot } };
}

function outputFormatOf(plan: SubmissionPlan, model: ModelCapability): string {
  const fixed = model.fixed_params["output_format"];
  return plan.outputOptions?.output_format ?? (typeof fixed === "string" ? fixed : "png");
}

async function assertReferenceAlpha(deps: RunDeps, bytes: Uint8Array): Promise<void> {
  if (!deps.imageCodec) throw new LocalError("参考图透明通道尚未确认");
  let decoded;
  try { decoded = await deps.imageCodec.decode(bytes); }
  catch { throw new LocalError("参考图透明通道尚未确认"); }
  try {
    if (decoded.hasAlpha() !== true) throw new LocalError("透明背景需要已确认带透明通道的参考图快照");
  } finally { decoded.close(); }
}

function nativeTransparent(plan: SubmissionPlan, model: ModelCapability): boolean {
  return transparentRuleOf(model, plan.send.workflow) === "native";
}

function transparentFormatError(model: ModelCapability, format: string): string | null {
  if (format === "png") return null;
  if (isGptImageShape(model)) return format === "webp" ? null : "透明背景输出必须为 PNG 或 WebP";
  return "透明背景输出必须为 PNG";
}

function transparentPrecheckError(plan: SubmissionPlan, model: ModelCapability): string | null {
  if (!isSupported(model.transparent_background)) return "模型不支持透明背景";
  if (transparentRuleOf(model, plan.send.workflow) === "unsupported") return "当前工作流不支持透明背景";
  const sizeError = transparentSizeError(model, plan.send.workflow, plan.size);
  if (sizeError) return sizeError;
  return transparentFormatError(model, outputFormatOf(plan, model));
}

/** 透明背景只对能力表支持它的模型生效；原生透明文生图只验 PNG，其余按实际快照确认 alpha。 */
async function validateTransparency(deps: RunDeps, plan: SubmissionPlan, model: ModelCapability): Promise<void> {
  if (!plan.transparentBackground) return;
  const precheck = transparentPrecheckError(plan, model);
  if (precheck) throw new LocalError(precheck);
  const native = nativeTransparent(plan, model);
  if (!native && plan.references.length !== 1) throw new LocalError("透明背景需要恰好一张实际参考图");
  if (!native) await assertReferenceAlpha(deps, plan.references[0].bytes);
}

function jobOf(taskNodeId: string, plan: SubmissionPlan, model: ModelCapability, chained: boolean): PreparedJob {
  return {
    taskNodeId,
    taskId: plan.taskId,
    plan,
    input: {
      model,
      text: plan.send.text,
      nativeNegativePrompt: plan.send.nativeNegativePrompt,
      size: plan.size,
      references: [],
      outputOptions: plan.outputOptions,
      optimizePromptMode: plan.optimizePromptMode,
      transparentBackground: plan.transparentBackground,
      chainedEdit: chained,
      chainedOpaqueBackground: resolvePromptOptions(plan.promptOptions).chained_opaque_background,
      layerDecomposition: plan.layerDecomposition,
      layerSize: plan.layerSize,
      layerMaxImages: plan.layerMaxImages,
      textRecognition: plan.layerTextRecognition,
    },
    record: {
      model: plan.model,
      prompt: plan.prompt,
      negative_prompt: plan.negativePrompt,
      size_spec: plan.sizeSpec,
      ...(plan.outputOptions ? { output_options: plan.outputOptions } : {}),
      ...(plan.promptOptions ? { prompt_options: plan.promptOptions } : {}),
      ...(plan.optimizePromptMode ? { optimize_prompt_mode: plan.optimizePromptMode } : {}),
      ...(plan.video ? { video: plan.video } : {}),
      submitted_at: plan.submittedAt.toISOString(),
    },
  };
}

async function validateFlashRegeneratedReferences(deps: RunDeps, model: ModelCapability, references: SubmissionPlan["references"], layerDecomposition: boolean): Promise<void> {
  if (references.length > 10) throw new LocalError("Flash 参考图最多 10 张");
  const layerMax = maxReferencesOf(model, workflowFor(references.length), "layer_split");
  if (layerDecomposition && references.length !== layerMax) throw new LocalError(layerSplitReferenceText(layerMax));
  for (const ref of references) {
    if (layerDecomposition) await validateLayerReference(deps, ref.bytes, inputImageRuleOf(model, workflowFor(references.length), "layer_split"));
    else await validateStrictReference(deps, ref.bytes, model.input_image_rule, "Flash");
  }
}

async function validateQwen35RegeneratedReferences(deps: RunDeps, model: ModelCapability, references: SubmissionPlan["references"]): Promise<void> {
  const workflow = workflowFor(references.length);
  const maxRefs = maxReferencesOf(model, workflow);
  if (references.length > maxRefs) throw new LocalError(`${model.display_name} 参考图最多 ${maxRefs} 张`);
  if (references.some((ref) => ref.region !== undefined || ref.source.kind === "overlay")) {
    throw new LocalError("Qwen-Image-3.5 不支持区域提示");
  }
  const rule = inputImageRuleOf(model, "image_edit");
  for (const ref of references) await validateStrictReference(deps, ref.bytes, rule, "Qwen-Image-3.5");
}

function validateQwen35RegeneratedSize(model: ModelCapability, workflow: WorkflowName, size: { width: number; height: number }): void {
  if (!isQwenImage35Shape(model)) return;
  const error = qwenImage35SizeError(model, workflow, size);
  if (error) throw new LocalError(error);
}

async function validateRegeneratedReferences(deps: RunDeps, model: ModelCapability, references: SubmissionPlan["references"], layerDecomposition: boolean): Promise<void> {
  if (isFlashShape(model)) await validateFlashRegeneratedReferences(deps, model, references, layerDecomposition);
  else if (isQwenImage35Shape(model)) await validateQwen35RegeneratedReferences(deps, model, references);
}

function regenerationContext(board: Board, taskNodeId: string, sourceTaskId: string | undefined) {
  const task = board.nodes.find((n) => n.id === taskNodeId);
  const last = task?.type === "task" ? task.last_submitted : null;
  const fromTaskId = sourceTaskId ?? last?.task_id;
  if ((sourceTaskId === undefined && !last) || typeof fromTaskId !== "string" || !taskDirOfTaskId(fromTaskId)) throw new LocalError("任务节点没有可重新生成的提交");

  return { task, last, fromTaskId };
}

function regenerateSize(task: Board["nodes"][number] | undefined, fromTaskId: string | undefined, model: ModelCapability, workflow: ReturnType<typeof planSend>["workflow"], previous: Awaited<ReturnType<typeof readSubmission>>["record"]): Pick<SubmissionPlan, "sizeSpec" | "size"> {
  const current = fromTaskId === undefined && task?.type === "task" && isAutoRatio(task.size_spec) ? task.size_spec : null;
  const currentSize = current && resolveSize(sizeRuleOf(model, workflow), current);
  const sized: Pick<SubmissionPlan, "sizeSpec" | "size"> =
    current && currentSize
      ? { sizeSpec: { tier: current.tier, ratio: current.ratio, width: current.width, height: current.height }, size: currentSize }
      : { sizeSpec: previous.size_spec, size: previous.size };
  return sized;
}

function prepareVideoRegenerate(
  deps: RunDeps,
  args: {
    table: CapabilityTable;
    tableSha256: string;
    taskNodeId: string;
    last: TaskNode["last_submitted"];
    fromTaskId?: string;
    model: ModelCapability & { video: VideoCapability };
    previous: Awaited<ReturnType<typeof readSubmission>>["record"];
    snapshots: Uint8Array[];
    submittedAt?: Date;
  },
): Prepared {
  const { model, previous, snapshots } = args;
  const video = previous.video ?? defaultVideoParams(model.video);
  const references: SubmissionPlan["references"] = previous.references.map((ref, i) => ({
    bytes: snapshots[i],
    source: ref.source,
    ...(ref.port ? { port: ref.port } : {}),
    ...(ref.region ? { region: ref.region } : {}),
  }));
  const send = videoSendPlanFromRecord(model, previous, video);
  const sized = videoNominalSize(model.video, video, references.length > 0);
  const submittedAt = args.submittedAt ?? deps.now();
  const taskId = newTaskId(submittedAt);
  const plan: SubmissionPlan = {
    taskId,
    submittedAt,
    model: canonicalSourceModel(previous.model),
    prompt: previous.prompt,
    negativePrompt: previous.negative_prompt,
    send,
    ...sized,
    layerDecomposition: false,
    transparentBackground: false,
    video,
    capabilityFormatVersion: args.table.format_version,
    capabilityTableSha256: args.tableSha256,
    references,
  };
  const lastSubmitted = args.fromTaskId !== undefined ? undefined : { ...args.last!, task_id: taskId, size_spec: sized.sizeSpec };
  return { job: jobOf(args.taskNodeId, plan, model, false), lastSubmitted };
}

function videoSendPlanFromRecord(
  model: ModelCapability & { video: VideoCapability },
  previous: TaskRecord,
  video: ReturnType<typeof defaultVideoParams>,
) {
  const isKeyframe = video.mode === "keyframe";
  const slots = isKeyframe ? [] : slotsFromReferences(previous.references);
  const keyframeCount = isKeyframe ? previous.references.filter((r) => r.port === "first_frame" || r.port === "last_frame").length : 0;
  return planSend(model, slots, previous.prompt, previous.negative_prompt, { videoMode: video.mode, keyframeCount });
}

function resumeSubmittedAt(previous: TaskRecord, remote: RemoteTaskRecord): Date {
  const fromRecord = new Date(previous.submitted_at);
  if (!Number.isNaN(fromRecord.getTime())) return fromRecord;
  const fromRemote = new Date(remote.submitted_at);
  return Number.isNaN(fromRemote.getTime()) ? new Date(0) : fromRemote;
}

/**
 * 跨会话续查准备（#285）：只读已有任务目录的 task.json（不读参考图快照、不写磁盘），
 * 还原成可直接交由 executeVideoJob 轮询与落盘的 WrittenJob。
 */
export async function prepareResumeJob(
  deps: Pick<TaskFs, "readFile">,
  args: { table: CapabilityTable; userRoot: string; taskNodeId: string; taskId: string; remote: RemoteTaskRecord },
): Promise<WrittenJob> {
  const relDir = taskDirOfTaskId(args.taskId);
  if (!relDir) throw new LocalError(`续查任务的任务编号无效：${args.taskId}`);
  const previous = await readTaskRecord(deps, args.userRoot, args.taskId);
  const modelId = previous.model || args.remote.model;
  const model = findModel(args.table, modelId);
  if (!model || !isVideoModel(model)) throw new LocalError(`续查任务的视频模型 ${modelId} 已不在能力表内`);
  const video = previous.video ?? defaultVideoParams(model.video);
  const plan: SubmissionPlan = {
    taskId: args.taskId,
    submittedAt: resumeSubmittedAt(previous, args.remote),
    model: canonicalSourceModel(modelId),
    prompt: previous.prompt,
    negativePrompt: previous.negative_prompt,
    send: videoSendPlanFromRecord(model, previous, video),
    sizeSpec: previous.size_spec,
    size: previous.size,
    layerDecomposition: false,
    transparentBackground: false,
    video,
    capabilityFormatVersion: previous.capability_format_version,
    capabilityTableSha256: previous.capability_table_sha256,
    references: [],
  };
  return { ...jobOf(args.taskNodeId, plan, model, false), relDir };
}

function regeneratedPlan(
  previous: TaskRecord,
  send: ReturnType<typeof planSend>,
  sized: Pick<SubmissionPlan, "sizeSpec" | "size">,
  references: SubmissionPlan["references"],
  meta: { taskId: string; submittedAt: Date; table: CapabilityTable; tableSha256: string; model: ModelCapability },
): SubmissionPlan {
  const outputOptions = previous.output_options
    ? normalizedOutputOptionsForRegenerate(meta.model, previous.output_options)
    : undefined;
  return {
    taskId: meta.taskId,
    submittedAt: meta.submittedAt,
    model: canonicalSourceModel(previous.model),
    prompt: previous.prompt,
    negativePrompt: previous.negative_prompt,
    send,
    ...sized,
    layerDecomposition: previous.layer_decomposition,
    ...layerOptions(previous.layer_decomposition, previous.layer_size, previous.layer_max_images, previous.layer_text_recognition),
    ...(outputOptions ? { outputOptions } : {}),
    ...(previous.prompt_options ? { promptOptions: previous.prompt_options } : {}),
    ...(previous.optimize_prompt_mode ? { optimizePromptMode: previous.optimize_prompt_mode } : {}),
    transparentBackground: previous.transparent_background,
    capabilityFormatVersion: meta.table.format_version,
    capabilityTableSha256: meta.tableSha256,
    references,
  };
}

/**
 * 重新生成：按任务节点上次提交的任务目录（task.json 与参考图快照）同参数再提交一次，
 * 不看画板当前内容；例外是自动宽高比——任务记录里不存「自动」，节点当前是自动时生成尺寸取节点当前算出的值。
 * 新任务、新结果节点；不写盘，同 prepareJob。
 * 生成变体：fromTaskId = 该结果的任务编号，按那次提交的任务目录重跑，新结果仍进本任务节点的结果列；
 * 不改 last_submitted，之后的「重新生成」仍重跑节点最近一次提交。
 */
export async function prepareRegenerate(
  deps: RunDeps,
  args: { board: Board; table: CapabilityTable; tableSha256: string; userRoot: string; taskNodeId: string; fromTaskId?: string; submittedAt?: Date },
): Promise<Prepared> {
  const { board, userRoot, taskNodeId } = args;
  const { task, last, fromTaskId } = regenerationContext(board, taskNodeId, args.fromTaskId);

  const { record: previous, references: snapshots } = await readSubmission(deps, userRoot, fromTaskId);
  if (isRetiredModel(previous.model)) throw new LocalError(LITE_RETIRED_HINT);
  const model = findModel(args.table, previous.model);
  if (!model) throw new LocalError(`模型 ${previous.model} 已不在能力表内`);
  const unshelved = unshelvedModelReason(model);
  if (unshelved) throw new LocalError(unshelved.text);
  rejectQwen35NegativePrompt(model, previous.negative_prompt);
  rejectQwen35LayerDecomposition(model, previous.layer_decomposition);
  if (isVideoModel(model)) {
    return prepareVideoRegenerate(deps, { table: args.table, tableSha256: args.tableSha256, taskNodeId, last, fromTaskId: args.fromTaskId, model, previous, snapshots, submittedAt: args.submittedAt });
  }
  const references: SubmissionPlan["references"] = previous.references.map((ref, i) => ({ bytes: snapshots[i], source: ref.source, ...(ref.region ? { region: ref.region } : {}) }));
  await validateRegeneratedReferences(deps, model, references, previous.layer_decomposition);
  const chained = chainedSubmission(previous.references);
  const send = layerSend(
    planSend(model, slotsFromReferences(previous.references), previous.prompt, previous.negative_prompt, { chained, promptOptions: previous.prompt_options }),
    previous.layer_decomposition,
    previous.prompt,
    previous.negative_prompt,
  );
  if (isFlashShape(model) && send.referenceProblems.issues.length) throw new LocalError(send.referenceProblems.issues.join("；"));

  const sized = regenerateSize(task, args.fromTaskId, model, send.workflow, previous);
  const submittedAt = args.submittedAt ?? deps.now();
  const taskId = newTaskId(submittedAt);
  const plan = regeneratedPlan(previous, send, sized, references, { taskId, submittedAt, table: args.table, tableSha256: args.tableSha256, model });
  await validateTransparency(deps, plan, model);
  validateQwen35RegeneratedSize(model, send.workflow, plan.size);
  const lastSubmitted = args.fromTaskId !== undefined
    ? undefined
    : {
        ...last!,
        task_id: taskId,
        size_spec: sized.sizeSpec,
        ...(plan.outputOptions ? { output_options: plan.outputOptions } : {}),
      };
  return { job: jobOf(taskNodeId, plan, model, chained), lastSubmitted };
}

/** 派发时写任务目录（不可变）；返回带任务目录与参考图的任务。429 重试不重写。 */
export async function writeJob(deps: RunDeps, userRoot: string, job: PreparedJob): Promise<WrittenJob> {
  try {
    const { relDir, references } = await writeSubmission(deps, userRoot, job.plan);
    const referencePorts = references.map((ref) => ref.port);
    const cleanRefs = references.map(({ port: _port, ...ref }) => ({ ...ref, ...(job.plan.transparentBackground ? { hasAlpha: true } : {}) }));
    return { ...job, relDir, referencePorts, input: { ...job.input, references: cleanRefs } };
  } catch (e) {
    throw new LocalError(`写任务目录失败：${errorText(e)}`);
  }
}

type FetchedImage = { bytes: Uint8Array; layer?: LayerMetadata };
type ImageDimensions = { width: number; height: number };

function validateLayerPlacement(decoded: import("./fitImage").DecodedImage, bytes: Uint8Array, bbox: LayerMetadata["bounding_box"] | undefined, baseSize: ImageDimensions | undefined): void {
  if (sniffImage(bytes)?.ext !== "png" || decoded.hasAlpha() !== true) throw new GatewayError("invalid_response", "图层必须为带 alpha 的 PNG");
  if (!validLayerBox(bbox) || !baseSize || bbox.absolute[2] > baseSize.width || bbox.absolute[3] > baseSize.height) throw new GatewayError("invalid_response", "图层定位超出底图");
}

/** 验证图层的实际编码、透明通道及其相对底图的位置。 */
async function validateResultLayer(deps: RunDeps, job: WrittenJob, image: { layer?: LayerMetadata }, bytes: Uint8Array, baseSize: ImageDimensions | undefined): Promise<ImageDimensions | undefined> {
  if (!deps.imageCodec) throw new GatewayError("invalid_response", "图层输出需要实际图片解码校验");
  let decoded;
  try { decoded = await deps.imageCodec.decode(bytes); } catch { throw new GatewayError("invalid_response", "图层输出无法解码"); }
  try {
    if (!validImageDimensions(decoded)) throw new GatewayError("invalid_response", "图层输出尺寸无效");
    if (image.layer?.z_index === 0) {
      const expected = job.input.outputOptions?.output_format === "jpeg" ? "jpg" : "png";
      if (sniffImage(bytes)?.ext !== expected) throw new GatewayError("invalid_response", "底图格式与输出选项不一致");
      baseSize = { width: decoded.width, height: decoded.height };
    } else {
      validateLayerPlacement(decoded, bytes, image.layer?.bounding_box, baseSize);
    }
  } finally { decoded.close(); }
  return baseSize;
}

async function validateTransparentResult(deps: RunDeps, bytes: Uint8Array, model: ModelCapability): Promise<void> {
  const ext = sniffImage(bytes)?.ext;
  const gpt = isGptImageShape(model);
  if ((ext !== "png" && !(gpt && ext === "webp")) || !deps.imageCodec) {
    throw new GatewayError("invalid_response", gpt ? "透明背景结果必须为带透明通道的 PNG 或 WebP" : "透明背景结果必须为带透明通道的 PNG");
  }
  let decoded;
  try { decoded = await deps.imageCodec.decode(bytes); }
  catch { throw new GatewayError("invalid_response", "透明背景结果无法解码"); }
  try {
    if (!validImageDimensions(decoded)) throw new GatewayError("invalid_response", "透明背景结果尺寸无效");
    if (decoded.hasAlpha() !== true) throw new GatewayError("invalid_response", "透明背景结果未包含透明像素");
  } finally { decoded.close(); }
}

/** 前几个字节的十六进制：足够分辨 PNG 魔数、HTML 开头或截断，又不回显图片内容。 */
function headHex(bytes: Uint8Array): string {
  return Array.from(bytes.slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

function assertGptResultFormat(job: WrittenJob, kind: NonNullable<ReturnType<typeof sniffImage>>): void {
  if (!isGptImageShape(job.input.model)) return;
  const format = outputFormatOf(job.plan, job.input.model);
  const expected = format === "jpeg" ? "jpg" : format;
  if (kind.ext !== expected) throw new GatewayError("invalid_response", "GPT Image 结果格式与输出选项不一致");
}

function ordinaryValidationLabel(job: WrittenJob): string | null {
  if (job.plan.transparentBackground) return null;
  if (isFlashShape(job.input.model) && !job.plan.layerDecomposition) return "Flash ";
  if (isGptImageShape(job.input.model)) return "GPT Image ";
  if (isQwenImage35Shape(job.input.model)) return "Qwen-Image-3.5 ";
  return null;
}

async function validateDownloadedImage(deps: RunDeps, job: WrittenJob, image: { layer?: LayerMetadata }, bytes: Uint8Array, baseSize: ImageDimensions | undefined): Promise<ImageDimensions | undefined> {
  const flashLayers = isFlashShape(job.input.model) && job.plan.layerDecomposition;
  const kind = sniffImage(bytes);
  if (!kind) throw new GatewayError("invalid_response", `结果不是可识别的图片（${bytes.length} 字节，开头 ${headHex(bytes)}）`);
  assertGptResultFormat(job, kind);
  if (flashLayers) baseSize = await validateResultLayer(deps, job, image, bytes, baseSize);
  if (job.plan.transparentBackground) await validateTransparentResult(deps, bytes, job.input.model);
  const ordinaryLabel = ordinaryValidationLabel(job);
  if (ordinaryLabel !== null) await validateOrdinaryOutput(deps, bytes, ordinaryLabel);
  return baseSize;
}

async function downloadResults(deps: RunDeps, job: WrittenJob, images: Awaited<ReturnType<typeof generate>>["images"], signal: AbortSignal | undefined, onDownload: Parameters<typeof executeJob>[1]["onDownload"]): Promise<FetchedImage[]> {
  const fetched: FetchedImage[] = [];
  let baseSize: { width: number; height: number } | undefined;
  try {
    for (const image of images) {
      // 仅 Qwen-Image-3.5 的结果下载错误不可重试（避免 GET 429 触发二次付费 POST）；其他模型保留既有行为。
      const bytes = await fetchResultImage(deps.fetch, image, !isQwenImage35Shape(job.input.model));
      if (signal?.aborted) throw new CancelledError();
      baseSize = await validateDownloadedImage(deps, job, image, bytes, baseSize);
      fetched.push({ bytes, layer: image.layer });
    }
  } catch (e) {
    if (!(e instanceof CancelledError)) onDownload?.({ ok: false, error: e });
    throw e;
  }
  onDownload?.({ ok: true, images: fetched.length });
  return fetched;
}

function layerDescription(layer: LayerMetadata | undefined): { name?: string; description?: string } {
  return { ...(layer?.name !== undefined ? { name: layer.name } : {}), ...(layer?.description !== undefined ? { description: layer.description } : {}) };
}

function layerToSave(image: FetchedImage, index: number): Parameters<typeof saveLayers>[3][number] {
  return {
    bytes: image.bytes,
    zIndex: image.layer?.z_index ?? index + 1,
    boundingBox: image.layer?.bounding_box ?? [],
    ...layerDescription(image.layer),
    ...(image.layer?.text_recognition === undefined ? {} : { textRecognition: image.layer.text_recognition }),
  };
}

async function saveResultLayers(deps: RunDeps, userRoot: string, job: WrittenJob, fetched: FetchedImage[]): Promise<LayerRecord[] | undefined> {
  const flashLayers = isFlashShape(job.input.model) && job.plan.layerDecomposition;
  let layers: LayerRecord[] | undefined;
  if (job.plan.layerDecomposition && (fetched.length > 1 || flashLayers)) {
    layers = await saveLayers(
      deps,
      userRoot,
      job.relDir,
      fetched.slice(1).map(layerToSave),
      flashLayers ? { base: { z_index: 0, ...layerDescription(fetched[0].layer) } } : undefined,
    );
  }
  return layers;
}

/** 调网关并存结果；视频模型走异步提交 / 轮询 / 流式下载 / 首帧封面提取，图片模型生成请求只发一次。 */
export async function executeJob(
  deps: RunDeps,
  args: {
    job: WrittenJob;
    userRoot: string;
    baseUrl: string;
    apiKey: string;
    sourcePrefix?: string;
    managedCredential?: boolean;
    expectedBaseUrl?: string;
    expectedCredentialRevision?: string;
    signal?: AbortSignal;
    /** 结果下载结束（日志用）；取消不回调。 */
    onDownload?: (result: { ok: true; images: number } | { ok: false; error: unknown }) => void;
    /** 视频异步执行回调（落盘 remote.json、轮询重试、封面降级告警等）。 */
    video?: VideoExecutionCallbacks;
  },
): Promise<RunResult> {
  const { job, signal } = args;
  if (isVideoModel(job.input.model)) {
    return executeVideoJob(deps, {
      job,
      model: job.input.model,
      userRoot: args.userRoot,
      baseUrl: args.baseUrl,
      apiKey: args.apiKey,
      sourcePrefix: args.sourcePrefix,
      managedCredential: args.managedCredential,
      expectedBaseUrl: args.expectedBaseUrl,
      expectedCredentialRevision: args.expectedCredentialRevision,
      signal,
      callbacks: { ...args.video, onDownload: args.onDownload ?? args.video?.onDownload },
    });
  }
  // 网关侧的计算停不下来；取消只是不再等待、不落结果。
  const { images } = await generate(
    {
      baseUrl: args.baseUrl,
      apiKey: args.apiKey,
      fetch: deps.fetch,
      sourcePrefix: args.sourcePrefix,
      managedCredential: args.managedCredential,
      ...(args.expectedBaseUrl ? { expectedBaseUrl: args.expectedBaseUrl } : {}),
      ...(args.expectedCredentialRevision ? { expectedCredentialRevision: args.expectedCredentialRevision } : {}),
    },
    job.input,
  );
  if (signal?.aborted) throw new CancelledError();
  const fetched = await downloadResults(deps, job, images, signal, args.onDownload);
  let saved: { file: string; path: string };
  let layers: LayerRecord[] | undefined;
  try {
    // 写底图作为最终成功图片；全部图层验证与保存先完成。
    layers = await saveResultLayers(deps, args.userRoot, job, fetched);
    saved = await saveResult(deps, args.userRoot, job.relDir, fetched[0].bytes);
  } catch (e) {
    throw new LocalError(`保存结果图失败：${errorText(e)}`);
  }
  return { taskId: job.taskNodeId, submittedTaskId: job.taskId, file: saved.file, path: saved.path, record: job.record, layers };
}
