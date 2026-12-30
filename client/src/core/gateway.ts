// 团队网关适配器（契约 docs/contracts/team-gateway-contract.md）。
// 路径、载荷与出图解析全部来自 contracts/fixtures 实测夹具；生成请求只发一次，不重发、不用幂等键、不查任务。
// HTTP 由调用方注入（壳里是浏览器原生 fetch，测试里是夹具回放）。
// 发什么由发送计划（sendPlan.ts）决定；这里只把发送文本与原生负向放进请求体。
import { PIXEL_STEP, resolveSize, withinPixelRange } from "./size";
import { inputImageRuleOf, isQwenImage35Protocol, isSupported, layerMaxImagesRuleOf, maxReferencesOf, protocolShapeOf, QWEN_IMAGE_35_SHAPE, sizeRuleOf, textRecognitionSupported, transparentRuleOf, transparentSizeError, workflowFor, type ModelCapability, type WorkflowName } from "./capabilities";
import { redactSourceAddress } from "./modelSources";
import { errorText } from "./errors";
import { imageRuleViolations } from "./imageRule";

/** Flash 图层拆分的尺寸档，顺序即界面下拉顺序。 */
export const LAYER_SIZES = ["auto", "1K", "1.5K", "2K"] as const;
export type LayerSize = (typeof LAYER_SIZES)[number];

/** 提示文案里的取值列举，如「1K / 1.5K / 2K / auto」：具体档在前，auto 殿后。 */
export const LAYER_SIZES_TEXT = [...LAYER_SIZES.filter((s) => s !== "auto"), "auto"].join(" / ");

export function isLayerSize(value: unknown): value is LayerSize {
  return (LAYER_SIZES as readonly unknown[]).includes(value);
}
export interface LayerMetadata { z_index: number; bounding_box?: LayerBoundingBox | number[]; name?: string; description?: string; text_recognition?: TextRecognition }

/** 图层定位：absolute 为底图像素坐标 [left,top,right,bottom]，normalized 为 0–1000（与提示坐标 0–999 互不相干）。 */
export interface LayerBoundingBox {
  absolute: number[];
  normalized: number[];
}

/** bounding_box 合法性：两个矩形各为 [left,top,right,bottom]、有面积，normalized 限 0–1000。 */
export function validLayerBox(value: unknown): value is LayerBoundingBox {
  const b = value as LayerBoundingBox | undefined;
  const rect = (v: unknown, max: number) => Array.isArray(v) && v.length === 4 && v.every((n) => typeof n === "number" && Number.isFinite(n) && n >= 0 && n <= max) && v[2] > v[0] && v[3] > v[1];
  return !!b && rect(b.absolute, Number.MAX_SAFE_INTEGER) && rect(b.normalized, 1000);
}

// ---- 富文本 OCR（#178）----

/** 近似样式：官方按可选返回，只搬运给到的键，不补默认值。 */
export interface TextRunStyle {
  similar_font_family?: string;
  foreground_color?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  shadow?: boolean;
  translucent?: boolean;
}

/** 一段同样式的文字。 */
export interface TextRun {
  text: string;
  style?: TextRunStyle;
}

/**
 * 一行文字；位置与图层 bounding_box 同口径 —— 既有 {absolute, normalized}，也接受旧的四元数组（只有 absolute）。
 */
export interface TextLine {
  bounding_box?: LayerBoundingBox | number[];
  runs: TextRun[];
}

/** 一个文字图层的 OCR 结果：整段文字 + 逐行的位置与样式分段。 */
export interface TextRecognition {
  text: string;
  lines: TextLine[];
}

const TEXT_STYLE_STRINGS = ["similar_font_family", "foreground_color"] as const;
const TEXT_STYLE_FLAGS = ["bold", "italic", "underline", "strikethrough", "shadow", "translucent"] as const;

function plainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function textRunStyleOf(raw: unknown): TextRunStyle | null {
  if (raw === undefined) return {};
  if (!plainObject(raw)) return null;
  const out: Record<string, unknown> = {};
  for (const key of TEXT_STYLE_STRINGS) if (typeof raw[key] === "string") out[key] = raw[key];
  for (const key of TEXT_STYLE_FLAGS) if (typeof raw[key] === "boolean") out[key] = raw[key];
  return out as TextRunStyle;
}

function textRunOf(raw: unknown): TextRun | null {
  if (!plainObject(raw) || typeof raw.text !== "string") return null;
  const style = textRunStyleOf(raw.style);
  if (style === null) return null;
  return { text: raw.text, ...(Object.keys(style).length ? { style } : {}) };
}

const isFiniteQuad = (value: unknown): value is number[] =>
  Array.isArray(value) && value.length === 4 && value.every((n) => typeof n === "number" && Number.isFinite(n));

/**
 * 行框：完整形状（absolute + normalized）直接用；只给 absolute、或直接给四元数组时按旧的四元数组口径收下
 * （与图层级 bounding_box 允许的两种形状一致）。认不出来返回 null，调用方只丢这一行。
 */
function textLineBoxOf(raw: unknown): LayerBoundingBox | number[] | undefined | null {
  if (raw === undefined) return undefined;
  if (validLayerBox(raw)) return raw;
  if (isFiniteQuad(raw)) return raw;
  const absolute = plainObject(raw) ? raw.absolute : undefined;
  return isFiniteQuad(absolute) ? absolute : null;
}

/** 一行文字；段落或行框认不出来返回 null —— 只丢这一行，不连累整段 OCR。 */
function textLineOf(raw: unknown): TextLine | null {
  if (!plainObject(raw) || !Array.isArray(raw.runs)) return null;
  const runs = raw.runs.map(textRunOf);
  if (runs.some((run) => run === null)) return null;
  const box = textLineBoxOf(raw.bounding_box);
  if (box === null) return null;
  return { ...(box === undefined ? {} : { bounding_box: box }), runs: runs as TextRun[] };
}

/**
 * 一个图层的 OCR 结果。非文字层、艺术字、手写体本来就不返回（undefined 即「没拿到」）；
 * 形状不完整时同样丢弃，而不是让整次生成失败 —— OCR 是附带信息，没道理为它丢掉已经出好的图。
 */
function textRecognitionOf(raw: unknown): TextRecognition | undefined {
  if (!plainObject(raw) || typeof raw.text !== "string") return undefined;
  // 没有 lines、或某行 / 某段认不出来时逐行丢，不把整段 OCR 一起丢掉：文字本身仍然有用。
  const rawLines = Array.isArray(raw.lines) ? raw.lines : [];
  const lines = rawLines.flatMap((line) => {
    const parsed = textLineOf(line);
    return parsed === null ? [] : [parsed];
  });
  if (!raw.text.trim() && lines.length === 0) return undefined;
  return { text: raw.text, lines };
}

/** layers.json 里 text_recognition 的合法性：缺省合法，给了就必须是完整形状。 */
export function validTextRecognition(raw: unknown): boolean {
  return raw === undefined || textRecognitionOf(raw) !== undefined;
}

export const MODELS_PATH = "/v1/models";
export const TEXT_TO_IMAGE_PATH = "/v1/images/generations";

export interface FetchResponse {
  status: number;
  headers: { get(name: string): string | null };
  text(): Promise<string>;
  arrayBuffer(): Promise<ArrayBuffer>;
}
/** 壳层按来源转发请求时可选的来源快照约束（由来源设置/运行器冻结，避免请求期间来源被改投）。 */
export interface FetchSource {
  prefix: string;
  baseUrl: string;
  draftApiKey?: string;
  expectedBaseUrl?: string;
  expectedCredentialRevision?: string;
}
export type FetchLike = (
  url: string,
  init: { method: string; headers: Record<string, string>; body?: string; source?: FetchSource },
) => Promise<FetchResponse>;

