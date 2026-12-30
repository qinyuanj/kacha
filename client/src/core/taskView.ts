// 生成任务视图：一个生成任务按当前画板、能力表与界面采集的事实，能不能运行、为什么、节点上显示什么。
// 生成任务节点与二次确认（buildConfirmItems）消费同一份，「节点标红 ≡ 运行被拦」由构造保证。
// 换模型绝不自动删线或改设置，只报告原因。
import { findTask, runCopies, type Board, type BoardEdge, type TaskNode } from "./board";
import { acceptsNegativePromptFor, findModel, isRetiredModel, isSupported, isVideoModel, layerDecompositionSupportedOf, layerMaxImagesRuleOf, LITE_RETIRED_HINT, maxReferencesOf, protocolShapeOf, sizeRuleOf, textRecognitionSupported, transparentRuleOf, transparentSizeError, workflowFor, type CapabilityTable, type LayerMaxImagesRule, type ModelCapability, type SizeRule, type VideoCapability, type WorkflowName } from "./capabilities";
import { videoModeLabel, videoModeOf, videoParamIssues } from "./video";
import { buildGenerationRequest, isFlashShape, isGptImageShape, isLayerSize, isRequestShapeImplemented, isSeedreamShape, LAYER_SIZES_TEXT, TEXT_TO_IMAGE_PATH } from "./gateway";
import { videoProtocols } from "./videoGateway";
import { chainedEdit, imageEdges, imageKey, imagePortSlots, imageSources, keyframeEdges, promptText, referencePolicy, workflowOf } from "./graph";
import { MAX_REGIONS } from "./overlay";
import { effectiveRegionRender, expandImageEdges, type PortSlot } from "./region";
import { planSend, promptLanguage, referenceProblemsOf, resolvePromptOptions, type ReferenceProblems, type SendPlan } from "./sendPlan";
import { availableModels, modelAvailabilityIssue, type Discovery, type SourceState } from "./settings";
import { isSourceEnabled, ownRecordValue, sourceDisabledReason, sourcePrefixOf, supportsRequestShape } from "./modelSources";
import { isAutoRatio, resolveSize, sizeTiersOf, unsupportedSizeText, type SizeSpec } from "./size";

/** 不可运行原因的种类（封闭）。 */
export type ReasonKind =
  | "positiveMissing"
  | "positiveEmpty"
  | "modelUnknown"
  | "modelRetired"
  | "modelUnshelved"
  | "modelNotFromGateway"
  | "sourceMissing"
  | "sourceDisabled"
  | "sourceKeyMissing"
  | "sourceDiscoveryPending"
  | "sourceDiscoveryFailed"
  | "sourceModelMissing"
  | "sourceProtocolIncompatible"
  | "requestShapeMissing"
  | "imageEditUnsupported"
  | "tooManyReferences"
  | "regionUnsupported"
  | "tooManyRegions"
  | "negativeUnsupported"
  | "sizeUnsupported"
  | "layerNeedsOneImage"
  | "layerUnsupported"
  /** 拆分图层的张数越出能力表该工作流的范围（#175）。 */
  | "layerMaxImagesRange"
  /** 打开了文字识别，但该模型的拆分场景没声明支持（#178）。 */
  | "layerTextRecognitionUnsupported"
  | "transparentUnsupported"
  | "transparentNeedsOneImage"
  | "transparentNoAlpha"
  | "transparentNeedsPng"
  | "referenceOutOfRange"
  | "sourceLayerInvalid"
  | "imageMissing"
  | "videoModeUnsupported"
  | "videoPortsConflict";

/** 未就绪 = 还没填完（节点不标红）；错误 = 其余（节点标红）。两类都阻止提交。 */
export type ReasonCategory = "notReady" | "error";

export interface UnrunnableReason {
  kind: ReasonKind;
  category: ReasonCategory;
  text: string;
}

/** 界面采集的事实；透明背景必须明确确认 alpha，其余未知按各项规则处理。 */
export interface TaskFacts {
  /** 图片文件缺失的参考图 / 结果节点 id。 */
  missingNodes: ReadonlySet<string>;
  /** 节点 id → 是否带透明通道；不在 Map 里 = 未知。 */
  alphaByNode: ReadonlyMap<string, boolean>;
  discovery: Discovery;
  /** 多来源设置快照（按前缀索引）；提供后可用性只按任务所选来源判断，绝不回落到旧 discovery 或其它来源。 */
  sources?: Readonly<Record<string, SourceState>>;
  /** 页面当前的并发上限：实际份数不超过它。 */
  concurrency: number;
}

