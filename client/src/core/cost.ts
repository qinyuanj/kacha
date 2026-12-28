// 生成任务运行前成本预估：能力表结构化 pricing → 节点实时价格、说明浮层规则与二次确认汇总。
import { findTask, runCopies, type Board, type TaskNode, type VideoDuration } from "./board";
import {
  findModel,
  isSupported,
  isVideoModel,
  layerMaxImagesRuleOf,
  type CapabilityTable,
  type ImageModelPricing,
  type ImagePricingTier,
  type ModelCapability,
  type SizeRule,
  type VideoCapability,
  type VideoModelPricing,
  type VideoResolution,
  type WorkflowName,
} from "./capabilities";
import { isFlashShape, isGptImageShape, type LayerSize } from "./gateway";
import { imagePortSlots, workflowOf } from "./graph";
import { resolveSize } from "./size";
import { defaultVideoParams } from "./video";

/** 高消耗警示阈值（人民币元）：单任务预估上限达到 ¥10.00 起给出醒目提示。 */
export const HIGH_COST_CNY = 10;

export function roundCny(amount: number): number {
  return Math.round((amount + Number.EPSILON) * 100) / 100;
}

export function formatCny(amount: number): string {
  return `¥${roundCny(amount).toFixed(2)}`;
}

export function formatCnyRange(minCny: number, maxCny: number, approxSingle = true): string {
  const lo = roundCny(minCny);
  const hi = roundCny(maxCny);
  if (Math.abs(hi - lo) < 0.005) return `${approxSingle ? "≈ " : ""}${formatCny(lo)}`;
  return `${formatCny(lo)}–${formatCny(hi)}`;
}

function tierDisplayLabel(tier: ImagePricingTier): string {
  if (tier.label) return `${tier.label} ${formatCny(tier.per_image)}/张`;
  if (tier.max_pixels !== null) return `≤${tier.max_pixels}px ${formatCny(tier.per_image)}/张`;
  return `${formatCny(tier.per_image)}/张`;
}

function imagePricingLines(model: ModelCapability, pricing: ImageModelPricing): string[] {
  const outputLine =
    pricing.output_tiers.length === 1
      ? `单张生成：${formatCny(pricing.output_tiers[0].per_image)}/张`
      : `单张生成：${pricing.output_tiers.map(tierDisplayLabel).join(" · ")}`;
  const inputLine =
    pricing.input_per_image > 0
      ? `参考图输入：+${formatCny(pricing.input_per_image)}/张（含叠加图）`
      : "参考图输入：免费";
  const lines = [outputLine, inputLine];
  if (isSupported(model.workflows.image_edit.layer_decomposition) || isSupported(model.workflows.text_to_image.layer_decomposition)) {
    lines.push("图层拆分：按实拆张数（底图 + 图层）逐张计费");
  }
  return lines;
}

function videoPricingLines(model: ModelCapability, pricing: VideoModelPricing): string[] {
  const order = model.video?.resolutions ?? (Object.keys(pricing.per_second) as VideoResolution[]);
  const parts = order.flatMap((res) => {
    const rate = pricing.per_second[res];
    return typeof rate === "number" ? [`${res} ${formatCny(rate)}/秒`] : [];
  });
  return parts.length > 0 ? [`视频生成：${parts.join(" · ")}`] : [];
}

/** GPT Image 2.6 的官方美元 token 价目提示：不计入人民币按张预估，只用于帮助用户理解来源账单。 */
export const GPT_IMAGE_TOKEN_PRICING_LINES: readonly string[] = [
  "OpenAI 官方按 token 以美元计费：文本输入 $5 / 百万 token，缓存输入 $1.25 / 百万 token，图像输入 $8 / 百万 token，输出 $30 / 百万 token",
  "不提供人民币按张预估；实际费用受输入、缓存、输出 token 数与来源加价影响，以所用来源账单为准",
];

/** 模型说明浮层的计费规则条目；未配置 pricing 的 GPT Image 2.6 返回官方美元 token 单价提示，其余无计费模型返回空数组。 */
export function modelPricingLines(model: ModelCapability): string[] {
  if (!model.pricing) return isGptImageShape(model) ? [...GPT_IMAGE_TOKEN_PRICING_LINES] : [];
  return model.pricing.kind === "video" ? videoPricingLines(model, model.pricing) : imagePricingLines(model, model.pricing);
}

/**
 * 模型选择浮层行内的紧凑参考价摘要：复用能力表的结构化 pricing 与人民币展示函数。
 * 无人民币按张/按秒预估时如实说明；美元 token 模型不生成任何人民币数字。
 */
