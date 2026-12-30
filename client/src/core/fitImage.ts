// 参考图快照按模型 input_image_rule 自动缩放 / 转码（#116）：只处理发给模型的那份，画板上的原图不动。
// 计划与体积循环是纯函数，可单测；解码 / 编码由壳层 WebView canvas 注入（src/shell/imageCodec.ts）。
// 尺寸一律按 EXIF 转正后的宽高（由解码方保证）。
import type { InputImageRule } from "./capabilities";
import { imageRuleViolations, mb, type ImageFacts } from "./graph";
import { sniffImage } from "./taskDir";

export type EncodableFormat = "png" | "jpeg";

export interface FitFacts extends ImageFacts {
  hasAlpha: boolean;
}

export interface FitPlan {
  width: number;
  height: number;
  format: EncodableFormat;
  /** 按总像素 / 单边上限缩小过。 */
  resized: boolean;
}

/** JPEG 质量阶梯；降到最低仍超体积再等比缩小。 */
export const JPEG_QUALITIES = [0.92, 0.85, 0.78, 0.7];
const MAX_ENCODE_STEPS = 24;

const ENCODABLE: readonly string[] = ["png", "jpeg"] satisfies EncodableFormat[];

function targetFormat(image: FitFacts, rule: InputImageRule, bytesOver: boolean): EncodableFormat | null {
  const allowed = (f: string) => rule.formats.includes(f);
  if (allowed(image.format) && ENCODABLE.includes(image.format)) {
    return image.format === "png" && bytesOver && !image.hasAlpha && allowed("jpeg") ? "jpeg" : (image.format as EncodableFormat);
  }
  const order: EncodableFormat[] = image.hasAlpha ? ["png", "jpeg"] : ["jpeg", "png"];
  return order.find(allowed) ?? null;
}

function aspectWithin(width: number, height: number, rule: InputImageRule): boolean {
  const ratio = width / height;
  const lo = rule.min_aspect_ratio;
  const hi = rule.max_aspect_ratio;
  return (lo === null || ratio >= lo) && (hi === null || ratio <= hi);
}

/** 向下取整只会缩小，因此保持上限；原图比例合规时只修正取整把比例推出边界的漂移。 */
function integerSize(width: number, height: number, rule: InputImageRule, keepRatio: boolean): { width: number; height: number } {
  let w = Math.max(1, Math.floor(width));
  let h = Math.max(1, Math.floor(height));
  if (!keepRatio) return { width: w, height: h };
  const lo = rule.min_aspect_ratio;
  const hi = rule.max_aspect_ratio;
  if (hi !== null && w / h > hi) {
    w = Math.max(1, Math.floor(hi * h));
    while (w > 1 && w / h > hi) w--;
  }
  if (lo !== null && w / h < lo) {
    h = Math.max(1, Math.floor(w / lo));
    while (h > 1 && w / h < lo) h--;
  }
  return { width: w, height: h };
}

function scaledSize(image: ImageFacts, rule: InputImageRule): { width: number; height: number } | null {
  const total = image.width * image.height;
  const maxTotal = rule.max_total_pixels;
  const pixelScale = maxTotal !== null && total > maxTotal ? Math.sqrt(maxTotal / total) : null;
  const maxEdge = rule.max_edge ?? null;
  const longest = Math.max(image.width, image.height);
  const edgeScale = maxEdge !== null && longest > maxEdge ? maxEdge / longest : null;
  if (pixelScale === null && edgeScale === null) return null;
  const s = Math.min(pixelScale ?? Infinity, edgeScale ?? Infinity);
  let width: number;
  let height: number;
  if (edgeScale !== null && edgeScale <= (pixelScale ?? Infinity)) {
    // 单边是限制因素：长边精确钉到上限，避免浮点向下取整把 8000 变成 7999。
    if (image.width >= image.height) {
      width = maxEdge!;
      height = Math.max(1, Math.floor(image.height * (maxEdge! / longest)));
    } else {
      height = maxEdge!;
      width = Math.max(1, Math.floor(image.width * (maxEdge! / longest)));
    }
  } else {
    width = image.width * s;
    height = image.height * s;
  }
  return integerSize(width, height, rule, aspectWithin(image.width, image.height, rule));
}

/** 超总像素 / 单边上限、格式不受支持、超体积上限时给出处理计划；已合规或无法编码时为 null（原样发送）。 */
export function planFit(image: FitFacts, rule: InputImageRule): FitPlan | null {
  const scaled = image.width > 0 && image.height > 0 ? scaledSize(image, rule) : null;
  const formatOk = rule.formats.includes(image.format);
  const bytesOver = rule.max_bytes !== null && image.bytes > rule.max_bytes;
  if (!scaled && formatOk && !bytesOver) return null;
  const format = targetFormat(image, rule, bytesOver);
  if (!format) return null;
  return { width: scaled?.width ?? image.width, height: scaled?.height ?? image.height, format, resized: scaled !== null };
}

export type Encode = (width: number, height: number, format: EncodableFormat, quality?: number) => Promise<Uint8Array>;

function jpegQuality(format: EncodableFormat, q: number): number | undefined {
  return format === "jpeg" ? JPEG_QUALITIES[q] : undefined;
}

function shouldSwitchToJpeg(format: EncodableFormat, hasAlpha: boolean, rule: InputImageRule): boolean {
  return format === "png" && !hasAlpha && rule.formats.includes("jpeg");
}