/** 任务开关能不能打开；hint 为不能打开的简短说明，能打开时为空串。已打开的开关不受它约束（条件变坏保留 + 标红，绝不自动关）。 */
export interface ToggleAvailability {
  canEnable: boolean;
  hint: string;
}

/** 模型标签 4 态：正常 / 能力表里没有 / 已发现模型列表但网关没有 / 不在上架清单。 */
export type ModelLabelState = "ok" | "unknown" | "notFromGateway" | "unshelved";

export interface TaskView {
  /** 不可运行原因；空 = 可运行。节点标红只看 category 为 error 的。 */
  reasons: UnrunnableReason[];
  /** 黄色提示，不阻断。 */
  warnings: string[];
  /** 有线但提示词没引用的用户序号（从 1 起）。 */
  unreferenced: number[];
  model: { state: ModelLabelState; label: string };
  /** 最终发送的像素（与提交时同一换算）；发不出去或模型缺失时为 null。 */
  size: { width: number; height: number } | null;
  /** 手动的宽高比在当前模型 / 分辨率档下发不出去（档位本身在尺寸表内）。 */
  ratioUnsupported: boolean;
  toggles: { transparentBackground: ToggleAvailability; layerDecomposition: ToggleAvailability };
}

const NOT_READY: ReadonlySet<ReasonKind> = new Set(["positiveMissing", "positiveEmpty"]);

const reason = (kind: ReasonKind, text: string): UnrunnableReason => ({ kind, category: NOT_READY.has(kind) ? "notReady" : "error", text });

/** ADR 0005：上架由能力表 tier 决定；节点视图、首次提交、重新生成与生成变体共用这一判断与文案。 */
export function unshelvedModelReason(model: Pick<ModelCapability, "tier" | "display_name">): UnrunnableReason | null {
  return model.tier === null ? reason("modelUnshelved", `模型 ${model.display_name} 未上架`) : null;
}

/**
 * 提交前必须拦下的输入问题（#154）：与任务视图共用同一份判断与文案。
 * 界面标红说「参考图 4 张超出模型上限 3 张」，提交时也得说同一句话并真的不发请求；
 * 依赖界面采集事实（缺图、网关发现）的原因不在这里，缺图在读取参考图那一步失败。
 */
export function submissionBlockers(board: Board, table: CapabilityTable, taskId: string): UnrunnableReason[] {
  const task = findTask(board, taskId);
  const model = task ? findModel(table, task.model) : undefined;
  if (!task || !model) return [];
  const unshelved = unshelvedModelReason(model);
  const refs = imageRefProblems(board, table, taskId);
  return dedupe([...(unshelved ? [unshelved] : []), ...modelReasons(board, model, task), ...refs.issues.map((text) => reason("referenceOutOfRange", text))]);
}

export function taskView(board: Board, table: CapabilityTable, taskId: string, facts: TaskFacts): TaskView | null {
  const task = findTask(board, taskId);
  if (!task) return null;
  const model = findModel(table, task.model);
  const refs = imageRefProblems(board, table, taskId);
  const transparent = transparentBlock(board, model, taskId, facts);
  const layer = layerBlock(board, model, taskId);
  return {
    reasons: dedupe([
      ...inputReasons(board, table, task, model),
      ...taskModelReasons(board, table, task, model, facts),
      ...enabledToggleReasons(task, layer, transparent),
      ...refs.issues.map((text) => reason("referenceOutOfRange", text)),
      ...imageSourceReasons(board, taskId, facts),
    ]),
    warnings: [...refs.warnings, ...taskWarnings(board, task, model, facts.concurrency)],
    unreferenced: refs.unreferenced,
    model: facts.sources ? sourcedModelLabel(facts.sources, task.model, model) : modelLabel(table, facts.discovery, task.model),
    ...taskSizeView(board, task, model),
    toggles: {
      transparentBackground: { canEnable: transparent === null, hint: transparent?.hint ?? "" },
      layerDecomposition: { canEnable: model !== undefined && layer === null, hint: layer ?? "" },
    },
  };
}

/** 图层拆分参考图数的统一文案：一张时说是待拆分图，多张时说上限。 */
export function layerSplitReferenceText(max: number): string {
  return max === 1
    ? "图层拆分只接受 1 张待拆分图，不支持区域派生图"
    : `图层拆分最多 ${max} 张参考图`;
}

