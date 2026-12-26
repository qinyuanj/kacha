// 生成尺寸：UI 统一「分辨率档 + 宽高比」两个控件，客户端按 size_rule 换算为像素。
// 宽高比命中当前分辨率档的预设时查表；否则（手填或自动推测的非预设值）在模型允许任意宽高比（custom 非空）时按面积换算。
// 宽高比可处于自动状态：跟随参考图推测，ratio 里始终存算出的具体值，auto_ratio 标记自动并缓存推测依据。
import type { PixelRange, SizeRule } from "./capabilities";

/** 自动宽高比的标记与缓存：读不到图时沿用，换模型 / 分辨率档时不必重读图。 */
export interface AutoRatio {
  /** 写入时算出的宽高比；与 SizeSpec.ratio 不一致 = 不认识本字段的旧客户端改过宽高比，视为手动。 */
  ratio: string;
  /** 跟随的「图N」（1 起）；没有参考图为 null。 */
  image: number | null;
  /** 跟随图片的像素宽高；没有参考图或还没读到为 null。 */
  source: [number, number] | null;
}

export interface SizeSpec {
  tier: string | null;
  ratio: string | null;
  width: number | null;
  height: number | null;
  /** 缺省 / null = 手动。 */
  auto_ratio?: AutoRatio | null;
}

export function sizeTiersOf(rule: SizeRule): string[] {
  return Object.keys(rule.tiers);
}

export function ratiosForSizeTier(rule: SizeRule, tier: string): string[] {
  return Object.keys(rule.tiers[tier] ?? {});
}

const isPositiveInt = (n: number): boolean => Number.isInteger(n) && n > 0;

function withinEdgeRange(range: PixelRange, width: number, height: number): boolean {
  const minEdge = range.min_edge ?? 0;
  const maxEdge = range.max_edge ?? Infinity;
  return width >= minEdge && height >= minEdge && width <= maxEdge && height <= maxEdge;
}

function withinAspectRange(range: PixelRange, ratio: number): boolean {
  return (range.min_aspect_ratio === null || ratio >= range.min_aspect_ratio) && (range.max_aspect_ratio === null || ratio <= range.max_aspect_ratio);
}

function withinTotalPixels(range: PixelRange, total: number): boolean {
  if (range.min_total_pixels !== null && total < range.min_total_pixels) return false;
  return range.max_total_pixels === null || total <= range.max_total_pixels;
}

function withinPixelStep(range: PixelRange, width: number, height: number): boolean {
  if (range.step == null) return true;
  if (!isPositiveInt(range.step)) return false;
  return width % range.step === 0 && height % range.step === 0;
}

export function withinPixelRange(range: PixelRange, width: number, height: number): boolean {
  if (!isPositiveInt(width) || !isPositiveInt(height) || !withinEdgeRange(range, width, height)) return false;
  return withinPixelStep(range, width, height) && withinTotalPixels(range, width * height) && withinAspectRange(range, width / height);
}

/** 换算为发送像素；分辨率档不在表内、宽高比既不在表内又超出 custom 范围、或自定义像素宽高越界时返回 null（任务不可运行）。 */
export function resolveSize(rule: SizeRule, spec: SizeSpec): { width: number; height: number } | null {
  if (spec.tier !== null) {
    const px = spec.ratio === null ? undefined : rule.tiers[spec.tier]?.[spec.ratio];
    if (px) return { width: px[0], height: px[1] };
    const value = ratioValue(spec.ratio);
    return value === null || !withinRatioRange(rule, value) ? null : pixelsForRatio(rule, spec.tier, value);
  }
  // 自定义像素宽高：GPT Image 2.6 的界面入口与旧画板共用；正整数、能力表声明的步长、单边、总像素与宽高比全过才可运行。
  if (spec.width === null || spec.height === null || rule.custom === null) return null;
  return withinPixelRange(rule.custom, spec.width, spec.height) ? { width: spec.width, height: spec.height } : null;
}

/** 新建任务时的默认尺寸：分辨率档不推测，取 inheritedTier（在表内时）否则表中第一个；宽高比为自动，接上参考图后由 syncAutoRatios 跟随。 */
export function defaultSizeSpec(rule: SizeRule, inheritedTier: string | null = null): SizeSpec {
  const tier = inheritedTier !== null && inheritedTier in rule.tiers ? inheritedTier : (sizeTiersOf(rule)[0] ?? null);
  return autoSizeSpec(rule, tier, null, null);
}

