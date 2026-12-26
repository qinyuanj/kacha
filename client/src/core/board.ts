// 画板文件：数据根/画板/<标题>.ugcboard.json。
// 任务目录是真源、画板只是视图；本模块只负责文件格式的读写、版本与未知字段保留、文件名派生。
import policy from "../../../contracts/board-policy.json" with { type: "json" };
import type { MediaType } from "./capabilities";
import { GPT_IMAGE_COMPLEXITIES, GPT_IMAGE_QUALITIES, isLayerSize, isOptimizePromptMode, LAYER_SIZES_TEXT, OPTIMIZE_PROMPT_MODES, type GptImageComplexity, type GptImageQuality, type LayerSize, type OptimizePromptMode, type OutputOptions } from "./gateway";
import type { PromptOptions } from "./sendPlan";
import type { AutoRatio, SizeSpec } from "./size";

/** 2：旧画板的阶段（顶层 stages）与定稿（结果节点 final）自 1.7.0 移除，读入照常接受、写回一律不再包含。旧版本照常读入，写回一律写本版本。 */
export const BOARD_FORMAT_VERSION = 2;
export const BOARD_EXTENSION = ".ugcboard.json";
/** 默认画板标题：来自 TS 与桌面存储 Go 共用的画板策略契约。 */
export const DEFAULT_BOARD_TITLE = policy.default_board_title;

type Json = Record<string, unknown>;
type Vec2 = [number, number];

/** 区域指示的渲染方式：画板区域记录与能力表 region_hint 共用。 */
export type RegionRender = "highlight_overlay" | "marked_image" | "bbox_tag";
export interface Region {
  rects: [number, number, number, number][];
  render: RegionRender;
  /** 坐标表达以矩形中心为 point 或矩形边界为 bbox；提示坐标为0–999。 */
  coordinate_kind?: "point" | "bbox";
}

interface NodeBase {
  id: string;
  pos: Vec2;
  size: Vec2;
  /** 本版本不认识的字段，写回时原样保留。 */
  extra: Json;
}

export interface PromptNode extends NodeBase {
  type: "prompt";
  text: string;
}

export interface ReferenceNode extends NodeBase {
  type: "reference";
  /** 数据根内为相对路径，根目录外为绝对路径。 */
  path: string;
  sha256: string;
  display_name: string;
}

/** 视频生成任务的输入模式：关键帧（首/尾帧或文生）或多参考图（#281 / #282）。 */
export type VideoInputMode = "keyframe" | "multi_reference";
/** 视频时长：整秒（正整数）或 "auto"（由模型自动决定）。 */
export type VideoDuration = number | "auto";

/** 生成任务节点的视频专属可选参数；非视频任务节点不落入此字段。 */
export interface VideoParams {
  mode: VideoInputMode;
  resolution: string;
  aspect_ratio: string;
  duration: VideoDuration;
  audio: boolean;
  [key: string]: unknown;
}

/** 视频结果节点的结构化元数据。 */
export interface VideoResultMeta {
  duration_sec: number | null;
  resolution: string | null;
  has_poster: boolean;
  [key: string]: unknown;
}

export interface TaskNode extends NodeBase {
  type: "task";
  model: string;
  size_spec: SizeSpec;
  image_ports: number;
  layer_decomposition: boolean;
  transparent_background: boolean;
  /** 缺省沿用 url/png/false；适用于 Seedream 全系与支持水印的模型。 */
  output_options?: OutputOptions;
  /** 发送提示词组装与链式默认选项（实验 B）；缺省全部开启。 */
  prompt_options?: PromptOptions;
  /** Seedream 提示词优化模式（实验 C）；缺省取模型默认。 */
  optimize_prompt_mode?: OptimizePromptMode;
  layer_size?: import("./gateway").LayerSize;
  /** 拆分图层的输出张数（正整数）；范围由能力表该工作流决定，画板不按模型改写。 */
  layer_max_images?: number;
  /** 拆分图层时顺带要回富文本 OCR（#178）；缺省关闭，没声明 OCR 的模型不落这个键。 */
  layer_text_recognition?: boolean;
  /** 视频生成任务的专属参数（#281）；非视频任务节点不落入此键。 */
  video?: VideoParams;
  /** 份数：一次运行 / 重新生成展开出的生成任务个数（正整数）；缺省 = 1。不进脏判据，不随页面并发上限改写。 */
  count?: number;
  /** 脏判据快照；未提交过为 null。本切片只读写不解释。 */
  last_submitted: Json | null;
}