/** Flash 拆层不要求提示词，改按实际参考图数与图层尺寸校验。 */
function inputReasons(board: Board, table: CapabilityTable, task: TaskNode, model: ModelCapability | undefined): UnrunnableReason[] {
  const taskId = task.id;
  const flashLayers = isFlashShape(model) && task.layer_decomposition;
  // 张数取拆分声明（#176）：文案随表格里的 max 变化，一张时说清是待拆分图。
  const layerPolicy = flashLayers ? referencePolicy(board, table, taskId) : null;
  const layerMax = layerPolicy?.maxReferences ?? 1;
  return [
    ...(flashLayers ? [] : promptReasons(board, taskId)),
    ...(flashLayers && imagePortSlots(board, table, taskId).length !== layerMax
      ? [reason("layerNeedsOneImage", layerSplitReferenceText(layerMax))]
      : []),
    ...(flashLayers && !isLayerSize(task.layer_size ?? "auto") ? [reason("sizeUnsupported", `图层尺寸只支持 ${LAYER_SIZES_TEXT}`)] : []),
    ...layerCountReasons(board, model, task, flashLayers),
    ...layerOcrReasons(board, model, task, flashLayers),
  ];
}

/** 文字识别只在拆分场景声明支持的工作流上可用；换模型不自动关开关，只报告原因（#178）。 */
function layerOcrReasons(board: Board, model: ModelCapability | undefined, task: TaskNode, flashLayers: boolean): UnrunnableReason[] {
  if (!flashLayers || !model || !task.layer_text_recognition) return [];
  if (textRecognitionSupported(model, workflowOf(board, task.id))) return [];
  return [reason("layerTextRecognitionUnsupported", "该模型的图层拆分不支持文字识别")];
}

/** 该工作流没声明张数约束（5.0 Flash / Pro）时不检查，请求里也不会带这个字段。 */
function maxImagesInRange(rule: LayerMaxImagesRule, task: TaskNode): boolean {
  const value = task.layer_max_images ?? rule.default;
  return Number.isInteger(value) && value >= rule.min && value <= rule.max;
}

function layerCountReasons(board: Board, model: ModelCapability | undefined, task: TaskNode, flashLayers: boolean): UnrunnableReason[] {
  if (!flashLayers || !model) return [];
  const rule = layerMaxImagesRuleOf(model, workflowOf(board, task.id));
  if (!rule || maxImagesInRange(rule, task)) return [];
  return [reason("layerMaxImagesRange", `图层数量必须在 ${rule.min}–${rule.max} 之间`)];
}

function taskModelReasons(board: Board, table: CapabilityTable, task: TaskNode, model: ModelCapability | undefined, facts: TaskFacts): UnrunnableReason[] {
  if (isRetiredModel(task.model)) return [reason("modelRetired", LITE_RETIRED_HINT)];
  if (!model) return [reason("modelUnknown", `模型 ${task.model} 不在能力表内`)];
  return [...(facts.sources ? sourceAvailabilityReasons(task, model, facts.sources) : availabilityReasons(table, facts.discovery, model)), ...modelReasons(board, model, task)];
}

function layerBlock(board: Board, model: ModelCapability | undefined, taskId: string): string | null {
  return model && !layerDecompositionSupportedOf(model, workflowOf(board, taskId)) ? "模型不支持拆分图层" : null;
}

function enabledToggleReasons(task: TaskNode, layer: string | null, transparent: ReturnType<typeof transparentBlock>): UnrunnableReason[] {
  return [
    ...(task.layer_decomposition && layer ? [reason("layerUnsupported", layer)] : []),
    ...(task.transparent_background && transparent ? [reason(transparent.kind, transparent.text)] : []),
  ];
}

/** 缺图文案：任务视图标红与提交前读取共用一份。 */
export const missingImageText = (index: number, label: string, portLabel?: string): string =>
  `${portLabel ?? `图${index + 1}`} 图片缺失：${label}`;

function imageSourceReasons(board: Board, taskId: string, facts: TaskFacts): UnrunnableReason[] {
  return imageSources(board, taskId, "").flatMap((src, i) => {
    if (src.absPath === null) return [reason("sourceLayerInvalid", `${src.portLabel} 来源图层无效：${src.label}`)];
    // 缺图按来源分键：图层线只看自己那层，底图线只看底图，互不株连。
    const key = imageKey(src.nodeId, src.sourceLayer);
    return facts.missingNodes.has(key) ? [reason("imageMissing", missingImageText(i, src.label, src.portLabel))] : [];
  });
}

