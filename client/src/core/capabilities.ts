// 模型能力表：模型决定能力，能力决定生成任务节点上露出的端口、开关与分辨率档。
// 内置 JSON + 同 schema 覆盖文件，按 model_id 整条合并；不按模型名猜能力。
import type { RegionRender } from "./board";
import builtinJson from "./capabilities.builtin.json";
import {
  checkModelPricing,
  mergeModelPricing,
  type ImageModelPricing,
  type ImagePricingTier,
  type ModelPricing,
  type VideoModelPricing,
} from "./pricingSchema";
import {
  checkVideoCapability,
  MEDIA_TYPE_LABELS,
  normalizeVideoModel,
  untestedVideoCapabilities,
  type MediaType,
  type VideoCapability,
  type VideoResolution,
  type VideoWorkflow,
} from "./videoCapability";
import { parseSourceModel, qualifySourceModel, upstreamModelId } from "./modelSources";

export { MEDIA_TYPE_LABELS };
export type {
  ImageModelPricing,
  ImagePricingTier,
  MediaType,
  ModelPricing,
  VideoCapability,
  VideoModelPricing,
  VideoResolution,
  VideoWorkflow,
};

export const CAPABILITY_FORMAT_VERSION = 1;

export const RETIRED_LITE_MODEL = "doubao-seedream-5-0-lite-260128";
export const LITE_RETIRED_HINT = "Lite 已停用，请切换到 Flash";
export const isRetiredModel = (modelId: string): boolean => {
  try {
    return upstreamModelId(modelId) === RETIRED_LITE_MODEL;
  } catch {
    return false;
  }
};

/** 三态：待测在 UI 上等同不支持，仅在模型说明浮层列出。 */
export type TriState = "supported" | "unsupported" | "untested";
export type Tier = "flagship" | "economy";
export type WorkflowName = "text_to_image" | "image_edit";

/**
 * 透明背景怎么落地（#182）：按**工作流**声明，不再写死在请求构造里。
 * - native：模型原生出 RGBA，不需要参考图（Seedream 5.5 文生图）
 * - alpha_reference：必须恰好一张已确认带透明通道的参考图（Seedream 5.0 Flash 的全部工作流）
 * - unsupported：该工作流不支持 / 未实测透明背景，界面不开放透明开关
 * 未声明时按 alpha_reference 处理——那是既有行为，也是更严格的一侧。
 */
export type TransparentRule = "native" | "alpha_reference" | "unsupported";

export const TIER_LABELS: Record<Tier, string> = { flagship: "旗舰", economy: "经济" };

export type ModelCategory = "image_flagship" | "image_economy" | "video";

/** 分类完整文案的唯一来源：能力表分组与模型选择器的筛选、候选行共用同一份定义。 */
export const MODEL_CATEGORY_LABELS: Readonly<Record<ModelCategory, string>> = {
  image_flagship: `${MEDIA_TYPE_LABELS.image} · ${TIER_LABELS.flagship}`,
  image_economy: `${MEDIA_TYPE_LABELS.image} · ${TIER_LABELS.economy}`,
  video: MEDIA_TYPE_LABELS.video,
};

export function modelCategoryOf(mediaType: MediaType, tier: Tier | null): ModelCategory {
  if (mediaType === "video") return "video";
  return tier === "flagship" ? "image_flagship" : "image_economy";
}

export interface InputImageRule {
  formats: string[];
  max_bytes: number | null;
  min_total_pixels: number | null;
  max_total_pixels: number | null;
  min_short_edge: number | null;
  min_aspect_ratio: number | null;
  max_aspect_ratio: number | null;
  /** 可选单边边长下限 / 上限（正整数）；缺省 / null 表示不限制单边。 */
  min_edge?: number | null;
  max_edge?: number | null;
}

export interface PixelRange {
  min_total_pixels: number | null;
  max_total_pixels: number | null;
  min_aspect_ratio: number | null;
  max_aspect_ratio: number | null;
  /** 可选单边边长下限（正整数）；缺省 / null 表示不限制单边。 */
  min_edge?: number | null;
  /** 可选单边边长上限（正整数）；缺省 / null 表示不限制单边。 */
  max_edge?: number | null;
  /** 可选宽高步长（正整数，如 16）：声明后自定义像素宽高都必须是它的整数倍；缺省 / null 表示不限制。 */
  step?: number | null;
}

export interface SizeRule {
  /** 分辨率档 → 宽高比 → [宽, 高]；对象键顺序即下拉顺序。 */
  tiers: Record<string, Record<string, [number, number]>>;
  custom: PixelRange | null;
}

/**
 * 图层拆分的输出张数约束（#175）：只有声明了这条的工作流才在请求里发 max_images。
 * 没声明 = 该工作流不接受张数配置 —— 5.0 Flash / Pro 保持原样，请求体里不出现这个字段。
 */
export interface LayerMaxImagesRule {
  min: number;
  max: number;
  default: number;
}

/**
 * 拆分场景的输入规则（#176）：拆分只接受声明里的张数、格式与像素范围，
 * 声明在工作流上，整条覆盖模型级 input_image_rule（解析见 inputImageRuleOf）。
 */