// ---- 自动宽高比 ----

/** 吸附到预设宽高比的相对容差。 */
export const RATIO_SNAP_TOLERANCE = 0.03;
/** 非预设宽高比换算出的宽高取整到它的倍数。 */
export const PIXEL_STEP = 16;

export function isAutoRatio(spec: SizeSpec): boolean {
  return !!spec.auto_ratio && spec.auto_ratio.ratio === spec.ratio;
}

/** 「W:H」→ 宽 / 高；读不出为 null。 */
export function ratioValue(ratio: string | null): number | null {
  const [w, h, ...rest] = (ratio ?? "").split(":").map(Number);
  return rest.length === 0 && w > 0 && h > 0 && Number.isFinite(w / h) ? w / h : null;
}

/** 宽高比上下限比较的浮点容差。 */
const RATIO_EPSILON = 1e-9;

/** 宽 / 高是否在模型的 custom 宽高比上下限内；没有 custom 范围为 false。 */
export function withinRatioRange(rule: SizeRule, value: number): boolean {
  if (rule.custom === null) return false;
  const { min_aspect_ratio: min, max_aspect_ratio: max } = rule.custom;
  return (min === null || value >= min - RATIO_EPSILON) && (max === null || value <= max + RATIO_EPSILON);
}

/** 规则里出现过的全部预设宽高比，当前分辨率档的排前。 */
function presetRatios(rule: SizeRule, tier: string): string[] {
  return [...new Set([...ratiosForSizeTier(rule, tier), ...sizeTiersOf(rule).flatMap((t) => ratiosForSizeTier(rule, t))])];
}

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
const trimmed = (n: number) => String(Number(n.toFixed(2)));
/** 宽 / 高 →「N:1」或「1:N」，保留两位小数。 */
const unitRatio = (value: number) => (value >= 1 ? `${trimmed(value)}:1` : `1:${trimmed(1 / value)}`);

/** 无参考图时的自动比例：优先当前档可解析的 1:1，当前档不支持时回落该档首个预设（无预设再退回 1:1）。 */
function fallbackAutoRatio(rule: SizeRule, tier: string): { ratio: string; limited: boolean } {
  if (resolveSize(rule, { tier, ratio: "1:1", width: null, height: null }) !== null) return { ratio: "1:1", limited: false };
  return { ratio: ratiosForSizeTier(rule, tier)[0] ?? "1:1", limited: false };
}

/** 按 custom 宽高比上下限钳制原始比例，并返回是否发生钳制。 */
function clampRatioToCustom(rule: SizeRule, raw: number): { value: number; limited: boolean } {
  const value = Math.min(Math.max(raw, rule.custom?.min_aspect_ratio ?? 0), rule.custom?.max_aspect_ratio ?? Infinity);
  return { value, limited: value !== raw };
}

const presetDistance = (value: number, preset: string): number => Math.abs(value / (ratioValue(preset) ?? Infinity) - 1);

/** 在候选预设中找相对距离最接近 value 的一项（列表为空时为 null）。 */
function nearestPreset(presets: string[], value: number): string | null {
  return presets.reduce<string | null>((best, p) => (best === null || presetDistance(value, p) < presetDistance(value, best) ? p : best), null);
}

/**
 * 由跟随图片的像素宽高推测宽高比：先钳制到模型的 custom 宽高比上下限，再在 ±3% 内吸附到预设，否则保留原始 W:H。
 * source = null（没有参考图）优先为 1:1；当前分辨率档解析不出 1:1 时回落到该档首个预设，保证尺寸可解析。
 */