/**
 * 链式编辑改用透明背景（#177）：用户显式选择优先，链式默认的不透明背景在这一轮被就地打断，
 * 只提示后果，不悄悄地改回去。
 */
export const CHAIN_TRANSPARENT_WARNING = "本轮改用透明背景，已打断链式编辑的不透明默认值；本轮之后的一致性可能下降";

function taskWarnings(board: Board, task: TaskNode, model: ModelCapability | undefined, concurrency: number): string[] {
  const taskId = task.id;
  const edgeCount = imageEdges(board, taskId).length;
  const englishUnverified =
    !!model && !isVideoModel(model) && edgeCount > 0 && promptLanguage(promptText(board, taskId, "positive")) === "en" && model.reference_phrasing.en_verified === "untested";
  const copies = runCopies(task, concurrency);
  const chainedOpaque = resolvePromptOptions(task.prompt_options).chained_opaque_background;
  return [
    ...(englishUnverified ? ["该模型英文序号未验证"] : []),
    ...(copies.actual < copies.set ? [`份数 ${copies.set}，本次按 ${copies.actual}`] : []),
    ...(task.transparent_background && chainedEdit(board, taskId) && chainedOpaque ? [CHAIN_TRANSPARENT_WARNING] : []),
  ];
}

function taskSizeView(board: Board, task: TaskNode, model: ModelCapability | undefined): Pick<TaskView, "size" | "ratioUnsupported"> {
  if (isVideoModel(model)) return { size: null, ratioUnsupported: false };
  const taskId = task.id;
  const flashLayers = isFlashShape(model) && task.layer_decomposition;
  const rule = model ? sizeRuleOf(model, workflowOf(board, taskId)) : undefined;
  const size = !flashLayers && rule ? resolveSize(rule, task.size_spec) : null;
  return { size, ratioUnsupported: manualRatioUnsupported(rule, task.size_spec, size) };
}

function manualRatioUnsupported(rule: SizeRule | undefined, spec: SizeSpec, size: TaskView["size"]): boolean {
  const { tier, ratio } = spec;
  return !!rule && !isAutoRatio(spec) && tier !== null && sizeTiersOf(rule).includes(tier) && ratio !== null && size === null;
}

function modelLabel(table: CapabilityTable, discovery: Discovery, modelId: string): TaskView["model"] {
  if (isRetiredModel(modelId)) return { state: "unknown", label: "Lite（已停用，请切换到 Flash）" };
  const model = findModel(table, modelId);
  if (!model) return { state: "unknown", label: `${modelId}（未知模型）` };
  // 还没发现过时保留画板里已有的模型身份；静态清单只是本地能力事实，不冒充网关发现成功。
  if (discovery.source === "none" && !discovery.failed && model.tier !== null) return { state: "ok", label: model.display_name };
  if (availableModels(table, discovery).some((m) => m.model_id === modelId)) return { state: "ok", label: model.display_name };
  return model.tier !== null ? { state: "notFromGateway", label: `${model.display_name}（网关未提供）` } : { state: "unshelved", label: `${model.display_name}（未上架）` };
}

/**
 * 透明背景按展开后的实际参考图数、所选文件的 alpha 与输出格式校验，开关和不可运行原因共用规则。
 * 透明通道未知时阻止启用；模型缺失时由「不在能力表内」拦。
 */
function transparentAlphaBlock(alpha: boolean | undefined): { kind: ReasonKind; text: string; hint: string } | null {
  if (alpha === true) return null;
  if (alpha === false) return { kind: "transparentNoAlpha", text: "该图不带透明通道", hint: "该图不带透明通道" };
  return { kind: "transparentNoAlpha", text: "参考图透明通道尚未确认", hint: "透明通道尚未确认" };
}

