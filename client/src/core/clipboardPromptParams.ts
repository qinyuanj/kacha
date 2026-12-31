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
import type { PromptOptions } from "./sendPlan";
import { GPT_IMAGE_COMPLEXITY_LABELS, GPT_IMAGE_QUALITY_LABELS, OPTIMIZE_PROMPT_LABELS, rawPromptOptionsFor } from "./sendSummary";
import { defaultSizeSpec, ratioValue, type SizeSpec } from "./size";

const MODEL_LABEL = "模型：";
const PROMPT_LABEL = "提示词：";
const NEGATIVE_LABEL = "负向提示词：";
const SIZE_LABEL = "尺寸：";
const PARAMS_LABEL = "参数：";
const QUALITY_PREFIX = "质量：";
const COMPLEXITY_PREFIX = "复杂度：";
const OPTIMIZE_PREFIX = "润色：";
const PARAM_SEP = " · ";
const CUSTOM_SIZE_RE = /^(\d+|\?)×(\d+|\?)$/;
const TIER_SIZE_RE = /^([^\s·][^·]*?) · (\?|\d+(?:\.\d+)?:\d+(?:\.\d+)?)$/;

export interface PromptParamsCopySpec {
  /** 「模型：」行显示名（去首尾空白）。 */
  modelName: string;
  /** 「提示词：」全文（含多行正文，原样保留；负向分界有歧义时含全部原文行）。 */
  prompt: string;
  /** 「负向提示词：」全文；没有该行时为 null。 */
  negativePrompt: string | null;
  /** 「尺寸：」行内容（去首尾空白）。 */
  sizeText: string;
  /** 「参数：」行内容（没有该行时为空串）。 */
  paramsText: string;
  /** 出现多行「负向提示词：」标签或空白负向段时置 true：不拆负向，由调用方提示并保留原文。 */
  negativeAmbiguous?: boolean;
}

function splitLines(text: string): string[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.length > 1 && lines[lines.length - 1] === "") lines.pop();
  return lines;
}

/** 与 sizeSpecText 双向对应的两种尺寸语法：`<tier> · <ratio>`（ratio 可为 ? 或正数宽高比）或 `<宽>×<高>`（可为 ?）。 */
function isCopySizeText(sizeText: string): boolean {
  const tierMatch = TIER_SIZE_RE.exec(sizeText);
  if (tierMatch) return tierMatch[2] === "?" || ratioValue(tierMatch[2]) !== null;
  return CUSTOM_SIZE_RE.test(sizeText);
}

/**
 * 由文本末尾的可选「参数：」行向前定位真实「尺寸：」行：resultCopyText 只在最末或倒数第二行写尺寸，
 * 提示词正文里的「尺寸：」「参数：」行因此不会被误当作元数据；尺寸内容还必须符合既有两种语法。
 */
function sizeIndexOfFormat(lines: string[]): number {
  if (lines.length < 3) return -1;
  if (!lines[0].startsWith(MODEL_LABEL) || !lines[1].startsWith(PROMPT_LABEL)) return -1;
  let sizeIdx = lines.length - 1;
  if (lines[sizeIdx].startsWith(PARAMS_LABEL)) sizeIdx -= 1;
  if (sizeIdx < 2 || !lines[sizeIdx].startsWith(SIZE_LABEL)) return -1;
  const sizeText = lines[sizeIdx].slice(SIZE_LABEL.length).trim();
  return isCopySizeText(sizeText) ? sizeIdx : -1;
}

function promptAndNegative(
  lines: string[],
  sizeIdx: number,
): { prompt: string; negativePrompt: string | null; negativeAmbiguous: boolean } {
  const headPrompt = lines[1].slice(PROMPT_LABEL.length);
  const middle = lines.slice(2, sizeIdx);
  const negLabelIndices: number[] = [];
  for (let i = 0; i < middle.length; i++) {
    if (middle[i].startsWith(NEGATIVE_LABEL)) negLabelIndices.push(i);
  }
  if (negLabelIndices.length === 1) {
    const rel = negLabelIndices[0];
    const negBody = [middle[rel].slice(NEGATIVE_LABEL.length), ...middle.slice(rel + 1)].join("\n");
    if (negBody.trim() !== "") {
      return {
        prompt: [headPrompt, ...middle.slice(0, rel)].join("\n"),
        negativePrompt: negBody,
        negativeAmbiguous: false,
      };
    }
  }
  // 无标签行即无负向段；多条标签行或空白负向段无法确定分界，整段原文留在正向提示词，不静默拆改。
  return {
    prompt: [headPrompt, ...middle].join("\n"),
    negativePrompt: null,
    negativeAmbiguous: negLabelIndices.length > 0,
  };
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
  const { prompt, negativePrompt, negativeAmbiguous } = promptAndNegative(lines, sizeIdx);
  return {
    modelName: lines[0].slice(MODEL_LABEL.length).trim(),
    prompt,
    negativePrompt,
    sizeText: lines[sizeIdx].slice(SIZE_LABEL.length).trim(),
    paramsText: paramsText ?? "",
    ...(negativeAmbiguous ? { negativeAmbiguous: true } : {}),
  };
}