function canStepJpeg(format: EncodableFormat, q: number): boolean {
  return format === "jpeg" && q < JPEG_QUALITIES.length - 1;
}

function shrinkSize(width: number, height: number, maxBytes: number, encodedBytes: number, rule: InputImageRule): { width: number; height: number } {
  const s = Math.min(0.9, Math.sqrt(maxBytes / encodedBytes) * 0.95);
  return integerSize(width * s, height * s, rule, aspectWithin(width, height, rule));
}

/** 体积循环：按计划编码；超体积时无透明 PNG 改 JPEG → JPEG 逐级降质量 → 保持最低质量继续等比缩小。 */
export async function encodeWithin(
  plan: FitPlan,
  rule: InputImageRule,
  hasAlpha: boolean,
  encode: Encode,
): Promise<{ bytes: Uint8Array; width: number; height: number; format: EncodableFormat }> {
  let { width, height, format } = plan;
  let q = 0;
  const maxBytes = rule.max_bytes;
  for (let step = 0; step < MAX_ENCODE_STEPS; step++) {
    const bytes = await encode(width, height, format, jpegQuality(format, q));
    if (maxBytes === null || bytes.length <= maxBytes) return { bytes, width, height, format };
    if (shouldSwitchToJpeg(format, hasAlpha, rule)) {
      format = "jpeg";
      q = 0;
      continue;
    }
    if (canStepJpeg(format, q)) {
      q++;
      continue;
    }
    if (width === 1 && height === 1) break;
    ({ width, height } = shrinkSize(width, height, maxBytes, bytes.length, rule));
  }
  throw new Error("无法压缩到体积上限内");
}

export interface DecodedImage {
  width: number;
  height: number;
  /** 真的有非不透明像素；只在需要处理时才调用（要逐像素扫）。 */
  hasAlpha(): boolean;
  encode: Encode;
  close(): void;
}

export interface ImageCodec {
  decode(bytes: Uint8Array): Promise<DecodedImage>;
}

/** task.json references[] 条目上的处理记录；没处理的条目不带。 */
export interface FittedRecord {
  from: ImageFacts;
  to: ImageFacts;
}

/** 发给模型的那份字节；fitted = 按规则处理过。 */
export interface FittedBytes {
  bytes: Uint8Array;
  fitted?: FittedRecord;
}

function formatOf(bytes: Uint8Array): string {
  const ext = sniffImage(bytes)?.ext ?? "";
  return ext === "jpg" ? "jpeg" : ext;
}

/** 按规则处理一张要发给模型的图；已合规、解码或编码失败时原样返回（与未处理时行为一致）。 */
export async function fitImage(bytes: Uint8Array, rule: InputImageRule, codec: ImageCodec): Promise<FittedBytes> {
  let decoded: DecodedImage;
  try {
    decoded = await codec.decode(bytes);
  } catch {
    return { bytes };
  }
  try {
    const facts = { format: formatOf(bytes), bytes: bytes.length, width: decoded.width, height: decoded.height };
    // 先不带透明判断看是否需要处理，免得每张合规大图都逐像素扫一遍。
    if (!planFit({ ...facts, hasAlpha: false }, rule)) return { bytes };
    const hasAlpha = decoded.hasAlpha();
    const plan = planFit({ ...facts, hasAlpha }, rule);
    if (!plan) return { bytes };
    const out = await encodeWithin(plan, rule, hasAlpha, decoded.encode);
    return {
      bytes: out.bytes,
      fitted: { from: facts, to: { width: out.width, height: out.height, format: out.format, bytes: out.bytes.length } },
    };
  } catch {
    return { bytes };
  } finally {
    decoded.close();
  }
}

/**
 * 节点提示：notes = 发送时会自动做的处理（不标黄）；warnings = 不能自动修复的项（标黄）。
 * 透明通道按导入时检测的 has_alpha 估计，实际发送时按像素判断。
 */
export function inputImageAdvice(image: ImageFacts & { has_alpha?: boolean }, rule: InputImageRule): { warnings: string[]; notes: string[] } {
  const plan = planFit({ ...image, hasAlpha: image.has_alpha ?? false }, rule);
  if (!plan) return { warnings: imageRuleViolations(image, rule), notes: [] };
  const notes: string[] = [];
  if (plan.resized) notes.push(`发送时将自动缩小到 ${plan.width}×${plan.height}`);
  if (plan.format !== image.format) notes.push(`发送时将转为 ${plan.format.toUpperCase()}`);
  if (rule.max_bytes !== null && image.bytes > rule.max_bytes) notes.push(`发送时将压缩到 ${mb(rule.max_bytes)} 以内`);
  // 处理后的样子再过一遍规则：剩下的只有下限、宽高比这类不可修复项。
  const warnings = imageRuleViolations({ format: plan.format, bytes: 0, width: plan.width, height: plan.height }, rule);
  return { warnings, notes };
}

/** 一张图接多个模型：各按各的规则算，再合并去重。 */
export function inputImageAdviceAll(image: (ImageFacts & { has_alpha?: boolean }) | null | undefined, rules: InputImageRule[]): { warnings: string[]; notes: string[] } {
  const all = image ? rules.map((rule) => inputImageAdvice(image, rule)) : [];
  return { warnings: [...new Set(all.flatMap((a) => a.warnings))], notes: [...new Set(all.flatMap((a) => a.notes))] };
}
