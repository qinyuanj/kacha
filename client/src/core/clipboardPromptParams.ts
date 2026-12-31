// 「复制提示词与参数」纯文本的解析与还原（#389）：与 hoverInfo.ts 的 resultCopyText 双向对应，不碰 DOM。
// 行格式：模型：<显示名> / 提示词：<全文> / [负向提示词：<全文>] / 尺寸：<tier · ratio 或 宽×高> / [参数：<白话摘要>]。
import { mediaTypeOf, type CapabilityTable, type ModelCapability, type SizeRule } from "./capabilities";
import {
  defaultOutputOptions,
  effectiveOutputOptions,
  supportedOptimizePromptModes,
  type GptImageComplexity,
  type GptImageQuality,
  type OptimizePromptMode,
  type OutputOptions,
} from "./gateway";
import { ownRecordValue } from "./modelSources";
import { DEFAULT_PROMPT_OPTIONS, type PromptOptions } from "./sendPlan";
import { GPT_IMAGE_COMPLEXITY_LABELS, GPT_IMAGE_QUALITY_LABELS, OPTIMIZE_PROMPT_LABELS, rawPromptOptionsFor } from "./sendSummary";
import { defaultSizeSpec, type SizeSpec } from "./size";

const MODEL_LABEL = "模型：";
const PROMPT_LABEL = "提示词：";
const NEGATIVE_LABEL = "负向提示词：";
const SIZE_LABEL = "尺寸：";
const PARAMS_LABEL = "参数：";
const QUALITY_PREFIX = "质量：";
const COMPLEXITY_PREFIX = "复杂度：";
const OPTIMIZE_PREFIX = "润色：";
const PARAM_SEP = " · ";

export interface PromptParamsCopySpec {
  /** 「模型：」行显示名（去首尾空白）。 */
  modelName: string;
  /** 「提示词：」全文（含多行正文，原样保留）。 */
  prompt: string;
  /** 「负向提示词：」全文；没有该行时为 null。 */
  negativePrompt: string | null;
  /** 「尺寸：」行内容（去首尾空白）。 */
  sizeText: string;
  /** 「参数：」行内容（没有该行时为空串）。 */
  paramsText: string;
}

