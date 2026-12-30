// 发送计划：一处决定「模型 + 端口槽 + 提示词 → 发什么」。二次确认展示的、任务记录保存的、请求发出的都是它的发送文本。
// 不认识画板、不认识 task.json：调用方给出模型与已展开的端口槽（画板上由 expandImageEdges、重新生成时由 slotsFromReferences 构造）。
// 两套序号：用户序号（「图N」，只数用户图片连线）与发送序号（叠加图紧随原图的实际发送顺序）；发送文本里一律是发送序号。
// 文本改写与引用校验共用同一正则、同一组固定句、同一张用户序号 → 发送序号换算表。
import type { VideoInputMode } from "./board";
import { isQwenImage35Protocol, isSupported, isVideoModel, negativePromptModeOf, workflowFor, type ModelCapability, type VideoCapability, type VideoWorkflow, type WorkflowName } from "./capabilities";
import { isFlashShape } from "./gateway";
import { REGION_COLORS } from "./overlay";
import { firstRegionOf, type SlotRef } from "./region";
import { defaultVideoMode } from "./video";

export type PromptLanguage = "zh" | "en";

/** 提示词里的「图N」/「区域N」引用问题：红 = 不可运行，黄 = 仅提示。任务节点角标与二次确认共用。 */
export interface ReferenceProblems {
  issues: string[];
  warnings: string[];
  /** 有线但提示词没提到的用户序号。 */
  unreferenced: number[];
}

export interface SendPlan {
  /** 发送文本：有参考图时含参考说明；negativeInlined 时含「避免出现：」一行；区域固定句追加在末尾。 */
  text: string;
  /** 走请求体原生字段的负向提示词；负向拼进文本或为空时为 null。 */
  nativeNegativePrompt: string | null;
  workflow: WorkflowName;
  /** 视频模型实际工作流（文生视频 / 首尾帧 / 多参考）；图片模型为 undefined。 */
  videoWorkflow?: VideoWorkflow;
  /** 该工作流下模型不支持原生负向：负向（非空时）拼进发送文本。 */
  negativeInlined: boolean;
  /** 实际发给模型的参考图（或关键帧）张数（图片模型含叠加图）。 */
  referenceCount: number;
  referenceProblems: ReferenceProblems;
}

/**
 * 发送提示词组装与链式默认值（实验 B）：全部显式暴露到画布上，由用户直接开关。
 * 缺省全开，与历史行为一致；关闭后对应自动拼接 / 链式默认不透明不再注入。
 */
export interface PromptOptions {
  /** 参考图说明前缀（单图 singleImageNote / 多图 referenceNote）。 */
  reference_note: boolean;
  /** 链式编辑一致性句（「保持未编辑区域完全不变。」）。 */
  chain_phrase: boolean;
  /** 区域固定句与「区域N」指代改写（高亮叠加 / 坐标区域提示）。 */
  region_phrases: boolean;
  /** 链式编辑默认 background: "opaque"（未开透明背景时）。 */
  chained_opaque_background: boolean;
  /** Flash / 5.5 将英文 Image N 改写为「图N」（officialReferences）。 */
  normalize_image_ref: boolean;
}

export const DEFAULT_PROMPT_OPTIONS: PromptOptions = {
  reference_note: true,
  chain_phrase: true,
  region_phrases: true,
  chained_opaque_background: true,
  normalize_image_ref: true,
};

export const RAW_PROMPT_OPTIONS: PromptOptions = {
  reference_note: false,
  chain_phrase: false,
  region_phrases: false,
  chained_opaque_background: false,
  normalize_image_ref: false,
};

export function resolvePromptOptions(value?: Partial<PromptOptions>): PromptOptions {
  return {
    reference_note: value?.reference_note ?? true,
    chain_phrase: value?.chain_phrase ?? true,
    region_phrases: value?.region_phrases ?? true,
    chained_opaque_background: value?.chained_opaque_background ?? true,
    normalize_image_ref: value?.normalize_image_ref ?? true,
  };
}

export function isDefaultPromptOptions(value?: Partial<PromptOptions>): boolean {
  const o = resolvePromptOptions(value);
  return o.reference_note && o.chain_phrase && o.region_phrases && o.chained_opaque_background && o.normalize_image_ref;
}

