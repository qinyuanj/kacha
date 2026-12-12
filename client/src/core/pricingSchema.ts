// 模型计费规则类型声明、能力表 schema 校验与覆盖合并继承。
import { VIDEO_RESOLUTION_SET, type MediaType, type VideoResolution } from "./videoCapability";

export interface ImagePricingTier {
  /** 该档像素上限（含）；最后一档为 null 表示不设上限。 */
  max_pixels: number | null;
  /** 该档单张输出价格（人民币元）。 */
  per_image: number;
  /** 说明浮层展示的档位标签（如 "1K / 1.5K"、"2K"）；单档固定价可省略。 */
  label?: string;
}

export interface ImageModelPricing {
  kind: "image";
  /** 每张实际发送参考图（含区域高亮自动生成的叠加图）的输入附加费（人民币元）。 */
  input_per_image: number;
  /** 按输出像素分段的单张生成价格，至少一档，按像素上限严格递增，最后一档 max_pixels 为 null。 */
  output_tiers: ImagePricingTier[];
  /** 未声明工作流级 layer_max_images 的拆分模型单次最多产出的总张数（含底图，如 17 = 1 底图 + 16 图层）。 */
  layer_split_max_images?: number;
}

export interface VideoModelPricing {
  kind: "video";
  /** 各分辨率档每秒价格（人民币元），须覆盖模型 video.resolutions 声明的全部档位。 */
  per_second: Partial<Record<VideoResolution, number>>;
}

export type ModelPricing = ImageModelPricing | VideoModelPricing;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isNonNegNumber = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v >= 0;

function checkTierBound(maxPixels: unknown, isLast: boolean, prevMax: number, path: string, errors: string[]): number {
  if (isLast) {
    if (maxPixels !== null) errors.push(`${path}.max_pixels 最后一档必须为 null`);
    return prevMax;
  }
  if (!Number.isInteger(maxPixels) || (maxPixels as number) <= prevMax) {
    errors.push(`${path}.max_pixels 必须是严格递增的正整数`);
    return prevMax;
  }
  return maxPixels as number;
}

function checkImageTier(raw: unknown, isLast: boolean, prevMax: number, path: string, errors: string[]): number {
  if (!isObj(raw)) {
    errors.push(`${path} 必须是对象`);
    return prevMax;
  }
  if (!isNonNegNumber(raw.per_image)) errors.push(`${path}.per_image 必须是非负数`);
  if (raw.label !== undefined && (typeof raw.label !== "string" || !raw.label.trim())) {
    errors.push(`${path}.label 必须是非空字符串`);
  }
  return checkTierBound(raw.max_pixels, isLast, prevMax, path, errors);
}

function checkOutputTiers(tiers: unknown, path: string, errors: string[]): void {
  if (!Array.isArray(tiers) || tiers.length === 0) return void errors.push(`${path} 必须是非空数组`);
  let prevMax = 0;
  tiers.forEach((tier, index) => {
    prevMax = checkImageTier(tier, index === tiers.length - 1, prevMax, `${path}[${index}]`, errors);
  });
}

function checkLayerSplitMax(value: unknown, path: string, errors: string[]): void {
  if (value === undefined) return;
  if (!Number.isInteger(value) || (value as number) < 2) errors.push(`${path} 必须是不小于 2 的整数`);
}

function checkImagePricing(pricing: Record<string, unknown>, path: string, errors: string[]): void {
  if (pricing.kind !== "image") return void errors.push(`${path}.kind 在图片模型上必须是 image`);
  if (!isNonNegNumber(pricing.input_per_image)) errors.push(`${path}.input_per_image 必须是非负数`);
  checkOutputTiers(pricing.output_tiers, `${path}.output_tiers`, errors);
  checkLayerSplitMax(pricing.layer_split_max_images, `${path}.layer_split_max_images`, errors);
}

function extractVideoResolutions(video: unknown): string[] {
  if (!isObj(video) || !Array.isArray(video.resolutions)) return [];
  return video.resolutions.filter((r): r is string => typeof r === "string");
}

function checkPerSecondEntries(perSecond: Record<string, unknown>, path: string, errors: string[]): void {
  for (const [res, val] of Object.entries(perSecond)) {
    if (!VIDEO_RESOLUTION_SET.has(res)) errors.push(`${path} 包含无效分辨率档：${res}`);
    else if (!isNonNegNumber(val)) errors.push(`${path}.${res} 必须是非负数`);
  }
}

function checkVideoPricing(pricing: Record<string, unknown>, resolutions: readonly string[], path: string, errors: string[]): void {
  if (pricing.kind !== "video") return void errors.push(`${path}.kind 在视频模型上必须是 video`);
  if (!isObj(pricing.per_second)) return void errors.push(`${path}.per_second 必须是对象`);
  checkPerSecondEntries(pricing.per_second, `${path}.per_second`, errors);
  for (const res of resolutions) {
    if (!(res in pricing.per_second)) errors.push(`${path}.per_second 缺少分辨率档 ${res} 的单价`);
  }
}

export function checkModelPricing(pricing: unknown, mediaType: MediaType, video: unknown, path: string, errors: string[]): void {
  if (pricing === undefined || pricing === null) return;
  if (!isObj(pricing)) return void errors.push(`${path} 必须是对象或 null`);
  if (mediaType === "video") checkVideoPricing(pricing, extractVideoResolutions(video), path, errors);
  else checkImagePricing(pricing, path, errors);
}

export interface PricedModelLike {
  media_type?: MediaType;
  pricing?: ModelPricing | null;
  video?: { resolutions: VideoResolution[] };
}

function canInheritPricing(builtin: PricedModelLike, override: PricedModelLike): boolean {
  if (!builtin.pricing) return false;
  if ((builtin.media_type ?? "image") !== (override.media_type ?? "image")) return false;
  if (builtin.pricing.kind === "video" && override.video) {
    const rates = builtin.pricing.per_second;
    return override.video.resolutions.every((r) => typeof rates[r] === "number");
  }
  return true;
}

/** 覆盖模型未写 pricing 时继承同媒体类型的内置计费规则；显式写 null 则保留关闭计费展示。 */
export function mergeModelPricing<T extends PricedModelLike>(builtin: T, override: T | undefined): T {
  if (!override) return builtin;
  if (override.pricing !== undefined) return override;
  return canInheritPricing(builtin, override) ? { ...override, pricing: builtin.pricing } : override;
}
