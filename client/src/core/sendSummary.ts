// 发送参数与提示词补充的白话表述：画布任务卡片、折叠摘要、悬浮信息与发送确认共用同一份文案与判定。
import type { ResultRecord, TaskNode } from "./board";
import { isVideoModel, type ModelCapability } from "./capabilities";
import { upstreamModelId } from "./modelSources";
import { defaultVideoParams, videoParamsSummary } from "./video";
import {
  defaultOutputOptions,
  effectiveOptimizePromptMode,
  effectiveOutputOptions,
  isFlashShape,
  isGptImageShape,
  isSeedreamShape,
  sameOutputOptionsValue,
  supportedOptimizePromptModes,
  supportsWatermarkParam,
  type GptImageComplexity,
  type GptImageQuality,
  type OptimizePromptMode,
  type OutputOptions,
} from "./gateway";
import {
  DEFAULT_PROMPT_OPTIONS,
  RAW_PROMPT_OPTIONS,
  resolvePromptOptions,
  type PromptOptions,
} from "./sendPlan";

/** 提示词润色模式的白话名称（用于下拉选项、折叠摘要与悬浮信息）。 */
export const OPTIMIZE_PROMPT_LABELS: Record<OptimizePromptMode, string> = {
  standard: "标准",
  fast: "快速",
};

/** GPT Image 2.6 质量档位的白话名称（摘要、菜单共用）。 */
export const GPT_IMAGE_QUALITY_LABELS: Record<GptImageQuality, string> = {
  auto: "自动",
  low: "低",
  medium: "中",
  high: "高",
  xhigh: "超高",
  max: "最高",
};

/** GPT Image 2.6 复杂度档位的白话名称。 */
export const GPT_IMAGE_COMPLEXITY_LABELS: Record<GptImageComplexity, string> = {
  low: "低",
  medium: "中",
  high: "高",
};

export function optimizePromptOptionLabel(mode: OptimizePromptMode, defaultMode: OptimizePromptMode): string {
  return mode === defaultMode ? `${OPTIMIZE_PROMPT_LABELS[mode]}（默认）` : OPTIMIZE_PROMPT_LABELS[mode];
}

/** 画布主面板上对美术可见的提示词补充开关（不含协议与工程细节）。 */
export type ActivePromptToggleKey = "reference_note" | "chain_phrase" | "region_phrases";

export interface PromptAssemblyContext {
  hasImages: boolean;
  chained: boolean;
  hasRegions: boolean;
}

export interface PromptToggleSpec {
  key: ActivePromptToggleKey;
  label: string;
}

const ALL_VISIBLE_PROMPT_KEYS: ActivePromptToggleKey[] = ["reference_note", "chain_phrase", "region_phrases"];

/** 按当前任务的参考图、链式编辑与区域框选实际生效情况，返回主面板应露出的白话开关。 */
export function activePromptToggles(ctx: PromptAssemblyContext): PromptToggleSpec[] {
  const items: PromptToggleSpec[] = [];
  if (ctx.hasImages) items.push({ key: "reference_note", label: "附带参考图说明" });
  if (ctx.chained) items.push({ key: "chain_phrase", label: "保持原图未改部分" });
  if (ctx.hasRegions) items.push({ key: "region_phrases", label: "附带框选区域说明" });
  return items;
}

/** 该模型适用的全部 PromptOptions 键（含调试详情中的链式不透明与英文图号转写）。 */
export function applicablePromptKeys(model: ModelCapability | undefined): (keyof PromptOptions)[] {
  const keys: (keyof PromptOptions)[] = [...ALL_VISIBLE_PROMPT_KEYS];
  if (isSeedreamShape(model)) keys.push("chained_opaque_background");
  if (isFlashShape(model)) keys.push("normalize_image_ref");
  return keys;
}