export interface PlanOptions {
  /** 链式编辑：本轮输入来自上一轮输出（画板判定见 graph.chainedEdit），发送文本自动带上多轮一致性固定句。 */
  chained?: boolean;
  /** 显式控制各类自动拼接的前后缀；缺省全部开启。 */
  promptOptions?: Partial<PromptOptions>;
  /** 视频输入模式（仅视频模型生效；缺省按模型默认模式）。 */
  videoMode?: VideoInputMode;
  /** 视频关键帧模式下接入的关键帧张数（0–2；仅用于推导文生视频 vs 关键帧工作流与计数）。 */
  keyframeCount?: number;
}

/**
 * 多轮一致性的固定句（#177）：模型多轮编辑时会顺手重绘背景，因此每一轮都明说只改用户要求的地方。
 * 与区域固定句同一套措辞体系，作为末尾固定句追加。
 */
function chainPhrase(language: PromptLanguage): string {
  return language === "zh" ? "保持未编辑区域完全不变。" : "Keep all unedited areas completely unchanged.";
}

/** 按提示词决定发什么：发送文本、负向去向与引用问题。 */
/** 固定句：区域标注、坐标、以及链式编辑的一致性句（#177）。 */
function planPhrases(model: ModelCapability, slots: SlotRef[], language: ReturnType<typeof promptLanguage>, chained: boolean, includeRegionPhrases: boolean): string[] {
  const base = includeRegionPhrases ? [...overlayPhrases(model, slots, language), ...coordinatePhrases(slots, language)] : [];
  return chained ? [...base, chainPhrase(language)] : base;
}

/** 参考图说明：只有一张图时用单图说明，多图（或 Flash 拆分的叠加图）用编号说明。 */
function planNote(model: ModelCapability, slots: SlotRef[], language: ReturnType<typeof promptLanguage>): string {
  const single = imageRefMap(slots).length === 1 && !(isFlashShape(model) && slots.length > 1);
  return single ? singleImageNote(language) : referenceNote(slots.length, language);
}

/** 负向提示词内联到正文的尾巴；服务端支持原生负向或负向为空时不内联。 */
function negativeSuffix(negativeInlined: boolean, negativePrompt: string, language: ReturnType<typeof promptLanguage>): string {
  if (!negativeInlined || !negativePrompt.trim()) return "";
  return `\n${language === "en" ? "Avoid: " : "避免出现："}${negativePrompt}`;
}

const EMPTY_REF_PROBLEMS: ReferenceProblems = { issues: [], warnings: [], unreferenced: [] };

/**
 * 视频发送计划：跳过图片编辑专属参考图说明前缀、区域固定句与链式一致性句；
 * 无原生负向字段时沿用既有规则将非空负向内联拼入发送文本；
 * 仅在 multi_reference 模式下校验「图N」引用越界与未引用，keyframe 模式不要求出现「图N」。
 */
function planVideoSend(
  model: ModelCapability & { video: VideoCapability },
  slots: SlotRef[],
  prompt: string,
  negativePrompt: string,
  options: PlanOptions,
): SendPlan {
  const language = promptLanguage(prompt);
  const mode = options.videoMode ?? defaultVideoMode(model.video);
  const negativeInlined = !isSupported(model.video.supports_negative_prompt);
  const suffix = negativeSuffix(negativeInlined, negativePrompt, language);
  const nativeNegativePrompt = !negativeInlined && negativePrompt.trim() ? negativePrompt : null;
  if (mode === "keyframe") {
    const referenceCount = options.keyframeCount ?? 0;
    return {
      text: `${prompt}${suffix}`,
      nativeNegativePrompt,
      workflow: workflowFor(referenceCount),
      videoWorkflow: referenceCount > 0 ? "keyframe" : "text_to_video",
      negativeInlined,
      referenceCount,
      referenceProblems: EMPTY_REF_PROBLEMS,
    };
  }
  const map = imageRefMap(slots);
  const referenceCount = map.length;
  const body = rewriteImageRefs(prompt, map);
  return {
    text: `${body}${suffix}`,
    nativeNegativePrompt,
    workflow: workflowFor(referenceCount),
    videoWorkflow: referenceCount > 0 ? "multi_reference" : "text_to_video",
    negativeInlined,
    referenceCount,
    referenceProblems: referenceProblemsOf(model, slots, prompt, false),
  };
}