export function inferRatio(rule: SizeRule, tier: string, source: [number, number] | null): { ratio: string; limited: boolean } {
  if (!source || !(source[0] > 0) || !(source[1] > 0)) return fallbackAutoRatio(rule, tier);
  const { value, limited } = clampRatioToCustom(rule, source[0] / source[1]);
  // 没有 custom 范围的模型发不了非预设像素，只能落在当前分辨率档的预设上。
  const presets = rule.custom === null ? ratiosForSizeTier(rule, tier) : presetRatios(rule, tier);
  const nearest = nearestPreset(presets, value);
  if (nearest !== null && (presetDistance(value, nearest) <= RATIO_SNAP_TOLERANCE + 1e-9 || rule.custom === null)) return { ratio: nearest, limited };
  if (limited) return { ratio: unitRatio(value), limited };
  const [w, h] = source.map(Math.round);
  const g = gcd(w, h) || 1;
  return { ratio: `${w / g}:${h / g}`, limited };
}

/** 自动状态的 size_spec；previous = 原 size_spec（保留其中不认识的字段）。 */
export function autoSizeSpec(rule: SizeRule, tier: string | null, image: number | null, source: [number, number] | null, previous: SizeSpec | null = null): SizeSpec {
  const ratio = tier === null ? "1:1" : inferRatio(rule, tier, source).ratio;
  return { ...previous, tier, ratio, width: null, height: null, auto_ratio: { ratio, image, source } };
}

/** 转为手动：去掉自动标记，其余字段不动。 */
export function manualSizeSpec(spec: SizeSpec, ratio: string | null = spec.ratio): SizeSpec {
  const { auto_ratio: _dropped, ...rest } = spec;
  return { ...rest, ratio };
}

/** 自定义像素尺寸（tier=null）：清掉宽高比与自动标记，原样保存宽高；是否合法由 resolveSize / unsupportedSizeText 判定。 */
export function customSizeSpec(spec: SizeSpec, width: number | null, height: number | null): SizeSpec {
  const { auto_ratio: _dropped, ...rest } = spec;
  return { ...rest, tier: null, ratio: null, width, height };
}

/** 换分辨率档：自动宽高比立即按新档重算（保证新档可解析）；手动的宽高比在新档下能换算则保留，否则取新档的第一个预设。 */
export function withSizeTier(rule: SizeRule, spec: SizeSpec, tier: string): SizeSpec {
  if (isAutoRatio(spec)) return autoSizeSpec(rule, tier, spec.auto_ratio?.image ?? null, spec.auto_ratio?.source ?? null, spec);
  const next = { ...spec, tier, width: null, height: null };
  return resolveSize(rule, next) !== null ? next : { ...next, ratio: ratiosForSizeTier(rule, tier)[0] ?? null };
}

// ---- 手填宽高比 ----

/** 手填文本 →「W:H」：接受全角冒号与空白，整数约分（32:18 → 16:9），小数保留两位；读不出为 null。 */
function parseRatioInput(text: string): string | null {
  const m = /^\s*(\d+(?:\.\d+)?)\s*[:：]\s*(\d+(?:\.\d+)?)\s*$/.exec(text);
  if (!m) return null;
  const [w, h] = [Number(m[1]), Number(m[2])];
  if (!(w > 0) || !(h > 0)) return null;
  if (!Number.isInteger(w) || !Number.isInteger(h)) return `${trimmed(w)}:${trimmed(h)}`;
  const g = gcd(w, h);
  return `${w / g}:${h / g}`;
}

/** 边界值 →「N:1」/「1:N」，两位小数向范围内取整（下限向上、上限向下），保证钳制后的值仍在范围内。 */
function boundRatio(bound: number, isMin: boolean): string {
  const inward = (n: number, up: boolean) => String((up ? Math.ceil(n * 100 - RATIO_EPSILON) : Math.floor(n * 100 + RATIO_EPSILON)) / 100);
  return bound >= 1 ? `${inward(bound, isMin)}:1` : `1:${inward(1 / bound, !isMin)}`;
}

/**
 * 提交手填的宽高比：越界钳制到模型的 custom 宽高比边界（clamped = true，界面提示范围）。
 * 读不出、或模型不允许任意宽高比（custom 为空）时返回 null，界面恢复为改动前的值。
 */
export function commitRatioInput(rule: SizeRule, text: string): { ratio: string; clamped: boolean } | null {
  const ratio = parseRatioInput(text);
  const value = ratioValue(ratio);
  if (ratio === null || value === null || rule.custom === null) return null;
  if (withinRatioRange(rule, value)) return { ratio, clamped: false };
  const { min_aspect_ratio: min, max_aspect_ratio: max } = rule.custom;
  return { ratio: boundRatio(min !== null && value < min ? min : max!, min !== null && value < min), clamped: true };
}