function transparentBlock(board: Board, model: ModelCapability | undefined, taskId: string, facts: TaskFacts): { kind: ReasonKind; text: string; hint: string } | null {
  if (!model) return null;
  if (!isSupported(model.transparent_background)) return { kind: "transparentUnsupported", text: "模型不支持透明背景", hint: "模型不支持透明背景" };
  const edges = imageEdges(board, taskId);
  const count = expandImageEdges(edges, model).length;
  const workflow = workflowFor(count);
  const task = findTask(board, taskId)!;
  if (transparentRuleOf(model, workflow) === "unsupported") {
    const text = "当前工作流不支持透明背景";
    return { kind: "transparentUnsupported", text, hint: text };
  }
  const outputBlock = transparentOutputBlock(model, task, workflow);
  // 原生 RGBA 的工作流（#182：Seedream 5.5 文生图）只要求 PNG 输出与透明尺寸上限，不要参考图、不查 alpha。
  if (transparentRuleOf(model, workflow) === "native") return outputBlock;
  if (count !== 1) {
    const text = isFlashShape(model) ? "需要恰好一张实际参考图" : "需要恰好一条图片线";
    return { kind: "transparentNeedsOneImage", text: `透明背景${text}`, hint: text };
  }
  if (outputBlock) return outputBlock;
  const edge = edges[0];
  const alpha = facts.alphaByNode.get(imageKey(edge.from[0], edge.source_layer));
  return transparentAlphaBlock(alpha);
}

function transparentSizeBlock(model: ModelCapability, workflow: WorkflowName, task: TaskNode): { kind: ReasonKind; text: string; hint: string } | null {
  const text = transparentSizeError(model, workflow, resolveSize(sizeRuleOf(model, workflow), task.size_spec));
  return text ? { kind: "transparentUnsupported", text, hint: text } : null;
}

function transparentOutputBlock(model: ModelCapability, task: TaskNode, workflow: WorkflowName): { kind: ReasonKind; text: string; hint: string } | null {
  return transparentNeedsPng(model, task, workflow) ?? transparentSizeBlock(model, workflow, task);
}

/** 透明背景输出必须为 PNG：Seedream 全系与原生 RGBA 形态都只出 PNG，其余形态沿用既有行为。 */
function transparentNeedsPng(model: ModelCapability, task: TaskNode, workflow: WorkflowName): { kind: ReasonKind; text: string; hint: string } | null {
  const gpt = isGptImageShape(model);
  const pngOnly = isSeedreamShape(model) || transparentRuleOf(model, workflow) === "native";
  const format = task.output_options?.output_format;
  if (!pngOnly || format === undefined || format === "png" || (gpt && format === "webp")) return null;
  const text = gpt ? "透明背景输出必须为 PNG 或 WebP" : "透明背景输出必须为 PNG";
  return { kind: "transparentNeedsPng", text, hint: text };
}

/** 按画板当前内容的发送计划；模型不在能力表内时没有发送计划。 */
export function sendPlanOf(board: Board, table: CapabilityTable, taskId: string): SendPlan | null {
  const task = findTask(board, taskId);
  const model = task && findModel(table, task.model);
  if (!model) return null;
  const positive = promptText(board, taskId, "positive");
  const negative = promptText(board, taskId, "negative");
  if (isVideoModel(model)) {
    const videoMode = videoModeOf(task, model)!;
    const slots = videoMode === "multi_reference" ? imagePortSlots(board, table, taskId) : [];
    return planSend(model, slots, positive, negative, { videoMode, keyframeCount: keyframeEdges(board, taskId).length });
  }
  const plan = planSend(model, imagePortSlots(board, table, taskId), positive, negative, {
    chained: chainedEdit(board, taskId),
    promptOptions: task.prompt_options,
  });
  return isFlashShape(model) && task.layer_decomposition && !positive.trim() && !negative.trim() ? { ...plan, text: "" } : plan;
}

/** 实际请求体预览（除 image base64 外与 buildGenerationRequest 完全同源）。 */
export interface RequestPreview {
  path: string;
  body: Record<string, unknown> | null;
  error: string | null;
}

function slotImageLabel(board: Board, slot: PortSlot): string {
  if (slot.kind === "overlay") return `图${slot.port}（图${slot.userPort} 的叠加图）`;
  const src = board.nodes.find((n) => n.id === slot.edge.from[0]);
  if (src?.type === "reference") return `图${slot.port}（${src.display_name}）`;
  if (src?.type === "result") {
    const layer = slot.edge.source_layer !== null ? ` 图层${slot.edge.source_layer}` : "";
    return `图${slot.port}（${src.file}${layer}）`;
  }
  return `图${slot.port}（?）`;
}

function previewSize(board: Board, model: ModelCapability, task: TaskNode): { width: number; height: number } | null {
  if (isFlashShape(model) && task.layer_decomposition) return { width: 1024, height: 1024 };
  return resolveSize(sizeRuleOf(model, workflowOf(board, task.id)), task.size_spec);
}