export function modelPriceSummary(model: ModelCapability): string {
  const noEstimate = "暂无人民币预估";
  const pricing = model.pricing;
  if (!pricing) return isGptImageShape(model) ? "按美元 token 计费 · 无人民币预估" : noEstimate;
  if (pricing.kind === "video") {
    const order = model.video?.resolutions ?? (Object.keys(pricing.per_second) as VideoResolution[]);
    const rates = order.flatMap((resolution) => {
      const rate = pricing.per_second[resolution];
      return typeof rate === "number" ? [rate] : [];
    });
    if (rates.length === 0) return noEstimate;
    return `参考价 ${formatCnyRange(Math.min(...rates), Math.max(...rates), false)}/秒`;
  }
  const rates = pricing.output_tiers.map((tier) => tier.per_image);
  if (rates.length === 0) return noEstimate;
  return `参考价 ${formatCnyRange(Math.min(...rates), Math.max(...rates), false)}/张`;
}

export interface VideoSpeedCostCompare {
  multiplierLabel: string | null;
  baseRateLabel: string | null;
  fastRateLabel: string | null;
}

const EMPTY_SPEED_COMPARE: VideoSpeedCostCompare = { multiplierLabel: null, baseRateLabel: null, fastRateLabel: null };

/** 视频「标准 / 极速」配对在当前分辨率档下的单价倍率与每秒价格对比。 */
export function videoSpeedCostCompare(
  base: ModelCapability,
  fast: ModelCapability,
  resolution: string | undefined,
): VideoSpeedCostCompare {
  if (base.pricing?.kind !== "video" || fast.pricing?.kind !== "video") return EMPTY_SPEED_COMPARE;
  const res = (resolution ?? base.video?.default_resolution) as VideoResolution | undefined;
  const baseRate = res ? base.pricing.per_second[res] : undefined;
  const fastRate = res ? fast.pricing.per_second[res] : undefined;
  if (typeof baseRate !== "number" || typeof fastRate !== "number" || baseRate <= 0) return EMPTY_SPEED_COMPARE;
  const ratio = Math.round((fastRate / baseRate) * 100) / 100;
  return {
    multiplierLabel: ratio !== 1 ? `${Number(ratio.toFixed(2))}×` : null,
    baseRateLabel: `${formatCny(baseRate)}/秒`,
    fastRateLabel: `${formatCny(fastRate)}/秒`,
  };
}

export interface TaskCostEstimate {
  minCny: number;
  maxCny: number;
  singleMinCny: number;
  singleMaxCny: number;
  isRange: boolean;
  isHighCost: boolean;
  /** 是否为远端网关不支持中途取消扣费的视频任务（由能力表 video.supports_remote_cancel 决定）。 */
  nonCancellableVideo: boolean;
  copiesSet: number;
  copiesActual: number;
  buttonText: string;
  nodeMeta: string | null;
  formula: string;
}

function buildNodeMeta(
  isHighCost: boolean,
  copiesActual: number,
  singleMin: number,
  singleMax: number,
  layerRange: [number, number] | null,
): string | null {
  if (isHighCost) return copiesActual > 1 ? `高消耗 · ${copiesActual}份` : "高消耗";
  if (layerRange) {
    const base = `实拆 ${layerRange[0]}–${layerRange[1]} 张`;
    return copiesActual > 1 ? `${base} × ${copiesActual}` : base;
  }
  if (copiesActual > 1) return `单份 ${formatCnyRange(singleMin, singleMax, false)} × ${copiesActual}`;
  return null;
}

function buildEstimate(input: {
  singleMin: number;
  singleMax: number;
  copiesSet: number;
  copiesActual: number;
  nonCancellableVideo: boolean;
  layerRange: [number, number] | null;
  formula: string;
}): TaskCostEstimate {
  const singleMinCny = roundCny(input.singleMin);
  const singleMaxCny = roundCny(input.singleMax);
  const minCny = roundCny(input.singleMin * input.copiesActual);
  const maxCny = roundCny(input.singleMax * input.copiesActual);
  const isRange = Math.abs(maxCny - minCny) >= 0.005;
  const isHighCost = maxCny >= HIGH_COST_CNY;
  return {
    minCny,
    maxCny,
    singleMinCny,
    singleMaxCny,
    isRange,
    isHighCost,
    nonCancellableVideo: input.nonCancellableVideo,
    copiesSet: input.copiesSet,
    copiesActual: input.copiesActual,
    buttonText: formatCnyRange(minCny, maxCny, true),
    nodeMeta: buildNodeMeta(isHighCost, input.copiesActual, singleMinCny, singleMaxCny, input.layerRange),
    formula: input.formula,
  };
}

function resolveVideoSeconds(duration: VideoDuration, rule: VideoCapability["duration"]): [number, number] | null {
  if (duration === "auto") return [rule.min, rule.max];
  if (typeof duration === "number" && Number.isFinite(duration) && duration > 0) return [duration, duration];
  return null;
}