export interface LayerRecord {
  /** 相对任务目录，形如 layers/01.png（按 z_index 升序编号）。 */
  file: string;
  z_index: number;
  /** Flash 图层为 { absolute, normalized }；旧结果为旧版四元数组。 */
  bounding_box: number[] | import("./gateway").LayerBoundingBox;
  /** 可选元数据（官方按可选返回，不臆造）。 */
  name?: string;
  description?: string;
  /** 文字图层的富文本 OCR（#178）；非文字层、艺术字、手写体没有这一项。 */
  text_recognition?: import("./gateway").TextRecognition;
}

export interface ResultRecord {
  model: string;
  prompt: string;
  negative_prompt: string;
  size_spec: SizeSpec;
  submitted_at: string;
  /** 拆分图层（有图层时写入）。 */
  layers?: LayerRecord[];
  [key: string]: unknown;
}

export interface ResultNode extends NodeBase {
  type: "result";
  task_id: string;
  file: string;
  /** 相对数据根，主引用。 */
  path: string;
  layer_count: number;
  /** 产出媒体类型；旧画板缺省按 "image" 处理且写回不补此键。 */
  media_type?: MediaType;
  /** 视频封面相对路径（相对数据根）。 */
  poster?: string;
  /** 视频元数据（时长、分辨率、是否有封面）。 */
  video?: VideoResultMeta;
  record: ResultRecord;
}

/** 本版本不认识的节点类型：整条原样保留，不渲染。 */
export interface UnknownNode {
  type: "unknown";
  id: string;
  raw: Json;
}

export type BoardNode = PromptNode | ReferenceNode | TaskNode | ResultNode | UnknownNode;

export type PortRef = [string, string];

export interface BoardEdge {
  from: PortRef;
  to: PortRef;
  source_layer: number | null;
  region: Region | null;
  system: boolean;
  extra: Json;
}

export interface Board {
  /** 读入时的版本；写回一律写 BOARD_FORMAT_VERSION。 */
  format_version: number;
  title: string;
  viewport: { zoom: number; x: number; y: number };
  nodes: BoardNode[];
  edges: BoardEdge[];
  /** 画板级最近选择的模型，新建任务节点默认用它；缺省 = 从未选过。 */
  last_model?: string | null;
  extra: Json;
}

/** 结果节点的媒体类型；旧画板省略 media_type 时缺省视为图片。 */
export function resultMediaType(node: Pick<ResultNode, "media_type">): MediaType {
  return node.media_type ?? "image";
}

/** 是否为视频结果节点。 */
export function isVideoResult(node: Pick<ResultNode, "media_type">): boolean {
  return resultMediaType(node) === "video";
}

/** 按节点身份查生成任务；同 id 的其他节点类型不作为任务。 */
export function findTask(board: Board, id: string): TaskNode | undefined {
  const node = board.nodes.find((n) => n.id === id);
  return node?.type === "task" ? node : undefined;
}

/** 任务节点的份数：缺省（旧画板、新建节点）为 1。 */
export function taskCount(task: TaskNode): number {
  return task.count ?? 1;
}

/**
 * last_submitted.copy_task_ids 的读取：同一次提交按份数展开时已派发的各份任务编号（份数 > 1 时才有，不参与脏判据）。
 * 字段缺失或不是数组时为空；其中不是字符串的项丢弃。客户端各处只经这里读这个字段。
 */
export function copyTaskIds(last: unknown): string[] {
  if (typeof last !== "object" || last === null) return [];
  const ids = (last as Json).copy_task_ids;
  return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === "string") : [];
}

/**
 * 一次运行（或重新生成）的份数：set = 节点设定的份数，actual = 实际展开的 min(set, 页面当前并发上限)（至少 1）；
 * actual < set 即本次被截断。截断规则只在这里，调用方在提交时算出并随任务固化。生成变体总是一份，不经过这里。
 */
export function runCopies(task: TaskNode, concurrency: number): { set: number; actual: number } {
  const set = taskCount(task);
  return { set, actual: Math.max(1, Math.min(set, concurrency)) };
}

export type ParsedBoard =
  | { kind: "ok"; board: Board }
  | { kind: "newer"; version: number }
  | { kind: "corrupt"; reason: string };