export interface GatewayConfig {
  baseUrl: string;
  apiKey: string;
  fetch: FetchLike;
  /** 请求归属来源；managedCredential=true 时鉴权由壳注入，apiKey 可为空且这里不组 Authorization。 */
  sourcePrefix?: string;
  managedCredential?: boolean;
  /** 可选来源快照约束：仅非空时随 source 一起交给壳层校验。 */
  expectedBaseUrl?: string;
  expectedCredentialRevision?: string;
}

export type GatewayErrorCategory = "config" | "auth" | "rate_limited" | "rejected" | "server" | "network" | "invalid_response";

/** 脱敏错误类别：任务节点失败徽标上只显示这些。 */
export const ERROR_CATEGORY_LABELS: Record<GatewayErrorCategory, string> = {
  config: "未配置网关",
  auth: "鉴权失败",
  rate_limited: "网关限流",
  rejected: "网关拒绝",
  server: "服务错误",
  network: "网络不可达",
  invalid_response: "响应无效",
};

export class GatewayError extends Error {
  constructor(
    readonly category: GatewayErrorCategory,
    message: string,
    readonly status: number | null = null,
    readonly requestId: string | null = null,
    readonly retryable: boolean = true,
  ) {
    super(message);
    this.name = "GatewayError";
  }
}

export function categoryForStatus(status: number): GatewayErrorCategory {
  if (status === 401) return "auth";
  if (status === 429) return "rate_limited";
  if (status >= 500) return "server";
  return "rejected";
}

export interface ReferenceImage {
  mediaType: string;
  bytes: Uint8Array;
  /** 运行器对实际参考图快照解码后确认；未知不能作为透明背景输入。 */
  hasAlpha?: boolean;
}

export const GPT_IMAGE_QUALITIES = ["auto", "low", "medium", "high", "xhigh", "max"] as const;
export type GptImageQuality = (typeof GPT_IMAGE_QUALITIES)[number];
export const GPT_IMAGE_COMPLEXITIES = ["low", "medium", "high"] as const;
export type GptImageComplexity = (typeof GPT_IMAGE_COMPLEXITIES)[number];

export interface OutputOptions {
  output_format: "png" | "jpeg" | "webp";
  response_format: "url" | "b64_json";
  watermark: boolean;
  /** GPT Image 2.6 输出质量；其它模型不持久化这两个字段。 */
  quality?: GptImageQuality;
  complexity?: GptImageComplexity;
}

export const DEFAULT_OUTPUT_OPTIONS: OutputOptions = { output_format: "png", response_format: "url", watermark: false };

/** 各请求形态的固定默认输出格式：WebP 只属于 GPT Image 2.6，普通 Seedream / Flash 与其它形态只认 PNG/JPEG。 */
function fixedOutputFormat(model: ModelCapability | null | undefined): OutputOptions["output_format"] {
  const fixed = model?.fixed_params?.output_format;
  if (isGptImageShape(model)) return fixed === "jpeg" || fixed === "webp" ? fixed : DEFAULT_OUTPUT_OPTIONS.output_format;
  return fixed === "jpeg" ? "jpeg" : DEFAULT_OUTPUT_OPTIONS.output_format;
}

/** 普通 Seedream / Flash 可选的输出格式；WebP 不是它们的合法取值，统一回落到能力表声明的固定默认。 */
function legacyOutputFormat(parsed: OutputOptions, base: OutputOptions): OutputOptions["output_format"] {
  return parsed.output_format === "webp" ? base.output_format : parsed.output_format;
}

/** 模型在能力表 fixed_params 里声明的默认输出选项；未声明字段沿用 DEFAULT_OUTPUT_OPTIONS。 */
export function defaultOutputOptions(model: ModelCapability | null | undefined): OutputOptions {
  const fixed = model?.fixed_params;
  const output_format = fixedOutputFormat(model);
  if (isGptImageShape(model)) {
    const quality = GPT_IMAGE_QUALITIES.includes(fixed?.quality as GptImageQuality) ? (fixed!.quality as GptImageQuality) : "auto";
    const complexity = GPT_IMAGE_COMPLEXITIES.includes(fixed?.complexity as GptImageComplexity) ? (fixed!.complexity as GptImageComplexity) : "high";
    return { output_format, response_format: "b64_json", watermark: false, quality, complexity };
  }
  if (isQwenImage35Shape(model)) {
    return { output_format, response_format: DEFAULT_OUTPUT_OPTIONS.response_format, watermark: false };
  }
  const watermark = typeof fixed?.watermark === "boolean" ? fixed.watermark : DEFAULT_OUTPUT_OPTIONS.watermark;
  return { output_format, response_format: DEFAULT_OUTPUT_OPTIONS.response_format, watermark };
}

/**
 * 按模型请求形态归一输出选项（发请求、快照、摘要、切模型、历史重跑共用同一口径）：
 * - 只有 GPT Image 2.6 允许 PNG / JPEG / WebP；
 * - Seedream / Flash 只允许 PNG / JPEG，WebP 回落到能力表固定默认；
 * - 其他形态只发固定格式，Qwen 之类最多只采纳 watermark。
 */
export function effectiveOutputOptions(model: ModelCapability | null | undefined, value?: OutputOptions): OutputOptions {
  const base = defaultOutputOptions(model);
  if (!value) return base;
  const parsed = outputOptions(value);
  if (isGptImageShape(model)) {
    return {
      output_format: parsed.output_format,
      response_format: "b64_json",
      watermark: false,
      quality: parsed.quality ?? base.quality!,
      complexity: parsed.complexity ?? base.complexity!,
    };
  }
  if (isFlashShape(model)) {
    return { output_format: legacyOutputFormat(parsed, base), response_format: parsed.response_format, watermark: parsed.watermark };
  }
  if (isSeedreamShape(model)) {
    return { output_format: legacyOutputFormat(parsed, base), response_format: "url", watermark: parsed.watermark };
  }
  if (isQwenImage35Shape(model)) {
    return { ...base, watermark: false };
  }
  return { ...base, watermark: parsed.watermark };
}

/**
 * 历史 task.json 重跑时的输出选项归一：以目标模型（上次提交所用的模型）重新解析，旧记录里的 WebP
 * 不会被带进普通 Seedream / Flash；目标仍适用的 JPEG、水印、quality / complexity 等保留。
 */
export function normalizedOutputOptionsForRegenerate(
  model: ModelCapability | null | undefined,
  value?: OutputOptions,
): OutputOptions | undefined {
  if (!value) return undefined;
  return model ? effectiveOutputOptions(model, value) : outputOptions(value);
}

export function sameOutputOptionsValue(a: OutputOptions, b: OutputOptions): boolean {
  return a.output_format === b.output_format && a.response_format === b.response_format && a.watermark === b.watermark && a.quality === b.quality && a.complexity === b.complexity;
}

export function outputOptions(value?: OutputOptions): OutputOptions {
  const options = value ?? DEFAULT_OUTPUT_OPTIONS;
  if (!["png", "jpeg", "webp"].includes(options.output_format) || !["url", "b64_json"].includes(options.response_format) || typeof options.watermark !== "boolean") throw new GatewayError("config", "输出选项无效");
  if (options.quality !== undefined && !GPT_IMAGE_QUALITIES.includes(options.quality)) throw new GatewayError("config", "GPT Image 质量选项无效");
  if (options.complexity !== undefined && !GPT_IMAGE_COMPLEXITIES.includes(options.complexity)) throw new GatewayError("config", "GPT Image 复杂度选项无效");
  return { ...options };
}

/** Seedream 提示词优化模式（optimize_prompt_options.mode）；官方仅支持 standard / fast，无关闭模式。 */
export const OPTIMIZE_PROMPT_MODES = ["standard", "fast"] as const;
export type OptimizePromptMode = (typeof OPTIMIZE_PROMPT_MODES)[number];

export function isOptimizePromptMode(value: unknown): value is OptimizePromptMode {
  return (OPTIMIZE_PROMPT_MODES as readonly unknown[]).includes(value);
}