function buildPreviewBody(
  board: Board,
  model: ModelCapability,
  task: TaskNode,
  send: SendPlan,
  size: { width: number; height: number },
  slots: PortSlot[],
): RequestPreview {
  // 同步预览只用 1 字节 placeholder 代替已拟合引用；真实发送链必须先经拟合与严格解码。
  const placeholder = { mediaType: "image/png", bytes: new Uint8Array([0]), ...(task.transparent_background ? { hasAlpha: true } : {}) };
  try {
    const req = buildGenerationRequest({
      model,
      text: send.text,
      nativeNegativePrompt: send.nativeNegativePrompt,
      size,
      references: slots.map(() => placeholder),
      transparentBackground: task.transparent_background,
      chainedEdit: chainedEdit(board, task.id),
      chainedOpaqueBackground: resolvePromptOptions(task.prompt_options).chained_opaque_background,
      outputOptions: task.output_options,
      optimizePromptMode: task.optimize_prompt_mode,
      layerDecomposition: task.layer_decomposition,
      layerSize: task.layer_size,
      layerMaxImages: task.layer_max_images,
      textRecognition: task.layer_text_recognition,
    });
    const labels = slots.map((s) => slotImageLabel(board, s));
    return { path: req.path, body: labels.length ? { ...req.body, image: labels } : req.body, error: null };
  } catch (e) {
    return { path: TEXT_TO_IMAGE_PATH, body: null, error: e instanceof Error ? e.message : String(e) };
  }
}

/** 按与提交完全相同的发送计划与请求构造逻辑生成实际请求体预览；image 字段替换为可读占位。 */
export function requestPreviewOf(board: Board, table: CapabilityTable, taskId: string): RequestPreview | null {
  const task = findTask(board, taskId);
  const model = task && findModel(table, task.model);
  if (!task || !model || isVideoModel(model)) return null;
  const send = sendPlanOf(board, table, taskId);
  if (!send) return null;
  const size = previewSize(board, model, task);
  if (!size) return { path: TEXT_TO_IMAGE_PATH, body: null, error: "当前尺寸不在模型范围内，无法构造请求体" };
  return buildPreviewBody(board, model, task, send, size, imagePortSlots(board, table, taskId));
}

/** 「图N」「区域N」的引用越界与未引用，取自发送计划；没有发送计划（模型缺失）时按无固定句算。 */
function imageRefProblems(board: Board, table: CapabilityTable, taskId: string): ReferenceProblems {
  const plan = sendPlanOf(board, table, taskId);
  return plan ? plan.referenceProblems : referenceProblemsOf(undefined, imagePortSlots(board, table, taskId), promptText(board, taskId, "positive"));
}