export interface LayerSplitRule {
  /** 拆分场景的参考图张数上限：拆分的底图只有一张。 */
  max_references: number;
  /** 拆分场景的参考图规则；整条替换模型级，不做逐字段合并（null 的含义不会被继承搞混）。 */
  input_image_rule: InputImageRule;
}

export interface WorkflowCapability {
  supports_negative_prompt: TriState;
  /** 是否支持通过发送计划将负向提示词内联拼入正向正文（如 GPT Image 2.6 无原生字段但允许工作流内联）。 */
  inline_negative_prompt?: boolean;
  min_references: number;
  max_references: number;
  size_rule: SizeRule;
  layer_decomposition: TriState;
  /** 透明背景怎么落地；缺省 alpha_reference（见 TransparentRule）。只在模型支持透明背景时有意义。 */
  transparent_rule?: TransparentRule;
  /** 可选：该工作流开启透明背景时的单边像素上限（正整数）；缺省不额外限制。 */
  transparent_max_edge?: number | null;
  /** 拆分图层的输出张数约束；缺省 = 该工作流不发 max_images（见 LayerMaxImagesRule）。 */
  layer_max_images?: LayerMaxImagesRule | null;
  /**
   * 拆分图层的富文本 OCR（#178）：声明 supported 才在画板上露出开关、请求里发 layer_decomposition_options。
   * 缺省 = 拆分不要 OCR（5.0 Flash / Pro 保持原样，请求体里不出现这个键）。
   * 与 layer_max_images 同层：都是「拆分输出」的声明，不是参考图规则（见 LayerSplitRule）。
   */
  text_recognition?: TriState;
  /**
   * 本工作流的参考图规则（生成场景）：声明了整条覆盖模型级，缺省回落模型级（#176）。
   * 键名按工作流而不是场景 —— 拆分场景见下面的 layer_split，两者并列、互不覆盖。
   */
  input_image_rule?: InputImageRule | null;
  /** 拆分场景的参考图规则与张数；缺省回落本工作流、再回落模型级（#176）。 */
  layer_split?: LayerSplitRule | null;
}

export interface ModelCapability {
  model_id: string;
  display_name: string;
  tier: Tier | null;
  /** 作为某主模型的极速变体（如 happywan-prime 归属 happywan）：不与主模型在下拉并列，由节点内「标准 / 极速」切换。 */
  speed_variant_of?: string;
  /** 产出媒体类型；缺省兼容 "image"。 */
  media_type?: MediaType;
  help_url: string | null;
  request_shape: string;
  fixed_params: Record<string, unknown>;
  /** 支持的提示词优化模式（optimize_prompt_options.mode）；少于 2 种时画布不露出切换下拉。 */
  optimize_prompt_modes?: ("standard" | "fast")[];
  input_image_rule: InputImageRule;
  reference_phrasing: { en_verified: TriState };
  region_hint: Record<RegionRender, TriState>;
  region_hint_phrasing: Partial<Record<RegionRender, { zh: string; en: string }>>;
  native_mask: TriState;
  transparent_background: TriState;
  workflows: Record<WorkflowName, WorkflowCapability>;
  /** 视频模型专属能力声明（media_type === "video" 时必填）。 */
  video?: VideoCapability;
  /** 结构化参考计费规则（人民币元）；省略或 null 表示不显示预估成本。 */
  pricing?: ModelPricing | null;
}

export interface CapabilityTable {
  format_version: number;
  models: ModelCapability[];
}

export type ParseResult = { ok: true; table: CapabilityTable } | { ok: false; errors: string[] };

export function isSupported(value: TriState): boolean {
  return value === "supported";
}

/** 负向提示词实际发送方式；Qwen 3.5 无论覆盖怎么写都不允许原生或内联。 */
export type NegativePromptMode = "native" | "inline" | "unsupported";

export function negativePromptModeOf(model: ModelCapability, workflow: WorkflowName): NegativePromptMode {
  if (isQwenImage35Protocol(model)) return "unsupported";
  return isSupported(model.workflows[workflow].supports_negative_prompt) ? "native" : "inline";
}

/** 该模型的实际工作流是否允许负向提示词端口；其他模型沿用原判定。 */
export function acceptsNegativePromptFor(model: ModelCapability, workflow: WorkflowName): boolean {
  const mode = negativePromptModeOf(model, workflow);
  if (mode === "native") return true;
  return mode === "inline" && model.workflows[workflow].inline_negative_prompt === true;
}

/** 模型的产出媒体类型；旧条目省略时兼容为 image。 */
export function mediaTypeOf(model: Pick<ModelCapability, "media_type">): MediaType {
  return model.media_type ?? "image";
}

/** 是否为视频生成模型（已通过 schema 校验，确保带 video 能力声明）。 */
export function isVideoModel(model: ModelCapability | undefined): model is ModelCapability & { media_type: "video"; video: VideoCapability } {
  return model !== undefined && mediaTypeOf(model) === "video" && model.video !== undefined;
}

/** 工作流由参考图张数决定：0 张 = 文生图，≥1 张 = 图片编辑。 */
export function workflowFor(referenceCount: number): WorkflowName {
  return referenceCount > 0 ? "image_edit" : "text_to_image";
}