export function isPromptParamsCopyText(text: string | null): text is string {
  return parsePromptParamsCopyText(text) !== null;
}

export interface PastePromptLayout {
  promptText: string;
  negativeText: string | null;
  notice: string | null;
}

/**
 * 负向提示词落点的明确验收口径：
 * - 无负向段：只建正向提示词；
 * - 单条非空「负向提示词：」且模型支持负向端口：按格式契约建负向节点接 negative；
 * - 单条非空「负向提示词：」但目标模型不支持负向端口：按工单 Brief 忽略该行（不建负向节点、不接线、不拼入正向），并返回明确 notice；
 * - 标签多行/空白导致分界歧义：不拆负向、不建负向节点、不接 negative，把整段原文完整保留在正向提示词里并返回明确 notice。
 */
export function layoutPastePrompt(spec: PromptParamsCopySpec, supportsNegative: boolean): PastePromptLayout {
  if (spec.negativeAmbiguous) {
    return {
      promptText: spec.prompt,
      negativeText: null,
      notice: "文本中「负向提示词：」分界有歧义，已完整保留在正向提示词中，未创建负向节点",
    };
  }
  if (spec.negativePrompt !== null && spec.negativePrompt.trim() !== "") {
    if (supportsNegative) return { promptText: spec.prompt, negativeText: spec.negativePrompt, notice: null };
    return {
      promptText: spec.prompt,
      negativeText: null,
      notice: "目标模型不支持负向提示词，已忽略负向提示词行，未创建负向节点",
    };
  }
  return { promptText: spec.prompt, negativeText: null, notice: null };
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

/** 还原「尺寸：」行为 size_spec：已知宽高比时不带 auto_ratio（避免后置自动宽高比在无参考图时改写成 1:1）；? 比例沿用 defaultSizeSpec(rule, tier)。 */
export function sizeSpecFromCopyText(sizeText: string, rule: SizeRule): SizeSpec {
  const custom = CUSTOM_SIZE_RE.exec(sizeText);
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

function promptOptionsFromTags(model: ModelCapability, tags: readonly string[]): { options?: PromptOptions; ambiguous: boolean } {
  // 「自定义补充」只是「部分开关关闭」的汇总文案，多个子开关组合共享同一摘要：
  // 明确降级口径 = 不猜具体组合、保持任务默认补充设置（不写入 prompt_options），并向用户给出提示。
  if (tags.includes("自定义补充")) return { ambiguous: true };
  if (tags.includes("只发原词")) return { options: rawPromptOptionsFor(model), ambiguous: false };
  return { ambiguous: false };
}

interface RestoredPromptParamsOptions {
  outputOptions?: OutputOptions;
  optimizePromptMode?: OptimizePromptMode;
  promptOptions?: PromptOptions;
  warnings: string[];
}

/** 把「参数：」白话摘要回填为模型能力允许的任务参数；无法识别的项忽略，有歧义的「自定义补充」显式降级并附提示。 */
export function restorePromptParamsOptions(model: ModelCapability, paramsText: string): RestoredPromptParamsOptions {
  const tags = paramsText ? paramsText.split(PARAM_SEP).map((t) => t.trim()).filter(Boolean) : [];
  const outputOptions = outputOptionsFromTags(model, tags);
  const optimizePromptMode = optimizeModeFromTags(model, tags);
  const prompt = promptOptionsFromTags(model, tags);
  return {
    ...(outputOptions !== undefined ? { outputOptions } : {}),
    ...(optimizePromptMode !== undefined ? { optimizePromptMode } : {}),
    ...(prompt.options !== undefined ? { promptOptions: prompt.options } : {}),
    warnings: prompt.ambiguous
      ? ["参数含「自定义补充」，摘要无法区分具体补充开关，已保留默认提示词补充设置（未猜测开关组合），请按需核对"]
      : [],
  };
}