export function planSend(model: ModelCapability, slots: SlotRef[], prompt: string, negativePrompt: string, options: PlanOptions = {}): SendPlan {
  if (isVideoModel(model)) return planVideoSend(model, slots, prompt, negativePrompt, options);
  const language = promptLanguage(prompt);
  const workflow = workflowFor(slots.length);
  const negativeMode = negativePromptModeOf(model, workflow);
  const negativeInlined = negativeMode === "inline";
  const opts = resolvePromptOptions(options.promptOptions);
  const imageRewritten = rewriteImageRefs(prompt, imageRefMap(slots));
  const rewritten = opts.region_phrases ? rewriteRegionRefs(imageRewritten, regionNames(slots, language)) : imageRewritten;
  const withNote = slots.length === 0 || !opts.reference_note ? rewritten : `${planNote(model, slots, language)}\n${rewritten}`;
  const phrases = planPhrases(model, slots, language, options.chained === true && opts.chain_phrase, opts.region_phrases);
  const text = `${withNote}${negativeSuffix(negativeInlined, negativePrompt, language)}${phrases.length ? `\n${phrases.join("\n")}` : ""}`;
  return {
    text: opts.normalize_image_ref ? officialReferences(text, model) : text,
    nativeNegativePrompt: negativeMode === "native" && negativePrompt ? negativePrompt : null,
    workflow,
    negativeInlined,
    referenceCount: slots.length,
    referenceProblems: referenceProblemsOf(model, slots, prompt, opts.region_phrases),
  };
}

/**
 * 引用问题；模型缺失时（没有发送计划）也要给任务节点角标用，此时没有固定句。
 * 全部按用户序号判断：区域叠加图没有用户序号，不参与黄检查，也不能被用户引用；固定句按发送序号书写，换回用户序号再算引用。
 */
/** 固定句按发送序号书写，换回用户序号再算引用；没有用户序号（区域叠加图）的不算。 */
function injectedReferences(model: ModelCapability | undefined, slots: SlotRef[], language: ReturnType<typeof promptLanguage>, includeRegionPhrases: boolean): number[] {
  if (!includeRegionPhrases) return [];
  const map = imageRefMap(slots);
  const phrases = model ? overlayPhrases(model, slots, language) : [];
  return [...referencedIndexes(phrases)].flatMap((s) => {
    const user = map.indexOf(s);
    return user < 0 ? [] : [user + 1];
  });
}

/** 红是硬阻断：Flash 与视频多参考认图N / @图N / Image N（排除「地图5」等词），其余图片模型只认明确写的 @图N。 */
function taggedIndexes(model: ModelCapability | undefined, prompt: string): number[] {
  const pattern = isFlashShape(model) || isVideoModel(model) ? REFERENCE : TAG;
  return [...prompt.matchAll(pattern)].map((m) => Number(m.groups ? m.groups.tagged ?? m.groups.zhN ?? m.groups.enN : m[1]));
}

function outOfRangeTexts(model: ModelCapability | undefined, prompt: string, count: number): string[] {
  return [...new Set(taggedIndexes(model, prompt))]
    .filter((n) => n < 1 || n > count)
    .sort((a, b) => a - b)
    .map((n) => `提示词引用了图${n}，但只接了 ${count} 张参考图`);
}

/** 只有区域真的生效（叠加槽存在）时才校验「区域N」；没有框选时这两个字是普通文字。 */
function regionIssuesOf(slots: SlotRef[], prompt: string, language: ReturnType<typeof promptLanguage>): string[] {
  const regions = regionNames(slots, language).length;
  if (regions === 0) return [];
  return referencedRegions(prompt).filter((n) => n < 1 || n > regions).map((n) => `提示词引用了区域${n}，但只框选了 ${regions} 个区域`);
}

/** 区域矩形必须是 0–1 内的非空矩形；坐标类型只接受 point 与 bbox。 */
function regionRectInvalid(region: any): boolean {
  if (region.coordinate_kind !== undefined && !["point", "bbox"].includes(region.coordinate_kind)) return true;
  return region.rects.some((r: any) => !Array.isArray(r) || r.length !== 4 || r.some((n: any) => !Number.isFinite(n) || n < 0 || n > 1) || r[0] >= r[2] || r[1] >= r[3]);
}