export function newBoard(title = DEFAULT_BOARD_TITLE): Board {
  return {
    format_version: BOARD_FORMAT_VERSION,
    title,
    viewport: { zoom: 1, x: 0, y: 0 },
    nodes: [],
    edges: [],
    extra: {},
  };
}

// ---- 读 ----

class Corrupt extends Error {}

const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

function need<T>(ok: boolean, value: unknown, what: string): T {
  if (!ok) throw new Corrupt(what);
  return value as T;
}
const str = (o: Json, k: string) => need<string>(typeof o[k] === "string", o[k], `${k} 必须是字符串`);
const num = (o: Json, k: string) => need<number>(typeof o[k] === "number" && Number.isFinite(o[k]), o[k], `${k} 必须是数字`);
const bool = (o: Json, k: string) => need<boolean>(typeof o[k] === "boolean", o[k], `${k} 必须是布尔值`);
const vec2 = (o: Json, k: string) =>
  need<Vec2>(Array.isArray(o[k]) && (o[k] as unknown[]).length === 2 && (o[k] as unknown[]).every((n) => typeof n === "number"), o[k], `${k} 必须是 [x, y]`);
const obj = (o: Json, k: string) => need<Json>(isObject(o[k]), o[k], `${k} 必须是对象`);
const nullableObj = (o: Json, k: string) => need<Json | null>(o[k] === null || isObject(o[k]), o[k], `${k} 必须是对象或 null`);

function extraOf(raw: Json, known: readonly string[]): Json {
  return Object.fromEntries(Object.entries(raw).filter(([k]) => !known.includes(k)));
}

function sizeSpec(o: Json, k: string): SizeSpec {
  const s = obj(o, k);
  const nullableStr = (key: string) => need<string | null>(s[key] === null || typeof s[key] === "string", s[key], `${k}.${key} 无效`);
  const nullableNum = (key: string) => need<number | null>(s[key] === null || typeof s[key] === "number", s[key], `${k}.${key} 无效`);
  // 保留 size_spec 内未知字段：直接沿用原对象。
  const spec: SizeSpec = { ...s, tier: nullableStr("tier"), ratio: nullableStr("ratio"), width: nullableNum("width"), height: nullableNum("height") };
  // 自动宽高比标记：没有（0.2.0 及更早的画板）或格式不对 = 手动。
  if ("auto_ratio" in s) spec.auto_ratio = autoRatio(s.auto_ratio);
  return spec;
}

function autoRatio(raw: unknown): AutoRatio | null {
  if (!isObject(raw) || typeof raw.ratio !== "string") return null;
  const image = typeof raw.image === "number" && Number.isInteger(raw.image) && raw.image > 0 ? raw.image : null;
  const src = raw.source;
  const source = Array.isArray(src) && src.length === 2 && src.every((n) => typeof n === "number" && n > 0) ? (src as [number, number]) : null;
  return { ratio: raw.ratio, image, source };
}

// source_board（#251 移出的「移出为新画板」）与 final（#253 移出的定稿）都是 1.7.0 移除的字段：认识的键但不读。
// 留在名单里是为了让它们不落进 extra 被原样写回——旧画板不该一直带着已移除的字段。
const NODE_KEYS = {
  prompt: ["id", "type", "pos", "size", "text"],
  reference: ["id", "type", "pos", "size", "path", "sha256", "display_name", "source_board"],
  task: ["id", "type", "pos", "size", "model", "size_spec", "image_ports", "layer_decomposition", "transparent_background", "output_options", "prompt_options", "optimize_prompt_mode", "layer_size", "layer_max_images", "layer_text_recognition", "video", "count", "last_submitted"],
  result: ["id", "type", "pos", "size", "task_id", "file", "path", "layer_count", "media_type", "poster", "video", "record", "final"],
} as const;

/** 图层尺寸的封闭取值；画板里出现别的值视为损坏，不静默断言。 */
function layerSizeOf(raw: unknown): LayerSize {
  return need<LayerSize>(isLayerSize(raw), raw, `layer_size 必须是 ${LAYER_SIZES_TEXT}`);
}

/** 拆分图层的输出张数：画板只要求正整数，范围由能力表该工作流决定（越界在 taskView 里标明）。 */
function layerMaxImagesOf(raw: unknown): number {
  return need<number>(Number.isInteger(raw) && (raw as number) >= 1, raw, "layer_max_images 必须是正整数");
}