/** 输入场景：普通生成，或图层拆分（#176）。规则按场景取，不看模型名。 */
export type InputScene = "generate" | "layer_split";

/**
 * 参考图规则按层级解析（#176）：拆分场景 > 工作流级 > 模型级。
 * 老模型两条都没声明时逐级回落到模型级，行为与改动前一致。
 */
export function inputImageRuleOf(model: ModelCapability, workflow: WorkflowName, scene: InputScene = "generate"): InputImageRule {
  if (isVideoModel(model)) return model.video.input_image_rule ?? model.input_image_rule;
  if (isQwenImage35Protocol(model)) return qwen35InputImageRule(model, workflow, scene);
  const declared = model.workflows[workflow];
  if (scene === "layer_split" && declared.layer_split) return declared.layer_split.input_image_rule;
  return declared.input_image_rule ?? model.input_image_rule;
}

/** 与规则同层级的参考图张数上限：拆分场景用拆分声明，缺省回落该工作流的 max_references。 */
export function maxReferencesOf(model: ModelCapability, workflow: WorkflowName, scene: InputScene = "generate"): number {
  const declared = model.workflows[workflow];
  const limit = scene === "layer_split" && declared.layer_split ? declared.layer_split.max_references : declared.max_references;
  if (!isQwenImage35Protocol(model)) return limit;
  return Math.min(trustedQwen35().workflows[workflow].max_references, limit);
}

/** 模型说明与选择浮层共用的参考图上限：视频取视频能力上限，图片取图片编辑工作流上限。 */
export function modelReferenceLimit(model: ModelCapability): number {
  return isVideoModel(model) ? model.video.max_references : maxReferencesOf(model, "image_edit");
}


/** 该工作流下拆分图层的张数约束；未声明返回 null（请求里不发 max_images）。 */
export function layerMaxImagesRuleOf(model: ModelCapability, workflow: WorkflowName): LayerMaxImagesRule | null {
  if (isQwenImage35Protocol(model)) return trustedQwen35().workflows[workflow].layer_max_images ?? null;
  return model.workflows[workflow].layer_max_images ?? null;
}

/** 该工作流能否拆分图层；Qwen 3.5 内置 unsupported，覆盖不能启用。 */
export function layerDecompositionSupportedOf(model: ModelCapability, workflow: WorkflowName): boolean {
  if (isQwenImage35Protocol(model)) return isSupported(trustedQwen35().workflows[workflow].layer_decomposition);
  return isSupported(model.workflows[workflow].layer_decomposition);
}

/** 该工作流拆分图层时能否要回富文本 OCR；没声明 = 不支持（#178）。 */
export function textRecognitionSupported(model: ModelCapability, workflow: WorkflowName): boolean {
  if (isQwenImage35Protocol(model)) return isSupported(trustedQwen35().workflows[workflow].text_recognition ?? "unsupported");
  return isSupported(model.workflows[workflow].text_recognition ?? "unsupported");
}

export const QWEN_IMAGE_35_MODEL_ID = "qwen-image-3.5";
export const QWEN_IMAGE_35_SHAPE = "qwen_image_35_generations";

/** 模型 ID 或请求形态任一命中 3.5 都按 3.5 约束，覆盖文件不能把它降级成旧形态。 */
export function isQwenImage35Protocol(model: Pick<ModelCapability, "model_id" | "request_shape"> | null | undefined): boolean {
  return !!model && (model.model_id === QWEN_IMAGE_35_MODEL_ID || model.request_shape === QWEN_IMAGE_35_SHAPE);
}

/** 唯一的受信 3.5 约束基线：始终读内置能力表，不读用户覆盖。 */
function trustedQwen35(): ModelCapability {
  const trusted = findModel(BUILTIN_TABLE, QWEN_IMAGE_35_MODEL_ID);
  if (!trusted) throw new Error("内置能力表缺少 Qwen-Image-3.5");
  return trusted;
}

/** 区域提示能力：Qwen 3.5 内置均为未实测/未支持，覆盖只能收紧，不能启用；其他模型原样返回。 */
export function regionHintOf(model: ModelCapability, kind: RegionRender): TriState {
  if (!isQwenImage35Protocol(model)) return model.region_hint[kind];
  const trusted = trustedQwen35().region_hint[kind];
  return model.region_hint[kind] === "unsupported" ? "unsupported" : trusted;
}

function bound(values: readonly (number | null | undefined)[], pick: (...numbers: number[]) => number): number | null {
  const present = values.filter((value): value is number => value !== null && value !== undefined);
  return present.length ? pick(...present) : null;
}