/** 模型的宽高比范围文本「1:8–8:1」；某一侧不限为「不限」，没有 custom 范围为 null。 */
export function ratioRangeText(rule: SizeRule): string | null {
  if (rule.custom === null) return null;
  return aspectRangeText(rule.custom);
}

function aspectRangeText(range: PixelRange): string {
  const { min_aspect_ratio: min, max_aspect_ratio: max } = range;
  return `${min === null ? "不限" : unitRatio(min)}–${max === null ? "不限" : unitRatio(max)}`;
}

/** 自定义像素宽高的具体不合规原因；合法返回 null。与 resolveSize 的守卫同口径，界面标红文案直接用它。 */
function positiveSizeProblem(width: number | null, height: number | null): string | null {
  if (width === null || !Number.isInteger(width) || width <= 0) return `宽度 ${width ?? "未填"} 必须为正整数`;
  if (height === null || !Number.isInteger(height) || height <= 0) return `高度 ${height ?? "未填"} 必须为正整数`;
  return null;
}

function sizeStepProblem(range: PixelRange, width: number, height: number): string | null {
  const step = range.step ?? null;
  if (step === null) return null;
  if (width % step !== 0) return `宽度 ${width} 必须是 ${step} 的倍数`;
  if (height % step !== 0) return `高度 ${height} 必须是 ${step} 的倍数`;
  return null;
}

function sizeEdgeProblem(range: PixelRange, width: number, height: number): string | null {
  const minEdge = range.min_edge ?? null;
  if (minEdge !== null && Math.min(width, height) < minEdge) return `单边 ${Math.min(width, height)} 低于下限 ${minEdge} 像素`;
  const maxEdge = range.max_edge ?? null;
  if (maxEdge !== null && Math.max(width, height) > maxEdge) return `单边 ${Math.max(width, height)} 超过上限 ${maxEdge} 像素`;
  return null;
}

function sizeAspectProblem(range: PixelRange, width: number, height: number): string | null {
  const ratio = width / height;
  const { min_aspect_ratio: minRatio, max_aspect_ratio: maxRatio } = range;
  const below = minRatio !== null && ratio < minRatio - RATIO_EPSILON;
  const above = maxRatio !== null && ratio > maxRatio + RATIO_EPSILON;
  return below || above ? `宽高比 ${unitRatio(ratio)} 超出允许范围 ${aspectRangeText(range)}` : null;
}

function sizeTotalProblem(range: PixelRange, width: number, height: number): string | null {
  const total = width * height;
  if (range.min_total_pixels !== null && total < range.min_total_pixels) return `总像素 ${total} 低于下限 ${range.min_total_pixels}`;
  if (range.max_total_pixels !== null && total > range.max_total_pixels) return `总像素 ${total} 超过上限 ${range.max_total_pixels}`;
  return null;
}

export function customSizeProblem(range: PixelRange | null, width: number | null, height: number | null): string | null {
  if (range === null) return "该模型不支持自定义尺寸";
  const positive = positiveSizeProblem(width, height);
  if (positive !== null) return positive;
  const w = width as number;
  const h = height as number;
  return sizeStepProblem(range, w, h)
    ?? sizeEdgeProblem(range, w, h)
    ?? sizeAspectProblem(range, w, h)
    ?? sizeTotalProblem(range, w, h);
}

function unsupportedRatioRange(rule: SizeRule, spec: SizeSpec): string | null {
  const value = ratioValue(spec.ratio);
  // 只有宽高比本身越界才报范围；分辨率档不认识、或没有 custom 范围的模型仍按「不在尺寸表内」。
  return spec.tier !== null && spec.tier in rule.tiers && value !== null && !withinRatioRange(rule, value) ? ratioRangeText(rule) : null;
}

/**
 * 任务尺寸不可运行时的具体原因（任务视图标红、悬停与提交前拦截共用）：
 * 自定义像素给出哪一项约束没过；分辨率档给出宽高比越界范围或「不在尺寸表内」。
 */