/** 画板里的输出选项做结构化校验；取值越界即损坏（与 gateway.outputOptions 同口径，但损坏归画板格式）。 */
function outputOptionsOf(raw: unknown): OutputOptions {
  const o = need<Json>(isObject(raw), raw, "output_options 必须是对象");
  const format = need<OutputOptions["output_format"]>(o.output_format === "png" || o.output_format === "jpeg" || o.output_format === "webp", o.output_format, "output_options.output_format 必须是 png / jpeg / webp");
  const response = need<OutputOptions["response_format"]>(o.response_format === "url" || o.response_format === "b64_json", o.response_format, "output_options.response_format 必须是 url / b64_json");
  const quality = o.quality === undefined ? undefined : need<GptImageQuality>(GPT_IMAGE_QUALITIES.includes(o.quality as GptImageQuality), o.quality, "output_options.quality 无效");
  const complexity = o.complexity === undefined ? undefined : need<GptImageComplexity>(GPT_IMAGE_COMPLEXITIES.includes(o.complexity as GptImageComplexity), o.complexity, "output_options.complexity 无效");
  return {
    output_format: format,
    response_format: response,
    watermark: need<boolean>(typeof o.watermark === "boolean", o.watermark, "output_options.watermark 必须是布尔值"),
    ...(quality === undefined ? {} : { quality }),
    ...(complexity === undefined ? {} : { complexity }),
  };
}

/** 提示词组装与链式默认选项：四个布尔开关，允许旧文件局部缺省（缺省即 true），但类型错误视为损坏。 */
function optBool(o: Json, key: string): boolean {
  if (o[key] === undefined) return true;
  return need<boolean>(typeof o[key] === "boolean", o[key], `prompt_options.${key} 必须是布尔值`);
}

function promptOptionsOf(raw: unknown): PromptOptions {
  const o = need<Json>(isObject(raw), raw, "prompt_options 必须是对象");
  return {
    reference_note: optBool(o, "reference_note"),
    chain_phrase: optBool(o, "chain_phrase"),
    region_phrases: optBool(o, "region_phrases"),
    chained_opaque_background: optBool(o, "chained_opaque_background"),
    normalize_image_ref: optBool(o, "normalize_image_ref"),
  };
}

function optimizePromptModeOf(raw: unknown): OptimizePromptMode {
  return need<OptimizePromptMode>(isOptimizePromptMode(raw), raw, `optimize_prompt_mode 必须是 ${OPTIMIZE_PROMPT_MODES.join(" / ")}`);
}

function videoDurationOf(raw: unknown): VideoDuration {
  if (raw === "auto") return "auto";
  return need<number>(Number.isInteger(raw) && (raw as number) >= 1, raw, "video.duration 必须是正整数或 auto");
}

function videoParamsOf(raw: unknown): VideoParams {
  const o = need<Json>(isObject(raw), raw, "video 必须是对象");
  const mode = need<VideoInputMode>(o.mode === "keyframe" || o.mode === "multi_reference", o.mode, "video.mode 必须是 keyframe / multi_reference");
  const resolution = need<string>(typeof o.resolution === "string" && o.resolution.length > 0, o.resolution, "video.resolution 必须是非空字符串");
  const aspectRatio = need<string>(typeof o.aspect_ratio === "string" && o.aspect_ratio.length > 0, o.aspect_ratio, "video.aspect_ratio 必须是非空字符串");
  const duration = videoDurationOf(o.duration);
  const audio = need<boolean>(typeof o.audio === "boolean", o.audio, "video.audio 必须是布尔值");
  return { ...o, mode, resolution, aspect_ratio: aspectRatio, duration, audio };
}

function resultMediaTypeOf(raw: unknown): MediaType {
  return need<MediaType>(raw === "image" || raw === "video", raw, "media_type 必须是 image / video");
}

function videoResultMetaOf(raw: unknown): VideoResultMeta {
  const o = need<Json>(isObject(raw), raw, "result.video 必须是对象");
  const dur = o.duration_sec ?? null;
  const durationSec = need<number | null>(dur === null || (typeof dur === "number" && Number.isFinite(dur) && dur >= 0), dur, "result.video.duration_sec 无效");
  const res = o.resolution ?? null;
  const resolution = need<string | null>(res === null || typeof res === "string", res, "result.video.resolution 无效");
  const hasPoster = need<boolean>(typeof o.has_poster === "boolean", o.has_poster, "result.video.has_poster 必须是布尔值");
  return { ...o, duration_sec: durationSec, resolution, has_poster: hasPoster };
}