/** 3.5 的输入图片规则逐字段取受信基线与各层声明的更严一侧，任何覆盖都不能放宽。 */
function qwen35InputImageRule(model: ModelCapability, workflow: WorkflowName, scene: InputScene): InputImageRule {
  const trusted = trustedQwen35().input_image_rule;
  const workflowRule = model.workflows[workflow];
  const rules = [trusted, model.input_image_rule];
  if (workflowRule.input_image_rule) rules.push(workflowRule.input_image_rule);
  if (scene === "layer_split" && workflowRule.layer_split) rules.push(workflowRule.layer_split.input_image_rule);
  return {
    formats: trusted.formats.filter((format) => rules.every((rule) => rule.formats.includes(format))),
    max_bytes: bound(rules.map((rule) => rule.max_bytes), Math.min),
    min_total_pixels: bound(rules.map((rule) => rule.min_total_pixels), Math.max),
    max_total_pixels: bound(rules.map((rule) => rule.max_total_pixels), Math.min),
    min_short_edge: bound(rules.map((rule) => rule.min_short_edge), Math.max),
    min_aspect_ratio: bound(rules.map((rule) => rule.min_aspect_ratio), Math.max),
    max_aspect_ratio: bound(rules.map((rule) => rule.max_aspect_ratio), Math.min),
    min_edge: bound(rules.map((rule) => rule.min_edge), Math.max),
    max_edge: bound(rules.map((rule) => rule.max_edge), Math.min),
  };
}

/** 内置 Qwen 3.5 的协议形态固定，避免覆盖文件改用旧请求形态绕过水印、透明与下载重试边界。 */
export function protocolShapeOf(model: Pick<ModelCapability, "model_id" | "request_shape">): string {
  return model.model_id === QWEN_IMAGE_35_MODEL_ID ? QWEN_IMAGE_35_SHAPE : model.request_shape;
}

/** 当前工作流实际可用的尺寸规则；Qwen 3.5 始终收敛到已批准实测点，其他模型原样返回。 */
export function sizeRuleOf(model: ModelCapability, workflow: WorkflowName): SizeRule {
  const declared = model.workflows[workflow].size_rule;
  if (!isQwenImage35Protocol(model)) return declared;
  const approved = trustedQwen35().workflows[workflow].size_rule;
  const tiers: SizeRule["tiers"] = {};
  for (const [tier, ratios] of Object.entries(approved.tiers)) {
    const declaredRatios = declared.tiers[tier];
    if (!declaredRatios) continue;
    const kept: Record<string, [number, number]> = {};
    for (const [ratio, [width, height]] of Object.entries(ratios)) {
      const actual = declaredRatios[ratio];
      if (actual && actual[0] === width && actual[1] === height) kept[ratio] = [width, height];
    }
    if (Object.keys(kept).length > 0) tiers[tier] = kept;
  }
  return { tiers, custom: null };
}

/** 该工作流下透明背景怎么落地；未声明按 alpha_reference（既有行为）。 */
export function transparentRuleOf(model: ModelCapability, workflow: WorkflowName): TransparentRule {
  if (isQwenImage35Protocol(model)) {
    const trusted = trustedQwen35().workflows[workflow].transparent_rule ?? "alpha_reference";
    const declared = model.workflows[workflow].transparent_rule;
    return trusted === "unsupported" || declared === "unsupported" ? "unsupported" : trusted;
  }
  return model.workflows[workflow].transparent_rule ?? "alpha_reference";
}

/** 透明尺寸遵守工作流上限；Qwen 3.5 精确限定文生图 1024×1024，覆盖只能收紧。 */
function qwenImage35TransparentSizeError(model: ModelCapability, workflow: WorkflowName, size: { width: number; height: number } | null): string | null {
  const trusted = trustedQwen35().workflows[workflow];
  if ((trusted.transparent_rule ?? "alpha_reference") === "unsupported") return "当前工作流不支持透明背景";
  const declaredMax = model.workflows[workflow].transparent_max_edge;
  const trustedMax = trusted.transparent_max_edge;
  const maxEdge = trustedMax == null ? (declaredMax ?? null) : Math.min(declaredMax ?? trustedMax, trustedMax);
  const approved = size !== null && Object.values(trusted.size_rule.tiers).some((ratios) =>
    Object.values(ratios).some(([width, height]) => width === size.width && height === size.height));
  const withinEdge = size !== null && (maxEdge === null || (size.width <= maxEdge && size.height <= maxEdge));
  return approved && withinEdge ? null : "透明背景仅支持 1024×1024 尺寸";
}

export function transparentSizeError(model: ModelCapability, workflow: WorkflowName, size: { width: number; height: number } | null): string | null {
  if (isQwenImage35Protocol(model)) return qwenImage35TransparentSizeError(model, workflow, size);
  const maxEdge = model.workflows[workflow].transparent_max_edge ?? null;
  if (maxEdge === null || !size) return null;
  return size.width > maxEdge || size.height > maxEdge ? `透明背景仅支持单边不超过 ${maxEdge} px 的尺寸` : null;
}

export function findModel(table: CapabilityTable, modelId: string): ModelCapability | undefined {
  let upstream: string;
  try {
    upstream = upstreamModelId(modelId);
  } catch {
    return undefined;
  }
  return table.models.find((m) => m.model_id === upstream);
}

/** 模型的「标准 / 极速」配对：主模型与声明 speed_variant_of 指向它的极速变体成对返回。 */
export interface SpeedVariantPair {
  base: ModelCapability;
  fast: ModelCapability;
  isFast: boolean;
  /** 当前来源下可直接写回节点的完整标识；能力对象本身仍保留裸上游 model_id。 */
  sourcePrefix: string;
  baseId: string;
  fastId: string;
}