function estimateVideoCost(
  task: TaskNode,
  video: VideoCapability,
  pricing: VideoModelPricing,
  copies: { set: number; actual: number },
): TaskCostEstimate | null {
  const params = task.video ?? defaultVideoParams(video);
  const rate = pricing.per_second[params.resolution as VideoResolution];
  const secRange = resolveVideoSeconds(params.duration, video.duration);
  if (typeof rate !== "number" || !secRange) return null;
  const [minSec, maxSec] = secRange;
  const singleMin = rate * minSec;
  const singleMax = rate * maxSec;
  const durText = minSec === maxSec ? `${minSec}秒` : `${minSec}–${maxSec}秒`;
  const copiesText = copies.actual > 1 ? ` × ${copies.actual}份` : "";
  const totalText = formatCnyRange(singleMin * copies.actual, singleMax * copies.actual, false);
  const formula = `${params.resolution} ${formatCny(rate)}/秒 × ${durText}${copiesText} = ${totalText}`;
  const nonCancellableVideo = !isSupported(video.supports_remote_cancel);
  return buildEstimate({
    singleMin,
    singleMax,
    copiesSet: copies.set,
    copiesActual: copies.actual,
    nonCancellableVideo,
    layerRange: null,
    formula,
  });
}

function tierForPixels(tiers: readonly ImagePricingTier[], pixels: number): ImagePricingTier {
  return tiers.find((t) => t.max_pixels === null || pixels <= t.max_pixels) ?? tiers[tiers.length - 1];
}

function layerMaxRate(tiers: readonly ImagePricingTier[], sizeRule: SizeRule, layerSize: LayerSize | undefined): number {
  if (!layerSize || layerSize === "auto") return tiers[tiers.length - 1].per_image;
  const ratios = Object.values(sizeRule.tiers[layerSize] ?? {});
  if (ratios.length === 0) return tiers[tiers.length - 1].per_image;
  const maxPixels = Math.max(...ratios.map(([w, h]) => w * h));
  return tierForPixels(tiers, maxPixels).per_image;
}

function resolveLayerImageRange(task: TaskNode, model: ModelCapability, workflow: WorkflowName, pricing: ImageModelPricing): [number, number] {
  const rule = layerMaxImagesRuleOf(model, workflow);
  if (!rule) return [2, pricing.layer_split_max_images ?? 17];
  const target = Math.min(rule.max, Math.max(rule.min, Math.trunc(task.layer_max_images ?? rule.default)));
  return [rule.min, target];
}

function formatLayerFormula(
  sentImages: number,
  inputRate: number,
  layerRange: [number, number],
  minRate: number,
  maxRate: number,
  copiesActual: number,
  totalText: string,
): string {
  const rateText = Math.abs(maxRate - minRate) < 0.005 ? formatCny(minRate) : `${formatCny(minRate)}–${formatCny(maxRate)}`;
  const inputPart = sentImages > 0 && inputRate > 0 ? `输入 ${sentImages}×${formatCny(inputRate)} + ` : "";
  const singleExpr = `${inputPart}实拆 ${layerRange[0]}–${layerRange[1]}张 × ${rateText}/张`;
  return copiesActual > 1 ? `(${singleExpr}) × ${copiesActual}份 = ${totalText}` : `${singleExpr} = ${totalText}`;
}

function estimateLayerSplitCost(
  task: TaskNode,
  model: ModelCapability,
  workflow: WorkflowName,
  pricing: ImageModelPricing,
  sentImages: number,
  copies: { set: number; actual: number },
): TaskCostEstimate {
  const layerRange = resolveLayerImageRange(task, model, workflow, pricing);
  const minRate = pricing.output_tiers[0].per_image;
  const maxRate = layerMaxRate(pricing.output_tiers, model.workflows[workflow].size_rule, task.layer_size);
  const inputCost = sentImages * pricing.input_per_image;
  const singleMin = inputCost + layerRange[0] * minRate;
  const singleMax = inputCost + layerRange[1] * maxRate;
  const totalText = formatCnyRange(singleMin * copies.actual, singleMax * copies.actual, false);
  const formula = formatLayerFormula(sentImages, pricing.input_per_image, layerRange, minRate, maxRate, copies.actual, totalText);
  return buildEstimate({
    singleMin,
    singleMax,
    copiesSet: copies.set,
    copiesActual: copies.actual,
    nonCancellableVideo: false,
    layerRange,
    formula,
  });
}