/** 该模型支持的提示词优化模式列表（取能力表 optimize_prompt_modes，缺省从 fixed_params 推导）。 */
export function supportedOptimizePromptModes(model: ModelCapability | null | undefined): readonly OptimizePromptMode[] {
  if (!model) return [];
  if (model.optimize_prompt_modes) return model.optimize_prompt_modes;
  const opt = model.fixed_params?.optimize_prompt_options as { mode?: unknown } | undefined;
  return isOptimizePromptMode(opt?.mode) ? [opt.mode] : [];
}

/** 模型默认的提示词优化模式；不支持该参数的模型返回 null。 */
export function defaultOptimizePromptMode(model: ModelCapability | null | undefined): OptimizePromptMode | null {
  const opt = model?.fixed_params?.optimize_prompt_options as { mode?: unknown } | undefined;
  if (isOptimizePromptMode(opt?.mode)) return opt.mode;
  return supportedOptimizePromptModes(model)[0] ?? null;
}

export function effectiveOptimizePromptMode(model: ModelCapability, mode?: OptimizePromptMode): OptimizePromptMode | null {
  const supported = supportedOptimizePromptModes(model);
  const fallback = defaultOptimizePromptMode(model);
  if (supported.length === 0 || mode === undefined) return fallback;
  if (!isOptimizePromptMode(mode)) throw new GatewayError("config", "提示词优化模式无效");
  return supported.includes(mode) ? mode : fallback;
}

export interface GenerationInput {
  model: ModelCapability;
  /** 发送文本（发送计划的 text），原样作为请求里的提示文本。 */
  text: string;
  /** 走原生字段的负向提示词（发送计划的 nativeNegativePrompt）；null = 不发。 */
  nativeNegativePrompt: string | null;
  size: { width: number; height: number };
  /** 按发送序号排列；0 张 = 文生图。 */
  references: ReferenceImage[];
  /** 透明背景开关；只对能力表支持透明背景的模型生效。 */
  transparentBackground?: boolean;
  /** 链式编辑：本轮的输入来自上一轮输出（画板判定见 graph.chainedEdit）。 */
  chainedEdit?: boolean;
  /** 链式编辑时是否自动发送 background: "opaque"；缺省 true（既有行为）。 */
  chainedOpaqueBackground?: boolean;
  outputOptions?: OutputOptions;
  /** Seedream 提示词优化模式（off = 不传 optimize_prompt_options）；缺省取模型默认。 */
  optimizePromptMode?: OptimizePromptMode;
  layerDecomposition?: boolean;
  layerSize?: LayerSize;
  /** 拆分图层的输出张数；缺省用能力表该工作流的 default。未声明范围的工作流忽略它。 */
  layerMaxImages?: number;
  /** 拆分图层时顺带要回富文本 OCR（#178）；只对能力表声明 supported 的工作流生效。 */
  textRecognition?: boolean;
}

export type GeneratedImage = ({ kind: "url"; url: string } | { kind: "bytes"; bytes: Uint8Array }) & {
  layer?: LayerMetadata;
};

/** 请求体 background 的取值；null = 不发该字段，交给服务端默认 auto。 */
export type BackgroundMode = "transparent" | "opaque";

/**
 * 多轮链式编辑（#177）的背景默认值：用户显式开透明背景优先——那是用户对本轮的选择，
 * 由任务视图提示「之后的一致性可能下降」，不在这里静默改回；否则链式轮默认 opaque
 * （官方建议多轮编辑用不带透明通道的 RGB 图）。单轮生成不发 background，行为不变。
 */
export function backgroundMode(input: Pick<GenerationInput, "transparentBackground" | "chainedEdit" | "chainedOpaqueBackground" | "layerDecomposition">): BackgroundMode | null {
  if (input.layerDecomposition) return null;
  if (input.transparentBackground) return "transparent";
  if (input.chainedOpaqueBackground === false) return null;
  return input.chainedEdit ? "opaque" : null;
}

// ---- 请求构造 ----

function toBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  return btoa(binary);
}

/** 请求形态：怎么构造请求、怎么从响应里取出图。 */
interface RequestShape {
  build(input: GenerationInput): { path: string; body: Record<string, unknown> };
  parse(body: unknown): GeneratedImage[];
}

const dataUrl = (r: ReferenceImage) => `data:${r.mediaType};base64,${toBase64(r.bytes)}`;

/** qwen 系列：文生图与图片编辑统一走 generations 顶层字段，参考图按序进入 image。 */
const buildQwenImagesGenerations: RequestShape["build"] = (input) => {
  const { model, text, nativeNegativePrompt, size, references } = input;
  const native = nativeNegativePrompt ? { negative_prompt: nativeNegativePrompt } : {};
  const body: Record<string, unknown> = { model: model.model_id, prompt: text, ...native };
  // 其他形态只发固定格式：即使外部能力表把 fixed_params.output_format 写成 WebP，也归一到本形态的固定默认。
  const { output_format: fixedFormat, ...fixed } = model.fixed_params;
  const output = effectiveOutputOptions(model, input.outputOptions);
  Object.assign(body, { n: 1, size: `${size.width}x${size.height}` }, fixed);
  if (fixedFormat !== undefined) body.output_format = output.output_format;
  if (input.outputOptions !== undefined) body.watermark = output.watermark;
  if (references.length) body.image = references.map(dataUrl);
  return { path: TEXT_TO_IMAGE_PATH, body };
};

export function qwenImage35SizeError(model: ModelCapability, workflow: WorkflowName, size: { width: number; height: number }): string | null {
  const sizeRule = sizeRuleOf(model, workflow);
  const allowed = Object.values(sizeRule.tiers).some((ratios) => Object.values(ratios).some(([w, h]) => w === size.width && h === size.height));
  if (allowed || (sizeRule.custom !== null && withinPixelRange(sizeRule.custom, size.width, size.height))) return null;
  return `Qwen-Image-3.5 当前工作流不支持尺寸 ${size.width}x${size.height}`;
}

function assertQwenImage35Size(model: ModelCapability, workflow: WorkflowName, size: { width: number; height: number }): void {
  const error = qwenImage35SizeError(model, workflow, size);
  if (error) throw new GatewayError("config", error);
}

function assertQwenImage35References(model: ModelCapability, workflow: WorkflowName, references: readonly ReferenceImage[]): void {
  const maxReferences = maxReferencesOf(model, workflow);
  if (references.length > maxReferences) throw new GatewayError("config", `${model.display_name} 参考图最多 ${maxReferences} 张`);
  const rule = inputImageRuleOf(model, workflow);
  const violations = references.flatMap((ref) =>
    imageRuleViolations({ format: mediaFormatOf(ref.mediaType), bytes: ref.bytes.length, width: 0, height: 0 }, rule),
  );
  if (violations.length) throw new GatewayError("config", `Qwen-Image-3.5 参考图不合规：${violations[0]}`);
}

/**
 * qwen-image-3.5（2026-12-30 团队网关实测）：沿用 Qwen 顶层字段，只发已证实字段；
 * 3.5 不支持原生 negative_prompt，透明背景使用顶层 force_rgba=true。
 */
const buildQwenImage35Generations: RequestShape["build"] = (input) => {
  const { model, text, size, references } = input;
  const workflow = workflowFor(references.length);
  assertQwenImage35References(model, workflow, references);
  if (input.layerDecomposition) throw new GatewayError("config", "Qwen-Image-3.5 不支持图层拆分");
  if (input.nativeNegativePrompt) throw new GatewayError("config", "Qwen-Image-3.5 不支持原生负向提示词字段");
  const options = effectiveOutputOptions(model, input.outputOptions);
  if (input.transparentBackground) {
    if (!isSupported(model.transparent_background)) throw new GatewayError("config", "模型不支持透明背景");
    assertTransparentBackground(input, options);
  }
  assertQwenImage35Size(model, workflow, size);
  // 2026-12-30 实测只证明 watermark:false；不读取 fixed_params，也不接受外部覆盖为 true。
  const body: Record<string, unknown> = { model: model.model_id, prompt: text, n: 1, size: `${size.width}x${size.height}`, watermark: false };
  if (references.length) body.image = references.map(dataUrl);
  if (input.transparentBackground) body.force_rgba = true;
  return { path: TEXT_TO_IMAGE_PATH, body };
};

