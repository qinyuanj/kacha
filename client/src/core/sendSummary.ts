// 发送参数与提示词补充的白话表述：画布任务卡片、折叠摘要、悬浮信息与发送确认共用同一份文案与判定。
import type { ResultRecord, TaskNode } from "./board";
import { isVideoModel, type ModelCapability } from "./capabilities";
import { defaultVideoParams, videoParamsSummary } from "./video";
import {
  defaultOutputOptions,
  effectiveOptimizePromptMode,
  effectiveOutputOptions,
  isFlashShape,
  isSeedreamShape,
  supportedOptimizePromptModes,
  supportsWatermarkParam,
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
  const opaqueChanged = isChainedOpaqueActive(node, model, chained) && !promptOpts.chained_opaque_background;
  const normalizeChanged = isFlashShape(model) && !promptOpts.normalize_image_ref;
  return responseChanged || opaqueChanged || normalizeChanged;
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

/** 任务节点的白话参数摘要：供折叠态、任务悬停与发送确认弹窗共用；纯默认值时尽量克制。 */
export function taskParamsSummary(
  node: TaskNode,
  model: ModelCapability | undefined,
  ctx?: PromptAssemblyContext,
): string | null {
  if (!model) return null;
  if (isVideoModel(model)) return videoParamsSummary(model.video, node.video ?? defaultVideoParams(model.video), ctx?.hasImages ?? false);
  const output = effectiveOutputOptions(model, node.output_options);
  const baseOutput = defaultOutputOptions(model);
  const parts: string[] = [];
  if (isSeedreamShape(model) && output.output_format === "jpeg") parts.push("JPEG");
  if (supportsWatermarkParam(model)) {
    const tag = watermarkSummaryTag(output.watermark, baseOutput.watermark);
    if (tag) parts.push(tag);
  }
  const optTag = optimizeSummaryTag(node, model);
  if (optTag) parts.push(optTag);
  const promptTag = promptSummaryTag(resolvePromptOptions(node.prompt_options), ctx);
  if (promptTag) parts.push(promptTag);
  return parts.length > 0 ? parts.join(" · ") : null;
}

function recordOutputParts(raw: unknown): string[] {
  if (typeof raw !== "object" || raw === null) return [];
  const out = raw as Partial<OutputOptions>;
  const parts: string[] = [];
  if (out.output_format === "jpeg") parts.push("JPEG");
  if (typeof out.watermark === "boolean") parts.push(out.watermark ? "AI 水印" : "无水印");
  return parts;
}

/** 结果记录的白话参数摘要（结果节点悬停信息用），与画布卡片口径一致。 */
export function recordParamsSummary(record: ResultRecord): string | null {
  const parts = recordOutputParts(record.output_options);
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