export function unsupportedSizeText(rule: SizeRule, spec: SizeSpec): string {
  if (spec.tier === null) {
    const problem = customSizeProblem(rule.custom, spec.width, spec.height);
    const size = `${spec.width ?? "?"}×${spec.height ?? "?"}`;
    return problem !== null ? `自定义尺寸 ${size}：${problem}` : `自定义尺寸 ${size} 超出模型范围`;
  }
  const range = unsupportedRatioRange(rule, spec);
  return range !== null ? `宽高比 ${spec.ratio} 超出模型范围 ${range}` : `生成尺寸 ${spec.tier} · ${spec.ratio} 不在模型尺寸表内`;
}

/** 目标比例 value 下贴近档基准面积与 custom 边长/总像素边界的候选基准面积（去重）。 */
function candidateAreas(custom: PixelRange, baseArea: number, value: number): number[] {
  const areas = new Set<number>([baseArea]);
  if (custom.max_edge != null) areas.add((custom.max_edge * custom.max_edge) / value).add(custom.max_edge * custom.max_edge * value);
  if (custom.min_edge != null) areas.add((custom.min_edge * custom.min_edge) / value).add(custom.min_edge * custom.min_edge * value);
  if (custom.min_total_pixels !== null) areas.add(custom.min_total_pixels);
  if (custom.max_total_pixels !== null) areas.add(custom.max_total_pixels);
  return [...areas];
}

const stepOffsets = (ideal: number): number[] =>
  [-3, -2, -1, 0, 1, 2, 3].map((d) => (Math.round(ideal / PIXEL_STEP) + d) * PIXEL_STEP).filter((n) => n > 0);

/** 在贴近 value 的比例下权衡贴近目标档基准面积 area 的程度（值越小越优）。 */
function pixelCandidateCost(width: number, height: number, value: number, area: number): number {
  return 10 * Math.abs(Math.log(width / height / value)) + Math.abs(Math.log((width * height) / area));
}

/**
 * 非预设宽高比换算成像素：目标面积取该分辨率档 1:1 的面积（没有 1:1 取第一个宽高比的），宽高取整到 16 的倍数，
 * 且落在 custom 的总像素与宽高比范围内；在理想值附近的候选里优先贴近宽高比，其次贴近面积。
 * 除档基准面积外，也按 custom 边长与总像素上下限推导候选基准面积，避免极端比例下所有 16 倍数候选都越界。
 */
function pixelsForRatio(rule: SizeRule, tier: string, value: number): { width: number; height: number } | null {
  const base = rule.tiers[tier]?.["1:1"] ?? Object.values(rule.tiers[tier] ?? {})[0];
  if (!base || rule.custom === null) return null;
  const custom = rule.custom;
  const area = base[0] * base[1];
  let best: { width: number; height: number; cost: number } | null = null;
  for (const candidateArea of candidateAreas(custom, area, value)) {
    for (const width of stepOffsets(Math.sqrt(candidateArea * value))) {
      for (const height of stepOffsets(Math.sqrt(candidateArea / value))) {
        if (!withinPixelRange(custom, width, height)) continue;
        const cost = pixelCandidateCost(width, height, value, area);
        if (best === null || cost < best.cost) best = { width, height, cost };
      }
    }
  }
  return best ? { width: best.width, height: best.height } : null;
}

/** 宽高比的显示文本：预设与「N:1」原样，其余显示为「≈1.43:1」。 */
export function ratioText(rule: SizeRule, ratio: string): string {
  const value = ratioValue(ratio);
  if (value === null || ratio.split(":").includes("1") || sizeTiersOf(rule).some((t) => ratio in rule.tiers[t])) return ratio;
  return `≈${unitRatio(value)}`;
}

/** 宽高比下拉里「自动」项的文本：自动（16:9 · 图1，已限制）；没有参考图为 自动（当前回落比例）。 */
export function autoRatioLabel(rule: SizeRule, spec: SizeSpec): string {
  const auto = spec.auto_ratio;
  const ratio = ratioText(rule, spec.ratio ?? "1:1");
  if (!auto || auto.image === null) return `自动（${ratio}）`;
  const limited = spec.tier !== null && inferRatio(rule, spec.tier, auto.source).limited;
  return `自动（${ratio} · 图${auto.image}${limited ? "，已限制" : ""}）`;
}