/**
 * Seedream 系列（#83 实测）：文生图与图片编辑都走 /v1/images/generations 顶层字段，
 * 参考图为顶层 image 的 data-URL 数组（按序即图N）；无原生负向字段（能力表标不支持，发送计划已把负向拼进发送文本）。
 */
const buildSeedreamImagesGenerations: RequestShape["build"] = (input) => {
  const { model, text, size, references } = input;
  const { optimize_prompt_options: fixedOptimize, output_format: fixedFormat, watermark: fixedWatermark, ...fixed } = model.fixed_params;
  const body: Record<string, unknown> = {
    model: model.model_id,
    prompt: text,
    size: `${size.width}x${size.height}`,
    response_format: "url",
    ...fixed,
    ...seedreamOutputFields(model, input, fixedFormat, fixedWatermark),
    ...seedreamOptimizeField(model, input, fixedOptimize !== undefined),
  };
  const background = seedreamBackgroundField(model, input);
  if (background !== null) body.background = background;
  if (references.length) body.image = references.map(dataUrl);
  return { path: TEXT_TO_IMAGE_PATH, body };
};

/** 普通 Seedream 不发 WebP：显式传入的 WebP 与历史重跑都按同一有效输出归一，回落模型固定默认。 */
function seedreamOutputFields(
  model: GenerationInput["model"],
  input: GenerationInput,
  fixedFormat: unknown,
  fixedWatermark: unknown,
): Record<string, unknown> {
  const opts = input.outputOptions ? effectiveOutputOptions(model, input.outputOptions) : null;
  const outputFormat = opts?.output_format ?? (fixedFormat !== undefined ? fixedOutputFormat(model) : undefined);
  const watermark = opts?.watermark ?? (typeof fixedWatermark === "boolean" ? fixedWatermark : undefined);
  return {
    ...(outputFormat !== undefined ? { output_format: outputFormat } : {}),
    ...(watermark !== undefined ? { watermark } : {}),
  };
}

function seedreamOptimizeField(model: GenerationInput["model"], input: GenerationInput, fixedOptimize: boolean): Record<string, unknown> {
  const mode = effectiveOptimizePromptMode(model, input.optimizePromptMode);
  if (mode === null) return {};
  if (mode === defaultOptimizePromptMode(model) && !fixedOptimize) return {};
  return { optimize_prompt_options: { mode } };
}

/** 透明背景只对能力表支持的模型发；opaque 是本形状的常规字段，链式编辑按需带上。 */
function seedreamBackgroundField(model: GenerationInput["model"], input: GenerationInput): string | null {
  const background = backgroundMode(input);
  if (background === "transparent" && !isSupported(model.transparent_background)) return null;
  return background;
}

/** 非拆分场景的生成尺寸必须在 921600–4624220 像素、宽高比 1/16–16 之间。 */
function flashGenerationSizeInvalid(input: GenerationInput): boolean {
  if (input.layerDecomposition) return false;
  return !withinPixelRange({ min_total_pixels: 921600, max_total_pixels: 4624220, min_aspect_ratio: 1 / 16, max_aspect_ratio: 16 }, input.size.width, input.size.height);
}