function invalidRegionTexts(slots: SlotRef[]): string[] {
  return slots
    .filter((s) => {
      const region = s.regionData ?? s.coordinateRegion;
      return region ? regionRectInvalid(region) : false;
    })
    .map((s) => `图${s.userPort} 的区域坐标无效，需要0–1范围内的非空矩形`);
}

export function referenceProblemsOf(model: ModelCapability | undefined, slots: SlotRef[], prompt: string, includeRegionPhrases = true): ReferenceProblems {
  const language = promptLanguage(prompt);
  const count = imageRefMap(slots).length;
  const referenced = new Set([...referencedIndexes([prompt]), ...injectedReferences(model, slots, language, includeRegionPhrases)]);
  const unreferenced = count === 1 ? [] : Array.from({ length: count }, (_, i) => i + 1).filter((n) => !referenced.has(n));
  return {
    issues: [...outOfRangeTexts(model, prompt, count), ...(includeRegionPhrases ? regionIssuesOf(slots, prompt, language) : []), ...invalidRegionTexts(slots)],
    warnings: unreferenced.map((n) => `图${n} 已连接，尚未说明它的用途。可在提示词中点击参考图插入引用，并描述如何使用它。`),
    unreferenced,
  };
}

// ---- 「图N」：改写与校验共用 ----

const TAG = /@图\s*(\d+)/g;
/** 以「图」结尾的常见词：后面跟数字也不是在引用参考图（「地图2」「截图3」「示意图2」）。 */
const NOT_A_REF = "地|插|配|附|草|截|蓝|构|视|贴|拼|制|绘|作|底|示意|效果|线稿|素材|分镜|流程";
/**
 * 算作引用的写法：`@图N`、不带 @ 的「图N」（前面是 NOT_A_REF 里的词时不算）、`Image N`（不区分大小写）。
 * 换算与黄检查共用，保证「算作引用」的就一定被换算。
 */
const REFERENCE = new RegExp(`@图\\s*(?<tagged>\\d+)|(?<!${NOT_A_REF})(?<zhWord>图\\s*)(?<zhN>\\d+)|(?<enWord>\\bimage\\s*)(?<enN>\\d+)`, "gi");

/** 语言按用户文本（去掉 @图N 标记）里是否有汉字判定。 */
export function promptLanguage(prompt: string): PromptLanguage {
  return /\p{Script=Han}/u.test(prompt.replace(TAG, "")) ? "zh" : "en";
}

/** 用户序号 → 发送序号：第 N-1 项为用户图N 的发送序号。没有叠加槽时为恒等。 */
function imageRefMap(slots: SlotRef[]): number[] {
  return slots.filter((s) => s.kind === "image").map((s) => s.port);
}

/** `@图N` 按语言改写（中文「图N」、英文 `Image N`），用户序号换算成发送序号；越界序号原样保留（由校验标红）。 */
function rewriteImageRefs(prompt: string, map: number[]): string {
  const word = promptLanguage(prompt) === "zh" ? "图" : "Image ";
  const send = (n: number) => map[n - 1] ?? n;
  return prompt.replace(REFERENCE, (match, ...args) => {
    const { tagged, zhWord, zhN, enWord, enN } = args[args.length - 1] as Record<string, string | undefined>;
    if (tagged !== undefined) return `${word}${send(Number(tagged))}`;
    const [prefix, digits] = zhN !== undefined ? [zhWord, zhN] : [enWord, enN];
    const n = Number(digits);
    return send(n) === n ? match : `${prefix}${send(n)}`;
  });
}

function referencedIndexes(texts: string[]): Set<number> {
  const out = new Set<number>();
  for (const text of texts) for (const m of text.matchAll(REFERENCE)) out.add(Number(m.groups!.tagged ?? m.groups!.zhN ?? m.groups!.enN));
  return out;
}

function singleImageNote(language: PromptLanguage): string {
  return language === "zh"
    ? "本次提供一张参考图，编号为图1。请依据图1的视觉内容执行下方用户指令；指令中省略编号的图片指代均指图1。\n\n用户指定参考用途时，按指定用途使用图1。用户要求修改图片时，以图1为编辑基础，保留与修改要求无关的内容。\n\n用户指令："
    : "This request provides one reference image, identified as Image 1. Use the visual content of Image 1 to follow the user instructions below; image references without a number in those instructions refer to Image 1.\n\nWhen the user specifies a reference purpose, use Image 1 for that purpose. When the user asks to modify the image, use Image 1 as the editing base and preserve content unrelated to the requested changes.\n\nUser instructions:";
}