/** 查询当前模型所属的「标准 / 极速」配对；无对应极速变体时返回 null。 */
export function speedVariantPair(table: CapabilityTable, modelId: string): SpeedVariantPair | null {
  const current = findModel(table, modelId);
  if (!current) return null;
  const prefix = parseSourceModel(modelId).prefix;
  const ids = (base: ModelCapability, fast: ModelCapability) => ({
    sourcePrefix: prefix,
    baseId: qualifySourceModel(prefix, base.model_id),
    fastId: qualifySourceModel(prefix, fast.model_id),
  });
  if (current.speed_variant_of) {
    const base = findModel(table, current.speed_variant_of);
    return base ? { base, fast: current, isFast: true, ...ids(base, current) } : null;
  }
  const fast = table.models.find((m) => m.speed_variant_of === current.model_id && m.tier !== null);
  return fast ? { base: current, fast, isFast: false, ...ids(current, fast) } : null;
}

/** 模型选择器：只按模型档位分组展示上架模型（有模型档位 = 上架，ADR 0005）。 */
export function modelsByTier(table: CapabilityTable): { tier: Tier; models: ModelCapability[] }[] {
  return (["flagship", "economy"] as const)
    .map((tier) => ({ tier, models: table.models.filter((m) => m.tier === tier) }))
    .filter((group) => group.models.length > 0);
}

/** 分区模型选择器：先按媒体类型（图片 / 视频）分区；图片区内按模型档位（旗舰 / 经济）分组，视频区合并为单一「视频」分组。 */
export function modelsByMediaAndTier(
  table: CapabilityTable,
): { mediaType: MediaType; tier: Tier | null; label: string; models: ModelCapability[] }[] {
  const out: { mediaType: MediaType; tier: Tier | null; label: string; models: ModelCapability[] }[] = [];
  for (const tier of ["flagship", "economy"] as const) {
    const models = table.models.filter((m) => m.tier === tier && mediaTypeOf(m) === "image");
    if (models.length > 0) out.push({ mediaType: "image", tier, label: MODEL_CATEGORY_LABELS[modelCategoryOf("image", tier)], models });
  }
  const videos = (["flagship", "economy"] as const).flatMap((tier) =>
    table.models.filter((m) => m.tier === tier && mediaTypeOf(m) === "video"),
  );
  if (videos.length > 0) out.push({ mediaType: "video", tier: null, label: MODEL_CATEGORY_LABELS.video, models: videos });
  return out;
}

const REGION_LABELS: Record<RegionRender, string> = {
  highlight_overlay: "区域指示：高亮叠加参考图",
  marked_image: "区域指示：图上标记",
  bbox_tag: "区域指示：坐标标签",
};
const WORKFLOW_LABELS: Record<WorkflowName, string> = { text_to_image: "文生图", image_edit: "图片编辑" };

const WORKFLOWS = Object.keys(WORKFLOW_LABELS) as WorkflowName[];

/** 某个按工作流声明的能力里，哪些工作流还是待测；按工作流固定顺序拼成人能读的一项。 */
function untestedPerWorkflow(model: ModelCapability, pick: (workflow: WorkflowCapability) => TriState | undefined, label: (workflow: string) => string): string[] {
  return WORKFLOWS.filter((wf) => pick(model.workflows[wf]) === "untested").map((wf) => label(WORKFLOW_LABELS[wf]));
}

/** 模型说明浮层列出的「待测」能力。 */
export function untestedCapabilities(model: ModelCapability): string[] {
  if (isVideoModel(model)) return untestedVideoCapabilities(model.video);
  const out: string[] = [];
  if (model.reference_phrasing.en_verified === "untested") out.push("英文序号措辞");
  for (const kind of Object.keys(REGION_LABELS) as RegionRender[]) {
    if (regionHintOf(model, kind) === "untested") out.push(REGION_LABELS[kind]);
  }
  if (model.native_mask === "untested") out.push("原生蒙版");
  if (model.transparent_background === "untested") out.push("透明背景");
  out.push(...untestedPerWorkflow(model, (wf) => wf.supports_negative_prompt, (name) => `负向提示词（${name}）`));
  out.push(...untestedPerWorkflow(model, (wf) => wf.layer_decomposition, (name) => `拆分图层（${name}）`));
  out.push(...untestedPerWorkflow(model, (wf) => wf.text_recognition, (name) => `文字识别（${name}）`));
  return out;
}

/** 覆盖文件按模型合并：同 model_id 整条替换内置（未声明 pricing 时继承同类型内置计费），新模型追加。 */
export function mergeOverride(builtin: CapabilityTable, override: CapabilityTable): CapabilityTable {
  // 预条件：override 必须来自 parseCapabilityTable（能力表解析入口已固定内置身份与协议形态）。
  const byId = new Map(override.models.map((m) => [m.model_id, m]));
  const models = builtin.models.map((m) => mergeModelPricing(m, byId.get(m.model_id)));
  const known = new Set(builtin.models.map((m) => m.model_id));
  models.push(...override.models.filter((m) => !known.has(m.model_id)));
  return { format_version: builtin.format_version, models: models.filter((m) => !isRetiredModel(m.model_id)) };
}

// ---- schema 校验 ----