/** 参考图 MIME → 能力表里的格式名（小写，jpg 归一到 jpeg）。 */
function mediaFormatOf(mediaType: string): string {
  const subtype = mediaType.replace(/^image\//i, "").toLowerCase();
  return subtype === "jpg" ? "jpeg" : subtype;
}

/**
 * 拆分场景的参考图约束（#176）：张数、格式与字节上限全部取能力表该工作流的 layer_split 声明，
 * 没声明就沿用工作流级 / 模型级规则 —— 请求层不再写死 PNG / JPEG 或 30MB。
 */
function assertLayerSplitReferences(input: GenerationInput): void {
  if (!input.layerDecomposition) return;
  const workflow = workflowFor(input.references.length);
  const rule = inputImageRuleOf(input.model, workflow, "layer_split");
  const max = maxReferencesOf(input.model, workflow, "layer_split");
  if (input.references.length < 1) throw new GatewayError("config", "图层拆分需要一张参考图");
  if (input.references.length > max) throw new GatewayError("config", max === 1 ? "图层拆分只接受 1 张参考图" : `图层拆分最多 ${max} 张参考图`);
  // 判定与界面标黄、提交前快照同一个函数（imageRule.ts）；这里只知道 MIME 与字节，像素留给快照阶段。
  const violations = input.references.flatMap((reference) =>
    imageRuleViolations({ format: mediaFormatOf(reference.mediaType), bytes: reference.bytes.length, width: 0, height: 0 }, rule),
  );
  if (violations.length) throw new GatewayError("config", `图层拆分参考图不合规：${violations.join("；")}`);
}

function flashLayerSizeInvalid(input: GenerationInput): boolean {
  return input.layerDecomposition === true && !isLayerSize(input.layerSize ?? "auto");
}

/** 透明背景需要恰好一张已确认带 alpha 的参考图，且输出必须是 PNG（5.0 Flash 与 5.5 的编辑工作流）。 */
function assertAlphaReferenceTransparent(input: GenerationInput, options: ReturnType<typeof outputOptions>): void {
  if (input.references.length !== 1) throw new GatewayError("config", "透明背景需要恰好一张实际参考图");
  if (options.output_format !== "png") throw new GatewayError("config", "透明背景输出必须为 PNG");
  if (input.references[0].hasAlpha !== true) throw new GatewayError("config", "透明背景需要已确认带透明通道的参考图快照");
}

/**
 * 透明背景按能力表该工作流的 transparent_rule 判定（#182）：
 * native 的模型（Seedream 5.5 文生图）原生出 RGBA，不需要参考图，仍要求 PNG；
 * 其余沿用 5.0 Flash 的「恰好一张带 alpha 的参考图」。
 */
function assertTransparentBackground(input: GenerationInput, options: ReturnType<typeof outputOptions>): void {
  const workflow = workflowFor(input.references.length);
  const rule = transparentRuleOf(input.model, workflow);
  if (rule === "unsupported") throw new GatewayError("config", "当前工作流不支持透明背景");
  const sizeError = transparentSizeError(input.model, workflow, input.size);
  if (sizeError) throw new GatewayError("config", sizeError);
  if (rule !== "native") {
    assertAlphaReferenceTransparent(input, options);
    return;
  }
  // GPT Image 2.6 走独立 buildGptImage26（PNG/WebP）；此处原生透明路径只服务 Seedream，仍只允许 PNG。
  if (options.output_format !== "png") throw new GatewayError("config", "透明背景输出必须为 PNG");
}

/**
 * 拆分图层的输出张数（#175）：只有能力表为该工作流声明了范围才发。
 * 未声明的工作流（5.0 Flash / 5.0 Pro）请求体里不出现 max_images，行为与改动前一致。
 */
function layerMaxImagesOf(input: GenerationInput): number | undefined {
  if (!input.layerDecomposition) return undefined;
  const rule = layerMaxImagesRuleOf(input.model, workflowFor(input.references.length));
  if (!rule) return undefined;
  const value = input.layerMaxImages ?? rule.default;
  if (!Number.isInteger(value) || value < rule.min || value > rule.max) throw new GatewayError("config", `图层输出数量必须在 ${rule.min}–${rule.max} 之间`);
  return value;
}

/**
 * 拆分时的富文本 OCR（#178）：能力表该工作流声明 supported 才发；关掉时请求体里不出现
 * layer_decomposition_options。打开了却没声明的模型直接拦下 —— 与张数越界同口径，
 * 不静默丢掉用户的开关。
 */
function layerTextRecognitionOn(input: GenerationInput): boolean {
  if (!input.layerDecomposition || !input.textRecognition) return false;
  if (!textRecognitionSupported(input.model, workflowFor(input.references.length))) throw new GatewayError("config", "该模型的图层拆分不支持文字识别");
  return true;
}

/** Flash 请求体：拆分时 size 走图层尺寸，其余按像素尺寸拼；prompt 在拆分且为空时省略。 */
function flashRequestBody(input: GenerationInput, options: ReturnType<typeof outputOptions>, background: BackgroundMode | null, maxImages: number | undefined, textRecognition: boolean) {
  const optimizeMode = effectiveOptimizePromptMode(input.model, input.optimizePromptMode);
  return {
    model: input.model.model_id,
    ...(input.text.trim() || !input.layerDecomposition ? { prompt: input.text } : {}),
    size: input.layerDecomposition ? input.layerSize ?? "auto" : `${input.size.width}x${input.size.height}`,
    ...(input.layerDecomposition ? { layer_decomposition: true } : {}),
    ...(textRecognition ? { layer_decomposition_options: { text_recognition: true } } : {}),
    ...(maxImages === undefined ? {} : { max_images: maxImages }),
    ...options,
    ...(optimizeMode ? { optimize_prompt_options: { mode: optimizeMode } } : {}),
    ...(background ? { background } : {}),
    ...(input.references.length ? { image: input.references.map(dataUrl) } : {}),
  };
}

const buildFlashImagesGenerations: RequestShape["build"] = (input) => {
  if (input.references.length > 10) throw new GatewayError("config", "Flash 参考图最多 10 张");
  if (flashGenerationSizeInvalid(input)) throw new GatewayError("config", "Flash 生成尺寸超出范围");
  assertLayerSplitReferences(input);
  if (flashLayerSizeInvalid(input)) throw new GatewayError("config", "Flash 图层尺寸无效");
  // Flash 请求体的 output_format / response_format / watermark 一律取有效输出；WebP 不进入普通模型请求。
  const options = effectiveOutputOptions(input.model, input.outputOptions);
  if (input.transparentBackground) assertTransparentBackground(input, options);
  return { path: TEXT_TO_IMAGE_PATH, body: flashRequestBody(input, options, backgroundMode(input), layerMaxImagesOf(input), layerTextRecognitionOn(input)) };
};

/**
 * MOSS 文生图（#300，2026-12-23 夹具）：仅发实测字段，固定单张 url 输出与 output_watermark.enabled=false；
 * 不盲铺 fixed_params，避免覆盖文件注入未证实的 watermark / n / response_format / negative_prompt / image。
 */
function assertMossTextOnly(input: GenerationInput): void {
  if (input.references.length > 0) throw new GatewayError("config", "MOSS 仅支持文生图，不接受参考图");
  if (input.layerDecomposition || input.transparentBackground) throw new GatewayError("config", "MOSS 不支持图层拆分或透明背景");
  if (input.nativeNegativePrompt) throw new GatewayError("config", "MOSS 未开放原生负向提示词字段");
}

function mossSizeText(model: ModelCapability, size: { width: number; height: number }): string | null {
  const rule = sizeRuleOf(model, "text_to_image");
  for (const ratios of Object.values(rule.tiers)) {
    for (const [w, h] of Object.values(ratios)) {
      if (w === size.width && h === size.height) return `${w}x${h}`;
    }
  }
  // custom 非空时接受满足官方边界（16 倍数、边长与总像素范围）的非预设尺寸，与 size.ts resolveSize 口径一致
  if (rule.custom !== null && size.width % PIXEL_STEP === 0 && size.height % PIXEL_STEP === 0 && withinPixelRange(rule.custom, size.width, size.height)) {
    return `${size.width}x${size.height}`;
  }
  return null;
}

const buildMossImagesGenerations: RequestShape["build"] = (input) => {
  assertMossTextOnly(input);
  const size = mossSizeText(input.model, input.size);
  if (size === null) throw new GatewayError("config", "MOSS 生成尺寸不在模型允许尺寸范围内");
  return {
    path: TEXT_TO_IMAGE_PATH,
    body: {
      model: input.model.model_id,
      prompt: input.text,
      size,
      n: 1,
      response_format: "url",
      output_watermark: { enabled: false },
    },
  };
};

export const GPT_IMAGE_SHAPE = "gpt_image_2_6";

function assertGptImageInput(input: GenerationInput): void {
  if (input.references.length > 16) throw new GatewayError("config", "GPT Image 参考图最多 16 张");
  if (input.layerDecomposition) throw new GatewayError("config", "GPT Image 不支持图层拆分");
  if (input.nativeNegativePrompt) throw new GatewayError("config", "GPT Image 未开放原生负向提示词字段");
}

function assertGptTransparentOptions(input: GenerationInput, options: ReturnType<typeof outputOptions>): void {
  if (!input.transparentBackground) return;
  if (!isSupported(input.model.transparent_background)) throw new GatewayError("config", "模型不支持透明背景");
  if (options.output_format !== "png" && options.output_format !== "webp") throw new GatewayError("config", "透明背景输出必须为 PNG 或 WebP");
}

function gptImageBody(input: GenerationInput, size: string, options: ReturnType<typeof outputOptions>): Record<string, unknown> {
  const body: Record<string, unknown> = {
    model: input.model.model_id,
    prompt: input.text,
    n: 1,
    size,
    output_format: options.output_format,
    quality: options.quality,
    complexity: options.complexity,
  };
  if (input.transparentBackground) body.background = "transparent";
  return body;
}

function gptImageRequest(input: GenerationInput, body: Record<string, unknown>): { path: string; body: Record<string, unknown> } {
  if (input.references.length === 0) return { path: TEXT_TO_IMAGE_PATH, body };
  body.images = input.references.map((reference) => ({ image_url: dataUrl(reference) }));
  body.store = false;
  return { path: "/v1/images/edits", body };
}

/** GPT Image 2.6：只发官方 JSON 字段；参考图决定 generations / edits，绝不复用 Seedream 或 MOSS 的字段。 */
const buildGptImage26: RequestShape["build"] = (input) => {
  assertGptImageInput(input);
  const workflow = workflowFor(input.references.length);
  const rule = sizeRuleOf(input.model, workflow);
  const size = gptImageSize(input, rule);
  if (!size) throw new GatewayError("config", "GPT Image 生成尺寸超出模型允许范围");
  const options = effectiveOutputOptions(input.model, input.outputOptions);
  assertGptTransparentOptions(input, options);
  return gptImageRequest(input, gptImageBody(input, size, options));
};

function gptImageSize(input: GenerationInput, rule: import("./capabilities").SizeRule): string | null {
  for (const ratios of Object.values(rule.tiers)) {
    for (const [w, h] of Object.values(ratios)) {
      if (w === input.size.width && h === input.size.height) return `${w}x${h}`;
    }
  }
  // 与 size.ts resolveSize 同一口径：正整数、16 倍数、单边上限、宽高比与总像素全过才发自定义 WxH。
  const resolved = resolveSize(rule, { tier: null, ratio: null, width: input.size.width, height: input.size.height });
  return resolved ? `${resolved.width}x${resolved.height}` : null;
}

const FLASH_SHAPE = "seedream_flash_images_generations";
const SEEDREAM_PRO_SHAPE = "seedream_images_generations";

/** 模型是否走 Flash 请求形态（参考图、透明背景、图层拆分等 Flash 专有规则都以此为准）。 */
export function isFlashShape(model: ModelCapability | null | undefined): model is ModelCapability {
  return !!model && !isQwenImage35Protocol(model) && model.request_shape === FLASH_SHAPE;
}

/** 模型是否走 Seedream 请求形态（5.0 Flash / 5.5 / 5.0 pro），支持输出格式、水印与提示词优化参数。 */
export function isSeedreamShape(model: ModelCapability | null | undefined): model is ModelCapability {
  return !!model && !isQwenImage35Protocol(model) && (model.request_shape === FLASH_SHAPE || model.request_shape === SEEDREAM_PRO_SHAPE);
}

/** GPT Image 2.6 独立形态：输出参数与响应协议均不复用 Seedream / MOSS。 */
export function isGptImageShape(model: ModelCapability | null | undefined): model is ModelCapability {
  return !!model && !isQwenImage35Protocol(model) && model.request_shape === GPT_IMAGE_SHAPE;
}

/** 界面是否开放 watermark 开关（Seedream 全系与在 fixed_params 声明 watermark 的既有 Qwen 3.0 系列）；Qwen 3.5 固定发送 false。 */
export function supportsWatermarkParam(model: ModelCapability | null | undefined): boolean {
  if (!model || isQwenImage35Protocol(model)) return false;
  return typeof model.fixed_params.watermark === "boolean" || isSeedreamShape(model);
}

/** Qwen-Image-3.5 独立形态：只读顶层 data[0].url，固定 watermark:false，透明仅文生图。 */
export function isQwenImage35Shape(model: ModelCapability | null | undefined): model is ModelCapability {
  return isQwenImage35Protocol(model);
}

/** 按能力表 request_shape 选择请求形态。 */
const REQUEST_SHAPES: Record<string, RequestShape> = {
  [FLASH_SHAPE]: { build: buildFlashImagesGenerations, parse: parseFlashImage },
  qwen_images_edits: { build: buildQwenImagesGenerations, parse: parseGeneratedImages },
  [QWEN_IMAGE_35_SHAPE]: { build: buildQwenImage35Generations, parse: parseQwenImage35 },
  seedream_images_generations: { build: buildSeedreamImagesGenerations, parse: parseImageUrls },
  moss_images_generations: { build: buildMossImagesGenerations, parse: parseMossImage },
  [GPT_IMAGE_SHAPE]: { build: buildGptImage26, parse: parseGptImage26 },
};

export function isRequestShapeImplemented(model: ModelCapability): boolean {
  return protocolShapeOf(model) in REQUEST_SHAPES;
}

function requestShapeOf(model: ModelCapability): RequestShape {
  const shape = REQUEST_SHAPES[protocolShapeOf(model)];
  if (!shape) throw new GatewayError("config", `模型 ${model.display_name} 的请求形态（${model.request_shape}）尚未实现`);
  return shape;
}

/**
 * 同步纯构造入口：不做异步图片解码或拟合，调用方须传入已验证/已拟合的引用。
 * 这里只能校验协议字段、参考图张数、媒体类型与字节上限；实际宽高、比例、透明像素等事实
 * 只能在 prepareJob / prepareRegenerate 的 imageCodec 拟合与严格解码之后校验，或由已验证快照提供。
 * UI 预览传入的 1 字节 placeholder 不是可发送引用。
 */
export function buildGenerationRequest(input: GenerationInput): { path: string; body: Record<string, unknown> } {
  return requestShapeOf(input.model).build(input);
}

// ---- 发送与错误映射 ----

/** 用户既可填 https://host，也可填 https://host/v1；base 已带 /v1 时避免拼出 /v1/v1。 */
export function gatewayEndpoint(baseUrl: string, path: string): string {
  const base = baseUrl.trim().replace(/\/+$/, "");
  const normalizedPath = path.startsWith("/") ? path : `/${path}`;
  if (/\/v1$/i.test(base) && normalizedPath.toLowerCase().startsWith("/v1/")) return `${base}${normalizedPath.slice(3)}`;
  return `${base}${normalizedPath}`;
}

export function redactGatewayText(text: string, config: GatewayConfig): string {
  const safe = config.apiKey ? text.split(config.apiKey).join("[REDACTED]") : text;
  return redactSourceAddress(safe, config.baseUrl);
}

export function gatewayRequestId(id: string | null, config: GatewayConfig): string | null {
  return id && redactGatewayText(id, config) === id ? id : null;
}

/** 未配置时直接给出可执行的提示，不必等网络层报错。 */
function requireGatewayConfig(config: GatewayConfig): void {
  if (!config.baseUrl.trim()) throw new GatewayError("config", "未配置网关基础地址，请在高级设置中填写");
  if (!config.apiKey && !config.managedCredential) throw new GatewayError("config", "未配置 API 密钥，请在高级设置中填写");
}

function requestHeaders(config: GatewayConfig, body: unknown): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json", ...(config.managedCredential ? {} : { Authorization: `Bearer ${config.apiKey}` }) };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return headers;
}