/** 点击「只发原词」时关闭本模型全部自动补充与转写规则，确保不留暗中改写。 */
export function rawPromptOptionsFor(model: ModelCapability | undefined): PromptOptions {
  if (isFlashShape(model)) return RAW_PROMPT_OPTIONS;
  const next: PromptOptions = { ...DEFAULT_PROMPT_OPTIONS };
  for (const key of applicablePromptKeys(model)) next[key] = false;
  return next;
}

/** 当前生效的白话开关是否已全部关闭（用于「只发原词 / 恢复默认」按钮切换）。 */
export function areActivePromptTogglesOff(opts: PromptOptions, ctx: PromptAssemblyContext): boolean {
  const active = activePromptToggles(ctx);
  return active.length > 0 && active.every((item) => !opts[item.key]);
}

function isChainedOpaqueActive(node: TaskNode, model: ModelCapability, chained: boolean): boolean {
  return isSeedreamShape(model) && chained && !node.transparent_background && !node.layer_decomposition;
}

/** 调试详情中是否有任一协议 / 工程开关偏离模型默认值（用于在折叠行上给轻提示）。 */
export function hasCustomDebugOptions(node: TaskNode, model: ModelCapability | undefined, chained = false): boolean {
  if (!model || isVideoModel(model)) return false;
  const output = effectiveOutputOptions(model, node.output_options);
  const baseOutput = defaultOutputOptions(model);
  const promptOpts = resolvePromptOptions(node.prompt_options);
  const responseChanged = isFlashShape(model) && output.response_format !== baseOutput.response_format;
  const gptOutputChanged = isGptImageShape(model) && !sameOutputOptionsValue(output, baseOutput);
  const opaqueChanged = isChainedOpaqueActive(node, model, chained) && !promptOpts.chained_opaque_background;
  const normalizeChanged = isFlashShape(model) && !promptOpts.normalize_image_ref;
  return responseChanged || gptOutputChanged || opaqueChanged || normalizeChanged;
}

function promptSummaryTag(opts: PromptOptions, ctx?: PromptAssemblyContext): string | null {
  const activeKeys = ctx ? activePromptToggles(ctx).map((item) => item.key) : ALL_VISIBLE_PROMPT_KEYS;
  const keys = activeKeys.length > 0 ? activeKeys : ALL_VISIBLE_PROMPT_KEYS;
  if (keys.every((key) => opts[key])) return null;
  return keys.every((key) => !opts[key]) ? "只发原词" : "自定义补充";
}

function watermarkSummaryTag(watermark: boolean, defaultWatermark: boolean): string | null {
  if (watermark) return "AI 水印";
  return defaultWatermark ? "无水印" : null;
}

function optimizeSummaryTag(node: TaskNode, model: ModelCapability): string | null {
  if (supportedOptimizePromptModes(model).length <= 1) return null;
  const mode = effectiveOptimizePromptMode(model, node.optimize_prompt_mode);
  return mode ? `润色：${OPTIMIZE_PROMPT_LABELS[mode]}` : null;
}

function formatSummaryTag(format: string | undefined): string | null {
  if (format === "jpeg") return "JPEG";
  if (format === "webp") return "WebP";
  return null;
}

function labeledEnumTag(prefix: string, labels: Readonly<Record<string, string>>, value: unknown): string | null {
  if (typeof value !== "string" || !(value in labels)) return null;
  return `${prefix}：${labels[value]}`;
}

function changedEnumTag(
  prefix: string,
  labels: Readonly<Record<string, string>>,
  current: unknown,
  baseline: unknown,
): string | null {
  if (current === undefined || current === baseline) return null;
  return labeledEnumTag(prefix, labels, current);
}

/** GPT 摘要只列偏离默认值的格式、质量与复杂度，避免默认参数堆满折叠行。 */
function gptTaskOutputTags(output: OutputOptions, baseOutput: OutputOptions): string[] {
  return [
    formatSummaryTag(output.output_format),
    changedEnumTag("质量", GPT_IMAGE_QUALITY_LABELS, output.quality, baseOutput.quality),
    changedEnumTag("复杂度", GPT_IMAGE_COMPLEXITY_LABELS, output.complexity, baseOutput.complexity),
  ].filter((tag): tag is string => tag !== null);
}