const TRI_STATES = new Set(["supported", "unsupported", "untested"]);

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function checkTri(value: unknown, path: string, errors: string[]): void {
  if (typeof value !== "string" || !TRI_STATES.has(value)) errors.push(`${path} 必须是 supported / unsupported / untested`);
}

function checkNullableNumber(value: unknown, path: string, errors: string[]): void {
  if (value !== null && (typeof value !== "number" || !(value > 0))) errors.push(`${path} 必须是正数或 null`);
}

function checkPixelRange(value: unknown, path: string, errors: string[]): void {
  if (!isObject(value)) return void errors.push(`${path} 必须是对象`);
  for (const key of ["min_total_pixels", "max_total_pixels", "min_aspect_ratio", "max_aspect_ratio"]) {
    checkNullableNumber(value[key] ?? null, `${path}.${key}`, errors);
  }
  for (const key of ["min_edge", "max_edge", "step"]) {
    if (value[key] !== undefined && value[key] !== null) checkPositiveInt(value[key], `${path}.${key}`, errors);
  }
  if (isInt(value.min_edge) && isInt(value.max_edge) && value.min_edge > value.max_edge) {
    errors.push(`${path}.min_edge 不能大于 max_edge`);
  }
}

/** 透明背景的落地方式只能取 native / alpha_reference / unsupported；缺省表示沿用 alpha_reference。 */
function checkTransparentRule(value: unknown, path: string, errors: string[]): void {
  if (value !== undefined && value !== "native" && value !== "alpha_reference" && value !== "unsupported") {
    errors.push(`${path} 必须是 native / alpha_reference / unsupported`);
  }
}

function checkOptionalPositiveInt(value: unknown, path: string, errors: string[]): void {
  if (value !== undefined && value !== null) checkPositiveInt(value, path, errors);
}

function checkPositiveInt(value: unknown, path: string, errors: string[]): void {
  if (!Number.isInteger(value) || (value as number) < 1) errors.push(`${path} 必须是正整数`);
}

const isInt = (value: unknown): value is number => Number.isInteger(value);

/** default 是否没落在 min–max 之间；三者不全是整数时不算越界（由 checkPositiveInt 报）。 */
function defaultOutOfRange(value: Record<string, unknown>): boolean {
  const { min, max, default: fallback } = value;
  if (!isInt(min) || !isInt(max) || !isInt(fallback)) return false;
  return fallback < min || fallback > max;
}

function checkLayerMaxImagesRange(value: Record<string, unknown>, path: string, errors: string[]): void {
  checkPositiveInt(value.min, `${path}.min`, errors);
  checkPositiveInt(value.max, `${path}.max`, errors);
  checkPositiveInt(value.default, `${path}.default`, errors);
  if (isInt(value.min) && isInt(value.max) && value.min > value.max) errors.push(`${path}.min 不能大于 max`);
  if (defaultOutOfRange(value)) errors.push(`${path}.default 必须落在 min–max 之间`);
}

function checkLayerMaxImages(value: unknown, path: string, errors: string[]): void {
  if (value === undefined || value === null) return;
  if (!isObject(value)) return void errors.push(`${path} 必须是对象或 null`);
  checkLayerMaxImagesRange(value, path, errors);
}

/** 拆分场景的声明：张数上限与整条输入规则都必填（拆分的限制不靠缺省值猜）。 */
function checkLayerSplit(value: unknown, path: string, errors: string[]): void {
  if (value === undefined || value === null) return;
  if (!isObject(value)) return void errors.push(`${path} 必须是对象或 null`);
  checkPositiveInt(value.max_references, `${path}.max_references`, errors);
  checkInputImageRule(value.input_image_rule, `${path}.input_image_rule`, errors);
}

function checkReferenceRange(value: Record<string, unknown>, path: string, errors: string[]): void {
  const min = value.min_references;
  const max = value.max_references;
  if (!Number.isInteger(min) || (min as number) < 0) errors.push(`${path}.min_references 必须是非负整数`);
  if (!Number.isInteger(max) || (max as number) < (min as number)) errors.push(`${path}.max_references 必须是不小于 min 的整数`);
}

function checkRatioTable(ratios: Record<string, unknown>, path: string, errors: string[]): void {
  for (const [ratio, px] of Object.entries(ratios)) {
    if (!Array.isArray(px) || px.length !== 2 || !px.every((n) => Number.isInteger(n) && n > 0)) errors.push(`${path}.${ratio} 必须是两个正整数`);
  }
}

function checkSizeRule(value: unknown, path: string, errors: string[]): void {
  if (!isObject(value) || !isObject(value.tiers)) return void errors.push(`${path}.size_rule.tiers 必须是对象`);
  for (const [tier, ratios] of Object.entries(value.tiers)) {
    if (isObject(ratios)) checkRatioTable(ratios, `${path}.size_rule.tiers.${tier}`, errors);
    else errors.push(`${path}.size_rule.tiers.${tier} 必须是对象`);
  }
  if (value.custom != null) checkPixelRange(value.custom, `${path}.size_rule.custom`, errors);
}