function parseNode(raw: unknown): BoardNode {
  const o = need<Json>(isObject(raw), raw, "节点必须是对象");
  const id = str(o, "id");
  const type = str(o, "type");
  if (!(type in NODE_KEYS)) return { type: "unknown", id, raw: o };
  const base = { id, pos: vec2(o, "pos"), size: vec2(o, "size"), extra: extraOf(o, NODE_KEYS[type as keyof typeof NODE_KEYS]) };
  switch (type) {
    case "prompt":
      return { ...base, type, text: str(o, "text") };
    case "reference":
      return {
        ...base,
        type,
        path: str(o, "path"),
        sha256: str(o, "sha256"),
        display_name: str(o, "display_name"),
      };
    case "task":
      return parseTaskNode(o, base);
    default:
      return parseResultNode(o, base);
  }
}

function parseTaskNode(o: Json, base: NodeBase): TaskNode {
  return {
    ...base,
    type: "task",
    model: str(o, "model"),
    size_spec: sizeSpec(o, "size_spec"),
    image_ports: num(o, "image_ports"),
    layer_decomposition: bool(o, "layer_decomposition"),
    ...(o.layer_size === undefined ? {} : { layer_size: layerSizeOf(o.layer_size) }),
    ...(o.layer_max_images === undefined ? {} : { layer_max_images: layerMaxImagesOf(o.layer_max_images) }),
    ...(o.layer_text_recognition === undefined ? {} : { layer_text_recognition: bool(o, "layer_text_recognition") }),
    transparent_background: bool(o, "transparent_background"),
    ...(o.output_options === undefined ? {} : { output_options: outputOptionsOf(o.output_options) }),
    ...(o.prompt_options === undefined ? {} : { prompt_options: promptOptionsOf(o.prompt_options) }),
    ...(o.optimize_prompt_mode === undefined ? {} : { optimize_prompt_mode: optimizePromptModeOf(o.optimize_prompt_mode) }),
    ...(o.video === undefined ? {} : { video: videoParamsOf(o.video) }),
    ...(o.count === undefined ? {} : { count: need<number>(Number.isInteger(o.count) && (o.count as number) >= 1, o.count, "count 必须是正整数") }),
    last_submitted: nullableObj(o, "last_submitted"),
  };
}

function parseResultNode(o: Json, base: NodeBase): ResultNode {
  const record = obj(o, "record");
  return {
    ...base,
    type: "result",
    task_id: str(o, "task_id"),
    file: str(o, "file"),
    path: str(o, "path"),
    layer_count: num(o, "layer_count"),
    ...(o.media_type === undefined ? {} : { media_type: resultMediaTypeOf(o.media_type) }),
    ...(o.poster === undefined ? {} : { poster: str(o, "poster") }),
    ...(o.video === undefined ? {} : { video: videoResultMetaOf(o.video) }),
    record: {
      ...record,
      model: str(record, "model"),
      prompt: str(record, "prompt"),
      negative_prompt: str(record, "negative_prompt"),
      size_spec: sizeSpec(record, "size_spec"),
      submitted_at: str(record, "submitted_at"),
    },
  };
}

function portRef(o: Json, k: string): PortRef {
  const v = o[k];
  return need<PortRef>(Array.isArray(v) && v.length === 2 && v.every((s) => typeof s === "string"), v, `${k} 必须是 [节点, 端口]`);
}

const EDGE_KEYS = ["from", "to", "source_layer", "region", "system"];

function parseEdge(raw: unknown): BoardEdge {
  const o = need<Json>(isObject(raw), raw, "连线必须是对象");
  const layer = o.source_layer ?? null;
  const region = o.region ?? null;
  return {
    from: portRef(o, "from"),
    to: portRef(o, "to"),
    source_layer: need<number | null>(layer === null || typeof layer === "number", layer, "source_layer 无效"),
    region: need<Region | null>(region === null || (isObject(region) && Array.isArray(region.rects) && typeof region.render === "string"), region, "region 无效"),
    system: o.system === true,
    extra: extraOf(o, EDGE_KEYS),
  };
}

// stages（#253 移出的阶段）同理：认识的键但不读，留在名单里只为了让旧画板写回时不再带着它。
const BOARD_KEYS = ["format_version", "title", "viewport", "nodes", "edges", "last_model", "stages"];