/** 同一种类、同一文案只留一条。 */
function dedupe(reasons: UnrunnableReason[]): UnrunnableReason[] {
  const seen = new Set<string>();
  return reasons.filter((r) => {
    const key = `${r.kind}\u0000${r.text}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function hasEdge(board: Board, taskId: string, port: string): boolean {
  return board.edges.some((e) => e.to[0] === taskId && e.to[1] === port);
}

function promptReasons(board: Board, taskId: string): UnrunnableReason[] {
  if (!hasEdge(board, taskId, "positive")) return [reason("positiveMissing", "正向提示词未连接")];
  return promptText(board, taskId, "positive").trim() ? [] : [reason("positiveEmpty", "正向提示词为空")];
}

/** 模型能不能用：上架、网关是否提供（已发现模型列表时）、请求形态是否已接入。 */
function availabilityReasons(table: CapabilityTable, discovery: Discovery, model: ModelCapability): UnrunnableReason[] {
  const out: UnrunnableReason[] = [];
  const unshelved = unshelvedModelReason(model);
  if (unshelved) out.push(unshelved);
  const unavailable = modelAvailabilityIssue(table, discovery, model.model_id);
  if (unavailable) out.push(reason("modelNotFromGateway", unavailable));
  if (!isRequestShapeImplemented(model) && !videoProtocols.has(protocolShapeOf(model))) {
    out.push(reason("requestShapeMissing", `模型 ${model.display_name} 的请求形态尚未接入`));
  }
  return out;
}

function sourceDiscoveryIssue(prefix: string, model: ModelCapability, state: SourceState): UnrunnableReason | null {
  if (state.discovery.source === "none") {
    return state.discovery.failed
      ? reason("sourceDiscoveryFailed", `来源 ${prefix} 模型发现失败`)
      : reason("sourceDiscoveryPending", `来源 ${prefix} 尚未取得模型列表`);
  }
  if (!state.discovery.ids.includes(model.model_id)) {
    return reason("sourceModelMissing", `${prefix} 未提供模型 ${model.display_name}`);
  }
  return null;
}

/** 来源密钥、发现/同址缓存与协议的统一事实判断；任务视图与运行器付费提交共用。 */
export function sourceStateReasons(prefix: string, model: ModelCapability, state: SourceState): UnrunnableReason[] {
  const out: UnrunnableReason[] = [];
  if (!isSourceEnabled(state.source)) out.push(reason("sourceDisabled", sourceDisabledReason(prefix)));
  if (!state.keyConfigured) out.push(reason("sourceKeyMissing", `${prefix} 未配置 API 密钥`));
  const discovery = sourceDiscoveryIssue(prefix, model, state);
  if (discovery) out.push(discovery);
  if (!supportsRequestShape(state.source, protocolShapeOf(model))) {
    out.push(reason("sourceProtocolIncompatible", `来源 ${prefix} 的协议不支持该模型请求形态`));
  }
  return out;
}

/** 多来源任务：只读任务所选来源的密钥 / 发现 / 协议事实，问题按来源给出，绝不自动换源。 */
function sourceAvailabilityReasons(task: TaskNode, model: ModelCapability, sources: Readonly<Record<string, SourceState>>): UnrunnableReason[] {
  const out: UnrunnableReason[] = [];
  const unshelved = unshelvedModelReason(model);
  if (unshelved) out.push(unshelved);
  const prefix = sourcePrefixOf(task.model);
  const state = ownRecordValue(sources, prefix);
  if (!state) out.push(reason("sourceMissing", `模型来源 ${prefix} 已不存在`));
  else out.push(...sourceStateReasons(prefix, model, state));
  if (!isRequestShapeImplemented(model) && !videoProtocols.has(protocolShapeOf(model))) {
    out.push(reason("requestShapeMissing", `模型 ${model.display_name} 的请求形态尚未接入`));
  }
  return out;
}

/** 带来源的模型标签：正常时保留能力显示名并标出来源，异常时与原因同样落到非 ok 状态。 */
function sourceUnavailableLabel(model: ModelCapability, prefix: string, state: SourceState | undefined): string | null {
  if (!state) return `${model.display_name} · ${prefix}（来源不可用）`;
  if (!isSourceEnabled(state.source)) return `${model.display_name} · ${prefix}（来源已停用）`;
  if (!state.keyConfigured) return `${model.display_name} · ${prefix}（未配置密钥）`;
  if (state.discovery.source === "none") {
    return state.discovery.failed
      ? `${model.display_name} · ${prefix}（模型发现失败）`
      : `${model.display_name} · ${prefix}（模型列表尚未就绪）`;
  }
  if (!state.discovery.ids.includes(model.model_id)) return `${model.display_name} · ${prefix}（来源未提供）`;
  if (!supportsRequestShape(state.source, protocolShapeOf(model))) return `${model.display_name} · ${prefix}（协议不兼容）`;
  return null;
}

function parsePrefixForLabel(modelId: string): { prefix: string } | { invalid: TaskView["model"] } {
  try {
    return { prefix: sourcePrefixOf(modelId) };
  } catch {
    // 旧画板与手改文件可能留下不可解析的来源模型标识；仅让该任务显示未知，不拖垮整个任务视图。
    return { invalid: { state: "unknown", label: `${modelId || "（空模型标识）"}（模型标识无效）` } };
  }
}

function sourcedModelLabel(sources: Readonly<Record<string, SourceState>>, modelId: string, model: ModelCapability | undefined): TaskView["model"] {
  const parsed = parsePrefixForLabel(modelId);
  if ("invalid" in parsed) return parsed.invalid;
  const { prefix } = parsed;
  const state = ownRecordValue(sources, prefix);
  const retired = isRetiredModel(modelId);
  // 已知来源停用优先于能力表缺失/退役/下架：无论模型是否仍可查，历史任务都必须明确显示来源已停用。
  if (state && !isSourceEnabled(state.source)) {
    if (retired) return { state: "unknown", label: `Lite（已停用，请切换到 Flash）· ${prefix}（来源已停用）` };
    if (!model) return { state: "unknown", label: `${modelId}（未知模型）· ${prefix}（来源已停用）` };
    return { state: "notFromGateway", label: `${model.display_name} · ${prefix}（来源已停用）` };
  }
  if (retired) return { state: "unknown", label: `Lite（已停用，请切换到 Flash）· ${prefix}` };
  if (!model) return { state: "unknown", label: `${modelId}（未知模型）` };
  if (model.tier === null) return { state: "unshelved", label: `${model.display_name} · ${prefix}（未上架）` };
  const unavailable = sourceUnavailableLabel(model, prefix, state);
  return unavailable === null
    ? { state: "ok", label: `${model.display_name} · ${prefix}` }
    : { state: "notFromGateway", label: unavailable };
}

function videoPortConflictReasons(mode: "keyframe" | "multi_reference", kfCount: number, refCount: number): UnrunnableReason[] {
  if (kfCount > 0 && refCount > 0) return [reason("videoPortsConflict", "首尾帧与多参考端口互斥，不能同时连接")];
  if (mode === "keyframe" && refCount > 0) return [reason("videoPortsConflict", "当前为首尾帧模式，请先断开不兼容的多参考图连线")];
  if (mode === "multi_reference" && kfCount > 0) return [reason("videoPortsConflict", "当前为多参考模式，请先断开不兼容的首尾帧连线")];
  return [];
}

function videoModelReasons(board: Board, model: ModelCapability & { video: VideoCapability }, task: TaskNode): UnrunnableReason[] {
  const mode = videoModeOf(task, model)!;
  const kfEdges = keyframeEdges(board, task.id);
  const refEdges = imageEdges(board, task.id);
  const max = model.video.max_references;
  const out: UnrunnableReason[] = [];
  if (!model.video.workflows.includes(mode)) {
    out.push(reason("videoModeUnsupported", `模型不支持${videoModeLabel(mode)}模式`));
  }
  out.push(...videoPortConflictReasons(mode, kfEdges.length, refEdges.length));
  if (mode === "multi_reference" && refEdges.length > max) {
    out.push(reason("tooManyReferences", `参考图 ${refEdges.length} 张超出模型上限 ${max} 张`));
  }
  out.push(...regionReasons([...kfEdges, ...refEdges], model));
  for (const text of videoParamIssues(model.video, task.video)) out.push(reason("sizeUnsupported", text));
  return out;
}

/** 按能力表判断的原因：参考图名额、区域、负向、尺寸（视频模型改按视频能力表校验）。 */
function modelReasons(board: Board, model: ModelCapability, task: TaskNode): UnrunnableReason[] {
  if (isVideoModel(model)) return videoModelReasons(board, model, task);
  const edges = imageEdges(board, task.id);
  const workflow = workflowOf(board, task.id);
  return [
    ...(keyframeEdges(board, task.id).length > 0 ? [reason("videoPortsConflict", "当前模型不支持首尾帧端口，请先断开首尾帧连线")] : []),
    ...referenceCountReasons(edges, model),
    ...regionReasons(edges, model),
    ...(hasEdge(board, task.id, "negative") && !acceptsNegativePromptFor(model, workflow) ? [reason("negativeUnsupported", "模型不支持负向提示词")] : []),
    ...generationSizeReasons(model, task, sizeRuleOf(model, workflow)),
  ];
}

function referenceCountReasons(edges: BoardEdge[], model: ModelCapability): UnrunnableReason[] {
  const max = maxReferencesOf(model, "image_edit");
  const expanded = expandImageEdges(edges, model).length;
  if (edges.length > 0 && max === 0) return [reason("imageEditUnsupported", "模型不支持图片编辑")];
  return expanded > max ? [reason("tooManyReferences", `参考图 ${expanded} 张超出模型上限 ${max} 张`)] : [];
}

function regionReasons(edges: BoardEdge[], model: ModelCapability): UnrunnableReason[] {
  const out: UnrunnableReason[] = [];
  const render = effectiveRegionRender(model);
  const regions = edges.reduce((n, e) => n + (e.region?.rects.length ?? 0), 0);
  if (render === null && regions > 0) out.push(reason("regionUnsupported", "模型不支持框选修改区域"));
  if (render !== null && regions > MAX_REGIONS) out.push(reason("tooManyRegions", `框选了 ${regions} 个区域，最多 ${MAX_REGIONS} 个`));
  return out;
}

function generationSizeReasons(model: ModelCapability, task: TaskNode, rule: SizeRule): UnrunnableReason[] {
  if (!(isFlashShape(model) && task.layer_decomposition) && resolveSize(rule, task.size_spec) === null) {
    return [reason("sizeUnsupported", unsupportedSizeText(rule, task.size_spec))];
  }
  return [];
}