function checkWorkflow(value: unknown, path: string, errors: string[]): void {
  if (!isObject(value)) return void errors.push(`${path} 必须是对象`);
  checkTri(value.supports_negative_prompt, `${path}.supports_negative_prompt`, errors);
  if (value.inline_negative_prompt !== undefined && typeof value.inline_negative_prompt !== "boolean") {
    errors.push(`${path}.inline_negative_prompt 必须是布尔值`);
  }
  checkTri(value.layer_decomposition, `${path}.layer_decomposition`, errors);
  checkTransparentRule(value.transparent_rule, `${path}.transparent_rule`, errors);
  checkOptionalPositiveInt(value.transparent_max_edge, `${path}.transparent_max_edge`, errors);
  checkLayerMaxImages(value.layer_max_images, `${path}.layer_max_images`, errors);
  if (value.text_recognition !== undefined) checkTri(value.text_recognition, `${path}.text_recognition`, errors);
  if (value.input_image_rule != null) checkInputImageRule(value.input_image_rule, `${path}.input_image_rule`, errors);
  checkLayerSplit(value.layer_split, `${path}.layer_split`, errors);
  checkReferenceRange(value, path, errors);
  checkSizeRule(value.size_rule, path, errors);
}

function checkSpeedVariant(value: Record<string, unknown>, path: string, errors: string[]): void {
  if (value.speed_variant_of === undefined) return;
  if (typeof value.speed_variant_of !== "string" || !value.speed_variant_of) {
    errors.push(`${path}.speed_variant_of 必须是非空字符串`);
  } else if (value.speed_variant_of === value.model_id) {
    errors.push(`${path}.speed_variant_of 不能指向自身`);
  }
}

/** 身份与展示字段。 */
function checkModelIdentity(value: Record<string, unknown>, path: string, errors: string[]): void {
  if (typeof value.model_id !== "string" || !value.model_id) errors.push(`${path}.model_id 必须是非空字符串`);
  if (typeof value.display_name !== "string") errors.push(`${path}.display_name 必须是字符串`);
  if (value.tier !== null && value.tier !== "flagship" && value.tier !== "economy") errors.push(`${path}.tier 必须是 flagship / economy / null`);
  if (value.help_url !== null && typeof value.help_url !== "string") errors.push(`${path}.help_url 必须是字符串或 null`);
  checkSpeedVariant(value, path, errors);
}

/** 请求形态与固定参数。 */
function checkModelShape(value: Record<string, unknown>, path: string, errors: string[]): void {
  if (typeof value.request_shape !== "string") errors.push(`${path}.request_shape 必须是字符串`);
  if (!isObject(value.fixed_params)) errors.push(`${path}.fixed_params 必须是对象`);
  if (value.optimize_prompt_modes !== undefined) {
    const valid = Array.isArray(value.optimize_prompt_modes) && value.optimize_prompt_modes.every((m) => m === "standard" || m === "fast");
    if (!valid) errors.push(`${path}.optimize_prompt_modes 必须是 standard / fast 数组`);
  }
}

/** 参考图输入约束。 */
function checkInputImageRule(rule: unknown, path: string, errors: string[]): void {
  if (!isObject(rule) || !Array.isArray(rule.formats)) return void errors.push(`${path}.formats 必须是数组`);
  for (const key of ["max_bytes", "min_total_pixels", "max_total_pixels", "min_short_edge", "min_aspect_ratio", "max_aspect_ratio"]) {
    checkNullableNumber(rule[key] ?? null, `${path}.${key}`, errors);
  }
  for (const key of ["min_edge", "max_edge"]) {
    if (rule[key] !== undefined && rule[key] !== null) checkPositiveInt(rule[key], `${path}.${key}`, errors);
  }
  if (isInt(rule.min_edge) && isInt(rule.max_edge) && rule.min_edge > rule.max_edge) {
    errors.push(`${path}.min_edge 不能大于 max_edge`);
  }
}

/** 区域渲染提示、原生蒙版与透明背景三项能力声明。 */
function checkModelHints(value: Record<string, unknown>, path: string, errors: string[]): void {
  checkTri(isObject(value.reference_phrasing) ? value.reference_phrasing.en_verified : undefined, `${path}.reference_phrasing.en_verified`, errors);
  const hint = isObject(value.region_hint) ? value.region_hint : {};
  for (const kind of ["highlight_overlay", "marked_image", "bbox_tag"]) checkTri(hint[kind], `${path}.region_hint.${kind}`, errors);
  if (!isObject(value.region_hint_phrasing)) errors.push(`${path}.region_hint_phrasing 必须是对象`);
  checkTri(value.native_mask, `${path}.native_mask`, errors);
  checkTri(value.transparent_background, `${path}.transparent_background`, errors);
}

/** 两个工作流各自的约束。 */
function checkModelWorkflows(value: unknown, path: string, errors: string[]): void {
  const workflows = isObject(value) ? value : {};
  checkWorkflow(workflows.text_to_image, `${path}.workflows.text_to_image`, errors);
  checkWorkflow(workflows.image_edit, `${path}.workflows.image_edit`, errors);
}

/** 校验媒体类型：省略按 image，显式只能是 image / video。 */
function checkMediaType(value: unknown, path: string, errors: string[]): MediaType | null {
  if (value === undefined) return "image";
  if (value === "image" || value === "video") return value;
  errors.push(`${path}.media_type 必须是 image 或 video`);
  return null;
}