/** 错误响应可能不是 JSON；解析失败留给状态码处理。 */
function parseResponseText(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** 网关原文可能回显请求内容：截短，只留定位问题所需的开头。 */
function httpFailure(response: FetchResponse, parsed: unknown, config: GatewayConfig, requestId: string | null): GatewayError {
  const error = (parsed as { error?: { code?: unknown; message?: unknown } } | undefined)?.error;
  const code = typeof error?.code === "string" ? error.code : "";
  const message = typeof error?.message === "string" ? error.message : "";
  const detail = gatewayErrorDetail(response.status, code, message, config);
  return new GatewayError(categoryForStatus(response.status), detail, response.status, requestId);
}

export function gatewayErrorDetail(status: number, code: string, message: string, config: GatewayConfig): string {
  const reason = code && !message.includes(code) ? [code, message].filter(Boolean).join("：") : message;
  const detail = redactGatewayText(reason, config).slice(0, 120);
  return detail ? `HTTP ${status}：${detail}` : `HTTP ${status}`;
}

function buildFetchSource(config: GatewayConfig): FetchSource | undefined {
  if (!config.sourcePrefix) return undefined;
  return {
    prefix: config.sourcePrefix,
    baseUrl: config.baseUrl,
    ...(!config.managedCredential && config.apiKey ? { draftApiKey: config.apiKey } : {}),
    ...(config.expectedBaseUrl ? { expectedBaseUrl: config.expectedBaseUrl } : {}),
    ...(config.expectedCredentialRevision ? { expectedCredentialRevision: config.expectedCredentialRevision } : {}),
  };
}

async function fetchGatewayResponse(
  config: GatewayConfig,
  method: string,
  path: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<FetchResponse> {
  const source = buildFetchSource(config);
  try {
    return await config.fetch(gatewayEndpoint(config.baseUrl, path), {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
      ...(source ? { source } : {}),
    });
  } catch (e) {
    // 壳层原文已带「无法连接网关：」前缀，别再叠一次——重复前缀会让人以为有两种错误。
    const reason = errorText(e).replace(/^无法连接网关：/, "");
    throw new GatewayError("network", redactGatewayText(`无法连接网关：${reason}`, config));
  }
}

async function send(config: GatewayConfig, method: string, path: string, body?: unknown): Promise<{ body: object; requestId: string | null }> {
  requireGatewayConfig(config);
  const response = await fetchGatewayResponse(config, method, path, requestHeaders(config, body), body);
  const requestId = gatewayRequestId(response.headers.get("X-Oneapi-Request-Id"), config);
  const text = await response.text().catch(() => "");
  const parsed = parseResponseText(text);
  if (response.status >= 400) throw httpFailure(response, parsed, config, requestId);
  if (typeof parsed !== "object" || parsed === null) {
    throw new GatewayError("invalid_response", "网关返回了无法解析的响应", response.status, requestId);
  }
  return { body: parsed, requestId };
}

/** 连接测试与模型发现：GET /v1/models 的 data[].id。 */
export async function listModels(config: GatewayConfig): Promise<string[]> {
  const body = (await send(config, "GET", MODELS_PATH)).body as { data?: unknown };
  if (!Array.isArray(body.data)) throw new GatewayError("invalid_response", "模型列表响应缺少 data");
  return body.data.flatMap((m) => (typeof m?.id === "string" ? [m.id] : []));
}

function decodeBase64(value: string): Uint8Array | null {
  const token = value.startsWith("data:") ? value.slice(value.indexOf(";base64,") + ";base64,".length) : value;
  if (value.startsWith("data:") && !value.includes(";base64,")) return null;
  if (!/^[A-Za-z0-9+/\s]+=*$/.test(token)) return null;
  try {
    return Uint8Array.from(atob(token.replace(/\s/g, "")), (c) => c.charCodeAt(0));
  } catch {
    return null;
  }
}

/** 出图真源 metadata.output.choices[].message.content[].image，兼容临时 URL 与 base64（契约「当前结论」）。 */
/** 图层字段的合成形状待 #83 确认：z_index 数字、bounding_box 数字数组，缺一不算图层。 */
function generatedLayerOf(item: any) {
  const zIndex = typeof item?.z_index === "number" ? item.z_index : null;
  const box = Array.isArray(item?.bounding_box) && item.bounding_box.every((n: unknown) => typeof n === "number") ? (item.bounding_box as number[]) : null;
  return zIndex !== null && box !== null ? { z_index: zIndex, bounding_box: box } : undefined;
}

/** 一条 content 项 → 一张图；没有可用的 image 字段时返回 null。 */
function generatedImageOf(item: any): GeneratedImage | null {
  const image = item?.image;
  if (typeof image !== "string" || !image) return null;
  const layer = generatedLayerOf(item);
  if (/^https?:\/\//i.test(image)) return { kind: "url", url: image, ...(layer ? { layer } : {}) };
  const bytes = decodeBase64(image);
  return bytes ? { kind: "bytes", bytes, ...(layer ? { layer } : {}) } : null;
}

/** 一条 choice 展开成它包含的图；content 不是数组时为空。 */
function generatedChoiceImages(choice: any): GeneratedImage[] {
  const content = choice?.message?.content;
  if (!Array.isArray(content)) return [];
  return content.flatMap((item: any) => {
    const image = generatedImageOf(item);
    return image ? [image] : [];
  });
}

/** qwen-image-3.5 严格只读顶层 data 单项 url：顶层与 data[0] 均拒绝自有 error / b64_json，忽略 metadata 中任何结果。 */
function parseQwenImage35(body: unknown): GeneratedImage[] {
  if (!plainObject(body) || hasForbiddenOwnKeys(body)) {
    throw new GatewayError("invalid_response", "Qwen-Image-3.5 响应结构无效");
  }
  const data = body.data;
  if (!Array.isArray(data) || data.length !== 1) throw new GatewayError("invalid_response", "Qwen-Image-3.5 必须返回恰好一张图片");
  const url = urlOnlyItem(data[0]);
  if (url === null) throw new GatewayError("invalid_response", "Qwen-Image-3.5 响应 data[0] 必须包含合法 HTTP(S) URL");
  return [{ kind: "url", url }];
}

export function parseGeneratedImages(body: unknown): GeneratedImage[] {
  const choices = (body as { metadata?: { output?: { choices?: unknown } } })?.metadata?.output?.choices;
  if (!Array.isArray(choices)) return [];
  return choices.flatMap(generatedChoiceImages);
}

/** OpenAI 形态出图：顶层 data[].url（Seedream，契约 2026-09-17）。 */
export function parseImageUrls(body: unknown): GeneratedImage[] {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data)) return [];
  return data.flatMap((item): GeneratedImage[] => (typeof item?.url === "string" && /^https?:\/\//i.test(item.url) ? [{ kind: "url", url: item.url }] : []));
}

/** 一张 Flash 图片项：既没有合格 url 也没有合格 b64_json，或同时给了两者，都不算有效响应。 */
function flashItemInvalid(item: any): boolean {
  if (!item || typeof item !== "object" || item.error) return true;
  return item.url !== undefined && item.b64_json !== undefined;
}

/** 一张 Flash 图片项的载荷：优先 http(s) 地址，其次 base64；都没有时返回 null。 */
function flashItemPayload(item: any): GeneratedImage | null {
  if (typeof item.url === "string" && /^https?:\/\//i.test(item.url)) return { kind: "url", url: item.url };
  const bytes = typeof item.b64_json === "string" ? decodeBase64(item.b64_json) : null;
  return bytes?.length ? { kind: "bytes", bytes } : null;
}

function parseFlashImage(body: unknown): GeneratedImage[] {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data) || data.length !== 1) throw new GatewayError("invalid_response", "Flash 普通生成必须返回恰好一张图片");
  const item = data[0];
  if (flashItemInvalid(item)) throw new GatewayError("invalid_response", "Flash 图片响应无效");
  const image = flashItemPayload(item);
  if (!image) throw new GatewayError("invalid_response", "Flash 图片响应无效");
  return [image];
}

/**
 * 严格 http(s) URL 守卫（MOSS / Qwen 3.5）：必须显式以 http:// 或 https:// 开头且紧跟非空 authority（非 / ? #），
 * 所有 % 后必须是两位十六进制转义，且 WHATWG 规范化后与原串完全一致（u.href === value）。
 * 拒绝会被浏览器自动补齐/改写（如 https:host、https:/host、反斜杠、../、控制字符）的地址，
 * 确保解析通过的字符串就是交给 Go net/url / http.NewRequest 下载的同一字符串。
 */
function strictHttpUrl(value: unknown): string | null {
  if (typeof value !== "string" || !/^https?:\/\/[^/?#]/i.test(value) || /%(?![0-9A-Fa-f]{2})/.test(value)) return null;
  try {
    const href = new URL(value).href;
    return href === value ? href : null;
  } catch {
    return null;
  }
}

/** URL 里的控制字符与各种空白（C0 / C1 / Unicode 空格）：WHATWG 会静默裁掉或转义，一律拒绝。 */
const URL_CONTROL_OR_SPACE = /[\\\u0000-\u0020\u007f-\u009f\u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]/;

function gptAuthorityParts(rawAuthority: string): { host: string; port: string | undefined } | null {
  if (!rawAuthority || rawAuthority.includes("@")) return null;
  const match = /^(\[[0-9A-Fa-f:.]+\]|[^:[\]]+)(?::(\d*))?$/.exec(rawAuthority);
  return match ? { host: match[1], port: match[2] } : null;
}

function gptPortEquivalent(scheme: string, rawPort: string | undefined, parsedPort: string): boolean {
  if (rawPort === undefined) return parsedPort === "";
  // 端口只接受无前导零的十进制正整数；WHATWG 对 0443、空端口、+443 之类的改写都算非等价。
  if (!/^[1-9]\d*$/.test(rawPort) || rawPort !== String(Number(rawPort)) || Number(rawPort) > 65535) return false;
  const defaultPort = scheme === "https" ? "443" : "80";
  return rawPort === defaultPort ? parsedPort === "" : parsedPort === rawPort;
}

/** 原始 authority 是否与 WHATWG 解析结果安全等价：只允许主机 ASCII 大小写与显式默认端口被规范化。 */
function gptAuthorityEquivalent(scheme: string, rawAuthority: string, parsed: URL): boolean {
  const parts = gptAuthorityParts(rawAuthority);
  if (!parts) return false;
  if (parts.host.toLowerCase() !== parsed.hostname.toLowerCase()) return false;
  return gptPortEquivalent(scheme, parts.port, parsed.port);
}

function gptUrlSyntaxValid(value: unknown): value is string {
  return typeof value === "string"
    && /^(https?):\/\//i.test(value)
    && !URL_CONTROL_OR_SPACE.test(value)
    && !/%(?![0-9A-Fa-f]{2})/.test(value);
}

function parseGptUrl(value: string): URL | null {
  try {
    const parsed = new URL(value);
    return (parsed.protocol === "http:" || parsed.protocol === "https:") && parsed.hostname ? parsed : null;
  } catch {
    return null;
  }
}

function splitAtFirst(value: string, separator: string): [string, string] {
  const at = value.indexOf(separator);
  return at < 0 ? [value, ""] : [value.slice(0, at), value.slice(at)];
}

function gptAuthorityAndTail(afterScheme: string): { authority: string; tail: string } {
  const end = afterScheme.search(/[/?#]/);
  return end < 0 ? { authority: afterScheme, tail: "" } : { authority: afterScheme.slice(0, end), tail: afterScheme.slice(end) };
}

function gptTailEquivalent(rawTail: string, parsed: URL): boolean {
  const [beforeHash, rawHash] = splitAtFirst(rawTail, "#");
  const [rawPath, rawQuery] = splitAtFirst(beforeHash, "?");
  // 空路径由 WHATWG 补成「/」，请求目标相同；其余路径 / 查询 / 片段必须逐字保真（含签名编码的大小写）。
  const pathEquivalent = rawPath === "" ? parsed.pathname === "/" : parsed.pathname === rawPath;
  return pathEquivalent && parsed.search === rawQuery && parsed.hash === rawHash;
}

/**
 * GPT Image 2.6 响应 URL 的安全归一：显式 http(s):// + 合法 authority；接受主机大小写与显式默认端口等价，
 * 拒绝用户信息、反斜杠、控制字符/空白与非法 % 转义。归一后逐字校验路径、查询与片段：点段、被 WHATWG
 * 重编码的字符或签名查询变化都不等价；唯一允许的其它改写是空路径补成「/」。返回交给下载器的规范化地址。
 */
function gptImageHttpUrl(value: unknown): string | null {
  if (!gptUrlSyntaxValid(value)) return null;
  const scheme = value.slice(0, value.indexOf(":")).toLowerCase();
  const parsed = parseGptUrl(value);
  if (!parsed) return null;
  const { authority, tail } = gptAuthorityAndTail(value.slice(scheme.length + 3));
  if (!gptAuthorityEquivalent(scheme, authority, parsed)) return null;
  return gptTailEquivalent(tail, parsed) ? parsed.href : null;
}

function hasForbiddenOwnKeys(obj: Record<string, unknown>): boolean {
  return Object.prototype.hasOwnProperty.call(obj, "error") || Object.prototype.hasOwnProperty.call(obj, "b64_json");
}

/** 严格单 url 项（MOSS / Qwen 3.5 共用）：自有属性 error 或 b64_json 存在（含 null/false/0/""）即拒绝。 */
function urlOnlyItem(item: unknown): string | null {
  if (!plainObject(item) || hasForbiddenOwnKeys(item)) return null;
  return strictHttpUrl(item.url);
}

/** MOSS 单次严格恰好一张合法 http(s) URL（2026-12-23 夹具证实仅返回 url）；空、多、坏项明确失败。 */
function parseMossImage(body: unknown): GeneratedImage[] {
  const data = (body as { data?: unknown }).data;
  if (!Array.isArray(data) || data.length !== 1) throw new GatewayError("invalid_response", "MOSS 文生图必须返回恰好一张图片");
  const url = urlOnlyItem(data[0]);
  if (url === null) throw new GatewayError("invalid_response", "MOSS 图片响应必须包含单个合法 http(s) URL");
  return [{ kind: "url", url }];
}

function parseGptImage26(body: unknown): GeneratedImage[] {
  const data = (body as { data?: unknown })?.data;
  if (!Array.isArray(data) || data.length !== 1) throw new GatewayError("invalid_response", "GPT Image 必须返回恰好一张图片");
  const item = data[0];
  if (!plainObject(item) || Object.prototype.hasOwnProperty.call(item, "error")) throw new GatewayError("invalid_response", "GPT Image 响应项无效");
  if ("b64_json" in item) {
    const bytes = typeof item.b64_json === "string" ? decodeBase64(item.b64_json) : null;
    if (!bytes?.length) throw new GatewayError("invalid_response", "GPT Image 响应的 b64_json 无法解码");
    return [{ kind: "bytes", bytes }];
  }
  const url = gptImageHttpUrl(item.url);
  if (url !== null) return [{ kind: "url", url }];
  throw new GatewayError("invalid_response", "GPT Image 响应缺少合法 b64_json 或 URL");
}

/** 图层响应最多容纳 base + 16 层；不合法的形状统一抛同一句错误。 */
function flashLayerFailure(): never {
  throw new GatewayError("invalid_response", "Flash 图层身份、层序或定位信息无效");
}

function flashLayerCountValid(data: unknown): data is any[] {
  return Array.isArray(data) && data.length >= 1 && data.length <= 17;
}

/** 单个图层的身份、层号与定位是否合法；层号重复也算不合法。 */
function flashLayerIdentityInvalid(item: any, seen: Set<number>): boolean {
  if (!item || !Number.isInteger(item.z_index)) return true;
  if (item.z_index < 0 || item.z_index > 16 || seen.has(item.z_index)) return true;
  return item.z_index > 0 && !validLayerBox(item.bounding_box);
}

function flashLayerLabelInvalid(item: any): boolean {
  const nameBad = item.name !== undefined && typeof item.name !== "string";
  const descriptionBad = item.description !== undefined && typeof item.description !== "string";
  return nameBad || descriptionBad;
}

/** 图层的附加身份字段：只带上响应里真正给了的字段，缺省的不留空值。 */
function flashLayerMeta(item: any) {
  const text = textRecognitionOf(item.text_recognition);
  return {
    z_index: item.z_index,
    ...(item.bounding_box !== undefined ? { bounding_box: item.bounding_box } : {}),
    ...(item.name !== undefined ? { name: item.name } : {}),
    ...(item.description !== undefined ? { description: item.description } : {}),
    ...(text === undefined ? {} : { text_recognition: text }),
  };
}

function flashLayerOf(item: any, seen: Set<number>): GeneratedImage {
  if (flashLayerIdentityInvalid(item, seen)) flashLayerFailure();
  seen.add(item.z_index);
  if (flashLayerLabelInvalid(item)) flashLayerFailure();
  return { ...parseFlashImage({ data: [item] })[0], layer: flashLayerMeta(item) };
}

/** 层号必须从 0 起连续：有 0，且每个大于 0 的层号都有前一层。 */
function flashLayersContiguous(seen: Set<number>): boolean {
  if (!seen.has(0)) return false;
  return [...seen].every((n) => n === 0 || seen.has(n - 1));
}

function parseFlashLayers(body: unknown): GeneratedImage[] {
  const data = (body as { data?: unknown })?.data;
  if (!flashLayerCountValid(data)) flashLayerFailure();
  const seen = new Set<number>();
  const images = data.map((item): GeneratedImage => flashLayerOf(item, seen));
  if (!flashLayersContiguous(seen)) flashLayerFailure();
  return images.sort((a, b) => a.layer!.z_index - b.layer!.z_index);
}

/** 提交一个生成任务；图层拆分仍是一项生成结果。 */
export async function generate(config: GatewayConfig, input: GenerationInput): Promise<{ images: GeneratedImage[]; requestId: string | null }> {
  const shape = requestShapeOf(input.model);
  const { path, body } = buildGenerationRequest(input);
  const response = await send(config, "POST", path, body);
  const images = input.layerDecomposition && isFlashShape(input.model) ? parseFlashLayers(response.body) : shape.parse(response.body);
  if (!images.length) throw new GatewayError("invalid_response", "网关没有返回图片", 200, response.requestId);
  return { images, requestId: response.requestId };
}

/** 取结果图字节；临时地址下载不带网关鉴权头。 */
export async function fetchResultImage(fetch: FetchLike, image: GeneratedImage, retryable = true): Promise<Uint8Array> {
  if (image.kind === "bytes") return image.bytes;
  let response: FetchResponse;
  try {
    response = await fetch(image.url, { method: "GET", headers: { Accept: "image/*" } });
  } catch (e) {
    // 不带原始错误：可能含临时签名地址。
    throw new GatewayError("network", "下载结果图失败：网络不可达", null, null, retryable);
  }
  if (response.status >= 400) throw new GatewayError(categoryForStatus(response.status), `下载结果图失败：HTTP ${response.status}`, response.status, null, retryable);
  let bytes: Uint8Array;
  try { bytes = new Uint8Array(await response.arrayBuffer()); }
  catch { throw new GatewayError("network", "下载结果图失败：无法读取响应", null, null, retryable); }
  if (!bytes.length) throw new GatewayError("invalid_response", "下载结果图为空", null, null, retryable);
  return bytes;
}