function referenceNote(count: number, language: PromptLanguage): string {
  if (language === "en") {
    if (count === 1) return "This request provides 1 reference image.";
    const ordered = Array.from({ length: count }, (_, i) => `Image ${i + 1}`).join(", ");
    return `This request provides ${count} reference images, in order: ${ordered}.`;
  }
  if (count <= 1) return `本次提供 ${count} 张参考图。`;
  const ordered = Array.from({ length: count }, (_, i) => `图${i + 1}`).join("、");
  return `本次提供 ${count} 张参考图，按顺序为${ordered}。`;
}

// ---- 「区域N」与区域固定句 ----

const colorName = (index: number, language: PromptLanguage) => REGION_COLORS[index % REGION_COLORS.length][language];

/**
 * 每个叠加槽一句区域固定句，模板取自能力表 region_hint_phrasing.highlight_overlay；无模板时为空。
 * 占位符：{overlay} 叠加图序号、{source} 原图序号、{colors} 该图各区域的颜色名。
 */
function overlayPhrases(model: ModelCapability, slots: SlotRef[], language: PromptLanguage): string[] {
  if (isQwenImage35Protocol(model)) return [];
  const template = model.region_hint_phrasing.highlight_overlay?.[language];
  if (!template) return [];
  const first = firstRegionOf(slots);
  return slots
    .filter((s) => s.kind === "overlay")
    .map((s) => {
      const colors = Array.from({ length: s.regionCount }, (_, k) => colorName(first.get(s.port)! + k, language)).join(language === "zh" ? "、" : ", ");
      return template.split("{source}").join(String(s.sourcePort)).split("{overlay}").join(String(s.port)).split("{colors}").join(colors);
    });
}

/** 区域编号 → 发送文本里的指代（区域1 → 紫色区域 / the purple region），按区域编号排列。 */
function officialReferences(text: string, model: ModelCapability): string {
  return isFlashShape(model) ? text.replace(/\bImage\s*(\d+)/gi, "图$1") : text;
}

function coordinateName(slot: SlotRef, index: number): string {
  const rect = slot.coordinateRegion!.rects[index];
  const q = (n: number) => Math.round(n * 999);
  return slot.coordinateRegion!.coordinate_kind === "point"
    ? `图${slot.port} <point>${q((rect[0] + rect[2]) / 2)} ${q((rect[1] + rect[3]) / 2)}</point>`
    : `图${slot.port} <bbox>${rect.map(q).join(" ")}</bbox>`;
}

function coordinatePhrases(slots: SlotRef[], language: PromptLanguage): string[] {
  return slots.filter((s) => s.coordinateRegion).map((s) => {
    const names = s.coordinateRegion!.rects.map((_, i) => coordinateName(s, i)).join(language === "zh" ? "、" : ", ");
    return language === "zh" ? `区域指示：${names}。按用户指令修改或保持这些区域，未要求修改的内容保持不变。` : `Region indicators: ${names}. Modify or preserve these regions as instructed; keep content unchanged where no change is requested.`;
  });
}

function regionNames(slots: SlotRef[], language: PromptLanguage): string[] {
  const first = firstRegionOf(slots);
  return slots.flatMap((s) => Array.from({ length: s.regionCount }, (_, i) => s.coordinateRegion ? coordinateName(s, i) : (language === "zh" ? `${colorName(first.get(s.port)! + i, language)}区域` : `the ${colorName(first.get(s.port)! + i, language)} region`)));
}

const REGION_REF = /区域\s*(\d+)|\bregion\s*(\d+)/gi;

/** 「区域N」/「Region N」改写为颜色指代；越界的编号原样保留（由校验标红）。 */
function rewriteRegionRefs(text: string, names: string[]): string {
  if (names.length === 0) return text;
  return text.replace(REGION_REF, (match, zh?: string, en?: string) => names[Number(zh ?? en) - 1] ?? match);
}

/** 提示词引用的区域编号（1 起）。 */
function referencedRegions(text: string): number[] {
  return [...new Set([...text.matchAll(REGION_REF)].map((m) => Number(m[1] ?? m[2])))].sort((a, b) => a - b);
}