function splitLines(text: string): string[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

function sizeLineIndex(lines: string[]): number {
  for (let i = 2; i < lines.length; i++) {
    if (lines[i].startsWith(SIZE_LABEL)) return i;
  }
  return -1;
}

/** 头两行标签与必需「尺寸：」行都齐时返回尺寸行下标，否则 -1。 */
function sizeIndexOfFormat(lines: string[]): number {
  if (lines.length < 3) return -1;
  if (!lines[0].startsWith(MODEL_LABEL) || !lines[1].startsWith(PROMPT_LABEL)) return -1;
  return sizeLineIndex(lines);
}

function promptAndNegative(lines: string[], sizeIdx: number): { prompt: string; negativePrompt: string | null } {
  const promptLines = [lines[1].slice(PROMPT_LABEL.length)];
  const negLines: string[] = [];
  let sawNegative = false;
  for (let i = 2; i < sizeIdx; i++) {
    if (!sawNegative && lines[i].startsWith(NEGATIVE_LABEL)) {
      sawNegative = true;
      negLines.push(lines[i].slice(NEGATIVE_LABEL.length));
    } else if (sawNegative) {
      negLines.push(lines[i]);
    } else {
      promptLines.push(lines[i]);
    }
  }
  return { prompt: promptLines.join("\n"), negativePrompt: sawNegative ? negLines.join("\n") : null };
}

function readParamsLine(lines: string[], index: number): string | null {
  if (index >= lines.length) return null;
  const line = lines[index];
  return line.startsWith(PARAMS_LABEL) ? line.slice(PARAMS_LABEL.length).trim() : null;
}

/** 识别「复制提示词与参数」格式文本；非该格式返回 null。 */
export function parsePromptParamsCopyText(text: string | null): PromptParamsCopySpec | null {
  if (text === null) return null;
  const lines = splitLines(text);
  const sizeIdx = sizeIndexOfFormat(lines);
  if (sizeIdx < 0) return null;
  const afterSize = sizeIdx + 1;
  const paramsText = readParamsLine(lines, afterSize);
  const expectedEnd = afterSize + (paramsText !== null ? 1 : 0);
  if (lines.length !== expectedEnd) return null;
  const { prompt, negativePrompt } = promptAndNegative(lines, sizeIdx);
  return {
    modelName: lines[0].slice(MODEL_LABEL.length).trim(),
    prompt,
    negativePrompt,
    sizeText: lines[sizeIdx].slice(SIZE_LABEL.length).trim(),
    paramsText: paramsText ?? "",
  };
}

export function isPromptParamsCopyText(text: string | null): text is string {
  return parsePromptParamsCopyText(text) !== null;
}

type CopyModelResolution = { ok: true; model: ModelCapability } | { ok: false; reason: string };

/** 按显示名在当前能力表的图片模型里唯一解析；不存在或同名多候选时不猜默认模型。 */
export function resolveCopyModelByDisplayName(table: CapabilityTable, modelName: string): CopyModelResolution {
  const name = modelName.trim();
  if (!name) return { ok: false, reason: "剪贴板里的模型显示名为空，未创建任何节点" };
  const candidates = table.models.filter((m) => mediaTypeOf(m) === "image" && m.display_name === name);
  if (candidates.length === 0) return { ok: false, reason: `当前能力表中不存在模型「${name}」，未创建任何节点` };
  if (candidates.length > 1) return { ok: false, reason: `模型「${name}」在能力表中有多个同名候选，无法唯一确定，未创建任何节点` };
  return { ok: true, model: candidates[0] };
}

function customSizeOf(widthText: string, heightText: string): SizeSpec {
  const width = widthText === "?" ? null : Number(widthText);
  const height = heightText === "?" ? null : Number(heightText);
  return { tier: null, ratio: null, width, height };
}

/** 还原「尺寸：」行为手动 size_spec（不带 auto_ratio，避免后置自动宽高比在无参考图时改写成 1:1）。 */
export function sizeSpecFromCopyText(sizeText: string, rule: SizeRule): SizeSpec {
  const custom = /^(\d+|\?)×(\d+|\?)$/.exec(sizeText);
  if (custom) return customSizeOf(custom[1], custom[2]);
  const sep = sizeText.indexOf(PARAM_SEP);
  if (sep <= 0) return defaultSizeSpec(rule);
  const tier = sizeText.slice(0, sep);
  const ratio = sizeText.slice(sep + PARAM_SEP.length);
  if (ratio === "?") return defaultSizeSpec(rule, tier);
  return { tier, ratio, width: null, height: null };
}

function inverseLabel<T extends string>(labels: Readonly<Record<T, string>>, text: string): T | null {
  for (const key of Object.keys(labels) as T[]) {
    if (labels[key] === text) return key;
  }
  return null;
}

const FORMAT_TAGS: Readonly<Record<string, OutputOptions["output_format"]>> = { JPEG: "jpeg", WebP: "webp" };
const WATERMARK_TAGS: Readonly<Record<string, boolean>> = { "AI 水印": true, "无水印": false };

function applyLabeledOutputTag(output: OutputOptions, tag: string): OutputOptions | null {
  if (tag.startsWith(QUALITY_PREFIX)) {
    const quality = inverseLabel<GptImageQuality>(GPT_IMAGE_QUALITY_LABELS, tag.slice(QUALITY_PREFIX.length));
    return quality !== null ? { ...output, quality } : null;
  }
  if (tag.startsWith(COMPLEXITY_PREFIX)) {
    const complexity = inverseLabel<GptImageComplexity>(GPT_IMAGE_COMPLEXITY_LABELS, tag.slice(COMPLEXITY_PREFIX.length));
    return complexity !== null ? { ...output, complexity } : null;
  }
  return null;
}

function matchOutputTag(output: OutputOptions, tag: string): OutputOptions | null {
  const format = ownRecordValue(FORMAT_TAGS, tag);
  if (format !== undefined) return { ...output, output_format: format };
  const watermark = ownRecordValue(WATERMARK_TAGS, tag);
  if (watermark !== undefined) return { ...output, watermark };
  return applyLabeledOutputTag(output, tag);
}

function outputOptionsFromTags(model: ModelCapability, tags: readonly string[]): OutputOptions | undefined {
  let next = defaultOutputOptions(model);
  let matched = false;
  for (const tag of tags) {
    const candidate = matchOutputTag(next, tag);
    if (candidate === null) continue;
    next = candidate;
    matched = true;
  }
  return matched ? effectiveOutputOptions(model, next) : undefined;
}

function optimizeModeFromTags(model: ModelCapability, tags: readonly string[]): OptimizePromptMode | undefined {
  const supported = supportedOptimizePromptModes(model);
  for (const tag of tags) {
    if (!tag.startsWith(OPTIMIZE_PREFIX)) continue;
    const mode = inverseLabel<OptimizePromptMode>(OPTIMIZE_PROMPT_LABELS, tag.slice(OPTIMIZE_PREFIX.length));
    if (mode !== null && supported.includes(mode)) return mode;
  }
  return undefined;
}

function promptOptionsFromTags(model: ModelCapability, tags: readonly string[]): PromptOptions | undefined {
  for (const tag of tags) {
    if (tag === "只发原词") return rawPromptOptionsFor(model);
    if (tag === "自定义补充") return { ...DEFAULT_PROMPT_OPTIONS, reference_note: false };
  }
  return undefined;
}

interface RestoredPromptParamsOptions {
  outputOptions?: OutputOptions;
  optimizePromptMode?: OptimizePromptMode;
  promptOptions?: PromptOptions;
}

/** 把「参数：」白话摘要回填为模型能力允许的任务参数；无法识别的项忽略。 */
export function restorePromptParamsOptions(model: ModelCapability, paramsText: string): RestoredPromptParamsOptions {
  const tags = paramsText ? paramsText.split(PARAM_SEP).map((t) => t.trim()).filter(Boolean) : [];
  const outputOptions = outputOptionsFromTags(model, tags);
  const optimizePromptMode = optimizeModeFromTags(model, tags);
  const promptOptions = promptOptionsFromTags(model, tags);
  return {
    ...(outputOptions !== undefined ? { outputOptions } : {}),
    ...(optimizePromptMode !== undefined ? { optimizePromptMode } : {}),
    ...(promptOptions !== undefined ? { promptOptions } : {}),
  };
}