function formatStandardImageFormula(
  tier: ImagePricingTier,
  sentImages: number,
  inputRate: number,
  copiesActual: number,
  totalCny: number,
): string {
  const base = `${tier.label ? `${tier.label} ` : ""}${formatCny(tier.per_image)}/张`;
  const hasInput = sentImages > 0 && inputRate > 0;
  const single = hasInput ? `${base} + 输入 ${sentImages}×${formatCny(inputRate)}` : base;
  if (copiesActual > 1) return `${hasInput ? `(${single})` : single} × ${copiesActual}份 = ${formatCny(totalCny)}`;
  return `${single} = ${formatCny(totalCny)}`;
}

function estimateStandardImageCost(
  task: TaskNode,
  model: ModelCapability,
  workflow: WorkflowName,
  pricing: ImageModelPricing,
  size: { width: number; height: number } | null,
  sentImages: number,
  copies: { set: number; actual: number },
): TaskCostEstimate | null {
  const resolved = size ?? resolveSize(model.workflows[workflow].size_rule, task.size_spec);
  if (!resolved) return null;
  const tier = tierForPixels(pricing.output_tiers, resolved.width * resolved.height);
  const single = sentImages * pricing.input_per_image + tier.per_image;
  const formula = formatStandardImageFormula(tier, sentImages, pricing.input_per_image, copies.actual, single * copies.actual);
  return buildEstimate({
    singleMin: single,
    singleMax: single,
    copiesSet: copies.set,
    copiesActual: copies.actual,
    nonCancellableVideo: false,
    layerRange: null,
    formula,
  });
}

export interface EstimateTaskCostInput {
  task: TaskNode;
  model: ModelCapability | undefined;
  workflow: WorkflowName;
  size: { width: number; height: number } | null;
  /** 实际发送的参考图总张数（含区域高亮自动生成的叠加图）。 */
  sentImageCount: number;
  concurrency: number;
}

/** 估算单个生成任务在当前参数、参考图与并发上限下的运行前成本；模型无 pricing 或尺寸非法时返回 null。 */
export function estimateTaskCost(input: EstimateTaskCostInput): TaskCostEstimate | null {
  const { task, model, workflow, size, sentImageCount, concurrency } = input;
  if (!model?.pricing) return null;
  const copies = runCopies(task, concurrency);
  if (isVideoModel(model) && model.pricing.kind === "video") {
    return estimateVideoCost(task, model.video, model.pricing, copies);
  }
  if (model.pricing.kind !== "image") return null;
  if (task.layer_decomposition && isFlashShape(model) && isSupported(model.workflows[workflow].layer_decomposition)) {
    return estimateLayerSplitCost(task, model, workflow, model.pricing, sentImageCount, copies);
  }
  return estimateStandardImageCost(task, model, workflow, model.pricing, size, sentImageCount, copies);
}

/** 从画板状态直接计算指定生成任务节点的运行前成本预估（供二次确认与画板级汇总复用）。 */
export function estimateBoardTaskCost(board: Board, table: CapabilityTable, taskId: string, concurrency: number): TaskCostEstimate | null {
  const task = findTask(board, taskId);
  if (!task) return null;
  const model = findModel(table, task.model);
  const workflow = workflowOf(board, taskId);
  const size = model && !isVideoModel(model) ? resolveSize(model.workflows[workflow].size_rule, task.size_spec) : null;
  const sentImageCount = imagePortSlots(board, table, taskId).length;
  return estimateTaskCost({ task, model, workflow, size, sentImageCount, concurrency });
}

export interface CostConfirmItemLike {
  taskId: string;
  reasons: readonly unknown[];
  cost?: TaskCostEstimate | null;
}

export interface BatchCostSummary {
  pricedCount: number;
  minCny: number;
  maxCny: number;
  isRange: boolean;
  formatted: string;
  hasHighCostNonCancellableVideo: boolean;
}

/** 汇总二次确认弹窗中当前已勾选且可运行任务的预估总成本与大额不可远端取消视频警示。 */
export function summarizeCheckedCosts(items: readonly CostConfirmItemLike[], checked: ReadonlySet<string>): BatchCostSummary | null {
  const priced = items.filter(
    (item): item is CostConfirmItemLike & { cost: TaskCostEstimate } =>
      item.reasons.length === 0 && checked.has(item.taskId) && item.cost != null,
  );
  if (priced.length === 0) return null;
  const minCny = roundCny(priced.reduce((sum, item) => sum + item.cost.minCny, 0));
  const maxCny = roundCny(priced.reduce((sum, item) => sum + item.cost.maxCny, 0));
  const hasHighCostNonCancellableVideo = priced.some((item) => item.cost.isHighCost && item.cost.nonCancellableVideo);
  return {
    pricedCount: priced.length,
    minCny,
    maxCny,
    isRange: Math.abs(maxCny - minCny) >= 0.005,
    formatted: formatCnyRange(minCny, maxCny, true),
    hasHighCostNonCancellableVideo,
  };
}