function checkImageModelFields(value: Record<string, unknown>, path: string, errors: string[]): void {
  if (value.video !== undefined) errors.push(`${path}.video 只允许声明在视频模型上`);
  checkInputImageRule(value.input_image_rule, `${path}.input_image_rule`, errors);
  checkModelHints(value, path, errors);
  checkModelWorkflows(value.workflows, path, errors);
  checkModelPricing(value.pricing, "image", undefined, `${path}.pricing`, errors);
}

function checkVideoModelFields(value: Record<string, unknown>, path: string, errors: string[]): void {
  checkVideoCapability(value.video, `${path}.video`, errors, { checkTri, checkInputImageRule });
  if (value.input_image_rule !== undefined) checkInputImageRule(value.input_image_rule, `${path}.input_image_rule`, errors);
  if (value.workflows !== undefined) checkModelWorkflows(value.workflows, path, errors);
  checkModelPricing(value.pricing, "video", value.video, `${path}.pricing`, errors);
}

function checkModel(value: unknown, path: string, errors: string[]): void {
  if (!isObject(value)) return void errors.push(`${path} 必须是对象`);
  checkModelIdentity(value, path, errors);
  checkModelShape(value, path, errors);
  if (value.model_id === QWEN_IMAGE_35_MODEL_ID && value.media_type !== undefined && value.media_type !== "image") {
    errors.push(`${path}.media_type 固定为 image（Qwen-Image-3.5 内置身份）`);
  }
  const mediaType = checkMediaType(value.media_type, path, errors);
  if (mediaType === "video") checkVideoModelFields(value, path, errors);
  else if (mediaType === "image") checkImageModelFields(value, path, errors);
}

function validateTableEnvelope(raw: unknown): { version: number; models: unknown[] } | string {
  if (!isObject(raw)) return "能力表必须是 JSON 对象";
  const version = raw.format_version;
  if (!Number.isInteger(version) || (version as number) < 1) return "format_version 必须是正整数";
  if ((version as number) > CAPABILITY_FORMAT_VERSION) {
    return `能力表 format_version ${version} 高于本应用支持的 ${CAPABILITY_FORMAT_VERSION}，请升级应用`;
  }
  if (!Array.isArray(raw.models)) return "models 必须是数组";
  return { version: version as number, models: raw.models };
}

function collectModelErrors(models: unknown[]): string[] {
  const errors: string[] = [];
  const seen = new Set<string>();
  models.forEach((model, index) => {
    checkModel(model, `models[${index}]`, errors);
    const id = isObject(model) ? model.model_id : undefined;
    if (typeof id !== "string") return;
    if (seen.has(id)) errors.push(`models[${index}].model_id 重复：${id}`);
    seen.add(id);
  });
  return errors;
}

export function parseCapabilityTable(raw: unknown): ParseResult {
  const envelope = validateTableEnvelope(raw);
  if (typeof envelope === "string") return { ok: false, errors: [envelope] };
  const errors = collectModelErrors(envelope.models);
  if (errors.length) return { ok: false, errors };
  const models = envelope.models.map((m) => {
    const obj = m as Record<string, unknown>;
    return obj.media_type === "video" ? normalizeVideoModel(obj) : pinBuiltinProtocolIdentity(m as ModelCapability);
  });
  return { ok: true, table: { format_version: envelope.version, models } };
}

/** 内置 Qwen 3.5 的协议身份在解析与合并入口都固定，覆盖文件不能把它降级成旧请求形态。 */
function pinBuiltinProtocolIdentity(model: ModelCapability): ModelCapability {
  return model.model_id === QWEN_IMAGE_35_MODEL_ID ? { ...model, request_shape: QWEN_IMAGE_35_SHAPE } : model;
}

function loadBuiltin(): CapabilityTable {
  const result = parseCapabilityTable(builtinJson);
  if (!result.ok) throw new Error(`内置能力表无效：${result.errors.join("；")}`);
  // 本票仅新增可手动选择的 Flash，保持既有上架顺序与默认模型（默认切换由停用票处理）。
  // 明确按 model_id 找到 Flash 挪到末尾，不依赖它在 JSON 里的位置。
  const models = result.table.models;
  const flash = models.find((m) => m.model_id === "doubao-seedream-5-0-flash-260915");
  if (!flash) throw new Error("内置能力表缺少 Flash 模型");
  return { ...result.table, models: [...models.filter((m) => m !== flash), flash] };
}

export const BUILTIN_TABLE: CapabilityTable = loadBuiltin();

/** 读入覆盖文件文本并与内置表合并；覆盖文件无效时整份忽略并返回错误。 */
export function effectiveTable(overrideText: string | null): { table: CapabilityTable; error: string | null } {
  if (overrideText === null) return { table: BUILTIN_TABLE, error: null };
  let raw: unknown;
  try {
    raw = JSON.parse(overrideText);
  } catch {
    return { table: BUILTIN_TABLE, error: "能力表覆盖文件不是有效 JSON，已忽略" };
  }
  const result = parseCapabilityTable(raw);
  if (!result.ok) return { table: BUILTIN_TABLE, error: `能力表覆盖文件已忽略：${result.errors.join("；")}` };
  return { table: mergeOverride(BUILTIN_TABLE, result.table), error: null };
}