function watermarkTagFor(model: ModelCapability, output: OutputOptions, baseOutput: OutputOptions): string | null {
  if (!supportsWatermarkParam(model)) return null;
  return watermarkSummaryTag(output.watermark, baseOutput.watermark);
}

function imageTaskOutputParts(model: ModelCapability, node: TaskNode): string[] {
  const output = effectiveOutputOptions(model, node.output_options);
  const baseOutput = defaultOutputOptions(model);
  if (isGptImageShape(model)) return gptTaskOutputTags(output, baseOutput);
  const parts: string[] = [];
  if (isSeedreamShape(model) && output.output_format === "jpeg") parts.push("JPEG");
  const watermark = watermarkTagFor(model, output, baseOutput);
  if (watermark) parts.push(watermark);
  return parts;
}

function videoTaskParamsSummary(node: TaskNode, model: ModelCapability, ctx?: PromptAssemblyContext): string {
  return videoParamsSummary(model.video!, node.video ?? defaultVideoParams(model.video!), ctx?.hasImages ?? false);
}

function joinSummaryParts(parts: readonly string[]): string | null {
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** 任务节点的白话参数摘要：供折叠态、任务悬停与发送确认弹窗共用；纯默认值时尽量克制。 */
export function taskParamsSummary(
  node: TaskNode,
  model: ModelCapability | undefined,
  ctx?: PromptAssemblyContext,
): string | null {
  if (!model) return null;
  if (isVideoModel(model)) return videoTaskParamsSummary(node, model, ctx);
  const parts = imageTaskOutputParts(model, node);
  const optTag = optimizeSummaryTag(node, model);
  if (optTag) parts.push(optTag);
  const promptTag = promptSummaryTag(resolvePromptOptions(node.prompt_options), ctx);
  if (promptTag) parts.push(promptTag);
  return joinSummaryParts(parts);
}

function recordGptOutputTags(out: Partial<OutputOptions>): string[] {
  return [
    labeledEnumTag("质量", GPT_IMAGE_QUALITY_LABELS, out.quality),
    labeledEnumTag("复杂度", GPT_IMAGE_COMPLEXITY_LABELS, out.complexity),
  ].filter((tag): tag is string => tag !== null);
}

function recordWatermarkTag(out: Partial<OutputOptions>): string | null {
  if (typeof out.watermark !== "boolean") return null;
  return out.watermark ? "AI 水印" : "无水印";
}

function recordOutputParts(raw: unknown, includeWatermark = true): string[] {
  if (typeof raw !== "object" || raw === null) return [];
  const out = raw as Partial<OutputOptions>;
  const parts: string[] = [];
  const format = formatSummaryTag(out.output_format);
  if (format) parts.push(format);
  if (out.quality !== undefined || out.complexity !== undefined) return [...parts, ...recordGptOutputTags(out)];
  if (includeWatermark) {
    const watermark = recordWatermarkTag(out);
    if (watermark) parts.push(watermark);
  }
  return parts;
}

function isQwen35Record(record: ResultRecord): boolean {
  try { return upstreamModelId(record.model) === "qwen-image-3.5"; } catch { return false; }
}

/** 结果记录的白话参数摘要（结果节点悬停信息用），与画布卡片口径一致。 */
export function recordParamsSummary(record: ResultRecord): string | null {
  const parts = recordOutputParts(record.output_options, !isQwen35Record(record));
  const opt = record.optimize_prompt_mode as OptimizePromptMode | undefined;
  if (typeof opt === "string" && opt in OPTIMIZE_PROMPT_LABELS) {
    parts.push(`润色：${OPTIMIZE_PROMPT_LABELS[opt]}`);
  }
  if (typeof record.prompt_options === "object" && record.prompt_options !== null) {
    const tag = promptSummaryTag(resolvePromptOptions(record.prompt_options as Partial<PromptOptions>));
    if (tag) parts.push(tag);
  }
  return parts.length > 0 ? parts.join(" · ") : null;
}