export function parseBoard(text: string): ParsedBoard {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return { kind: "corrupt", reason: "不是有效的 JSON" };
  }
  try {
    const o = need<Json>(isObject(raw), raw, "顶层必须是对象");
    const version = o.format_version;
    if (!Number.isInteger(version) || (version as number) < 1) throw new Corrupt("format_version 必须是正整数");
    if ((version as number) > BOARD_FORMAT_VERSION) return { kind: "newer", version: version as number };
    const board = parseBoardContents(o, version as number);
    return { kind: "ok", board };
  } catch (error) {
    if (error instanceof Corrupt) return { kind: "corrupt", reason: error.message };
    throw error;
  }
}

function parseBoardContents(o: Json, version: number): Board {
  const viewport = obj(o, "viewport");
  const board: Board = {
    format_version: version,
    title: str(o, "title"),
    viewport: { ...viewport, zoom: num(viewport, "zoom"), x: num(viewport, "x"), y: num(viewport, "y") },
    nodes: need<unknown[]>(Array.isArray(o.nodes), o.nodes, "nodes 必须是数组").map(parseNode),
    edges: need<unknown[]>(Array.isArray(o.edges), o.edges, "edges 必须是数组").map(parseEdge),
    extra: extraOf(o, BOARD_KEYS),
  };
  if (o.last_model !== undefined && o.last_model !== null) board.last_model = str(o, "last_model");
  return board;
}

export type OpenedBoard =
  | { kind: "ok"; board: Board; recoveredFromBak: boolean }
  | { kind: "newer"; version: number }
  | { kind: "corrupt"; reason: string };

/** 主文件损坏（或缺失）时回退 .bak；主文件是更新版本时拒开、不碰 .bak。 */
export function openBoard(mainText: string | null, bakText: string | null): OpenedBoard {
  const main = mainText === null ? null : parseBoard(mainText);
  if (main?.kind === "ok") return { kind: "ok", board: main.board, recoveredFromBak: false };
  if (main?.kind === "newer") return main;
  const bak = bakText === null ? null : parseBoard(bakText);
  if (bak?.kind === "ok") return { kind: "ok", board: bak.board, recoveredFromBak: true };
  if (bak?.kind === "newer") return bak;
  return { kind: "corrupt", reason: main?.kind === "corrupt" ? main.reason : "画板文件不存在" };
}

// ---- 写 ----

function serializeNode(node: BoardNode): Json {
  if (node.type === "unknown") return node.raw;
  const { extra, ...known } = node;
  return { ...known, ...extra };
}

function serializeEdge(edge: BoardEdge): Json {
  if (edge.system) return { from: edge.from, to: edge.to, system: true, ...edge.extra };
  return { from: edge.from, to: edge.to, source_layer: edge.source_layer, region: edge.region, ...edge.extra };
}

/** UTF-8 缩进 JSON。不写选中状态、运行状态、撤销栈——它们根本不在 Board 里。 */
export function serializeBoard(board: Board): string {
  const out = {
    // 读入旧版本的画板写回即升级。
    format_version: BOARD_FORMAT_VERSION,
    title: board.title,
    viewport: board.viewport,
    nodes: board.nodes.map(serializeNode),
    edges: board.edges.map(serializeEdge),
    ...(board.last_model ? { last_model: board.last_model } : {}),
    ...board.extra,
  };
  return `${JSON.stringify(out, null, 2)}\n`;
}

// ---- 文件名 ----

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

function fileStem(title: string): string {
  // 去 Windows / macOS 非法字符与控制字符；Windows 不允许结尾空格和点。
  // eslint-disable-next-line no-control-regex
  let stem = title.replace(/[<>:"/\\|?*\x00-\x1f]/g, "").trim().replace(/[. ]+$/, "");
  if (!stem) stem = DEFAULT_BOARD_TITLE;
  if (WINDOWS_RESERVED.test(stem)) stem = `${stem}_`;
  return stem;
}

/** 重名加 ` (2)`、` (3)`…；比较不区分大小写（Windows / macOS 默认文件系统），`self` 为当前文件名时不算重名。 */
export function uniqueBoardFileName(title: string, existing: string[], self?: string): string {
  const taken = new Set(existing.filter((n) => n !== self).map((n) => n.toLowerCase()));
  const stem = fileStem(title);
  for (let i = 1; ; i++) {
    const name = `${stem}${i === 1 ? "" : ` (${i})`}${BOARD_EXTENSION}`;
    if (!taken.has(name.toLowerCase())) return name;
  }
}
