// 任务目录：数据根/<UTC 日期>/<task_id>/（ADR 0010，任务目录是真源）。
// 派发时一次写入参考图快照与 task.json，之后不可变；成功后再写结果图，失败 / 取消时写结局记录。文件系统由调用方注入。
import type { CapabilityTable, VideoWorkflow } from "./capabilities";
import type { FittedRecord } from "./fitImage";
import type { Board, LayerRecord, RegionRender, VideoParams } from "./board";
import type { KeyframePort } from "./graph";
import { isMissingFileError } from "./remoteTask";

export type { LayerRecord };
import type { OptimizePromptMode, ReferenceImage, OutputOptions } from "./gateway";
import { GPT_IMAGE_COMPLEXITIES, GPT_IMAGE_QUALITIES, validLayerBox, validTextRecognition } from "./gateway";
import { joinPath } from "./paths";
import type { PromptOptions, SendPlan } from "./sendPlan";
import type { SizeSpec } from "./size";

export interface TaskFs {
  /** 原子写新文件；目标已存在时失败。 */
  writeNewFile(absPath: string, bytes: Uint8Array): Promise<void>;
  /** 读整个文件；不存在或读不了时失败。 */
  readFile(absPath: string): Promise<Uint8Array>;
}

/** 本地准备阶段的失败（读图、读写任务目录）。 */
export class LocalError extends Error {
  override name = "LocalError";
}

function readError(label: string, e: unknown): LocalError {
  return new LocalError(`读取${label}失败：${errorText(e)}`);
}

const pad = (n: number, width = 2) => String(n).padStart(width, "0");

/** `YYYYMMDDTHHMMSSZ-xxxxxxxx`：可按时间排序，随机段避免同秒冲突。 */
export function newTaskId(now: Date, random32: () => number = () => crypto.getRandomValues(new Uint32Array(1))[0]): string {
  const stamp = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}T${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}${pad(now.getUTCSeconds())}Z`;
  return `${stamp}-${(random32() >>> 0).toString(16).padStart(8, "0")}`;
}

/** 相对数据根的任务目录，正斜杠；日期取提交时刻的 UTC 日期。 */
function taskDirOf(submittedAt: Date, taskId: string): string {
  return `${submittedAt.toISOString().slice(0, 10)}/${taskId}`;
}

/** 由 task_id 开头的 UTC 时间戳还原任务目录；不是本工具生成的编号时为 null。 */
export function taskDirOfTaskId(taskId: string): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})T\d{6}Z-/.exec(taskId);
  return m ? `${m[1]}-${m[2]}-${m[3]}/${taskId}` : null;
}

/** 任务目录的第一层：UTC 日期目录。 */
const DATE_DIR = /^\d{4}-\d{2}-\d{2}$/;

/** 相对数据根的路径（正斜杠）落在 `<日期>/<task_id>/…` 里时返回任务目录，否则 null。 */
export function taskDirOfRelPath(rel: string): string | null {
  const parts = rel.split("/");
  return parts.length >= 3 && DATE_DIR.test(parts[0]) && parts[1] ? `${parts[0]}/${parts[1]}` : null;
}

/** 任务目录里某个文件（相对任务目录，可含 `layers/` 这类子目录）的绝对路径；任务编号不是本工具生成的时为 null。 */
export function taskFilePath(userRoot: string, taskId: string, file: string): string | null {
  const dir = taskDirOfTaskId(taskId);
  return dir ? taskPath(userRoot, dir, file) : null;
}

function sniffHeif(bytes: Uint8Array, ascii: (text: string, offset?: number) => boolean): { ext: string; mediaType: string } | null {
  if (!ascii("ftyp", 4)) return null;
  const brands = [8, ...Array.from({ length: Math.max(0, Math.floor((Math.min(bytes.length, 64) - 16) / 4)) }, (_, i) => 16 + i * 4)];
  if (brands.some((offset) => ["heic", "heix", "hevc", "hevx"].some((brand) => ascii(brand, offset)))) return { ext: "heic", mediaType: "image/heic" };
  if (brands.some((offset) => ["mif1", "msf1"].some((brand) => ascii(brand, offset)))) return { ext: "heif", mediaType: "image/heif" };
  return null;
}

function sniffBitmap(starts: (sig: number[]) => boolean): { ext: string; mediaType: string } | null {
  if (starts([0x42, 0x4d])) return { ext: "bmp", mediaType: "image/bmp" };
  if (starts([0x49, 0x49, 0x2a, 0x00]) || starts([0x4d, 0x4d, 0x00, 0x2a])) return { ext: "tiff", mediaType: "image/tiff" };
  return null;
}

export function sniffImage(bytes: Uint8Array): { ext: string; mediaType: string } | null {
  const starts = (sig: number[], offset = 0) => sig.every((b, i) => bytes[offset + i] === b);
  const ascii = (text: string, offset = 0) => starts([...text].map((c) => c.charCodeAt(0)), offset);
  if (starts([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) return { ext: "png", mediaType: "image/png" };
  if (starts([0xff, 0xd8, 0xff])) return { ext: "jpg", mediaType: "image/jpeg" };
  if (ascii("RIFF") && ascii("WEBP", 8)) return { ext: "webp", mediaType: "image/webp" };
  if (ascii("GIF87a") || ascii("GIF89a")) return { ext: "gif", mediaType: "image/gif" };
  const heif = sniffHeif(bytes, ascii);
  if (heif) return heif;
  return sniffBitmap(starts);
}

import { sha256Hex } from "./sha256";
import { errorText } from "./errors";

/** 生效能力表（内置 + 覆盖合并后）的摘要，记入 task.json 便于追溯当时的能力判断。 */
export function tableDigest(table: CapabilityTable): Promise<string> {
  return sha256Hex(new TextEncoder().encode(JSON.stringify(table)));
}

export type ReferenceSource =
  | { kind: "reference"; path: string; sha256: string }
  | { kind: "result"; task_id: string; file: string; source_layer?: number | null }
  /** 区域叠加图：由第 of 张（1 起）参考图合成。 */
  | { kind: "overlay"; of: number };

/** 叠加参考图记录的区域：矩形（归一化）、渲染方式、原图端口序号。 */
export interface ReferenceRegion {
  rects: [number, number, number, number][];
  render: RegionRender;
  coordinate_kind?: "point" | "bbox";
  source_port: number;
}

export interface SubmissionPlan {
  taskId: string;
  submittedAt: Date;
  model: string;
  prompt: string;
  negativePrompt: string;
  /** 发送计划：task.json 的 workflow 与 send_text 取自这里，请求也发它的发送文本。 */
  send: SendPlan;
  sizeSpec: SizeSpec;
  size: { width: number; height: number };
  layerDecomposition: boolean;
  layerSize?: import("./gateway").LayerSize;
  /** 拆分图层的输出张数；缺省用能力表该工作流的 default。 */
  layerMaxImages?: number;
  /** 拆分时要不要富文本 OCR（#178）；缺省不发。 */
  layerTextRecognition?: boolean;
  transparentBackground: boolean;
  outputOptions?: OutputOptions;
  promptOptions?: PromptOptions;
  optimizePromptMode?: OptimizePromptMode;
  /** 视频任务专属参数（仅视频任务写入）。 */
  video?: VideoParams;
  capabilityFormatVersion: number;
  capabilityTableSha256: string;
  /** 按参考图序号排列；叠加图紧随其原图。bytes 是发给模型的快照；fitted = 按模型规则处理过。 */
  references: { bytes: Uint8Array; source: ReferenceSource; port?: KeyframePort; region?: ReferenceRegion; fitted?: FittedRecord }[];
}

function taskPath(userRoot: string, relDir: string, file: string): string {
  return joinPath(userRoot, ...relDir.split("/"), file);
}

/** task.json 里的一条参考图记录。 */
export interface TaskRecordReference {
  /** 参考图快照文件名，相对任务目录。 */
  file: string;
  media_type: string;
  sha256: string;
  source: ReferenceSource;
  /** 视频关键帧角色（仅关键帧模式写入）。 */
  port?: KeyframePort;
  region?: ReferenceRegion;
  /** 发送前按模型规则处理过（#116）；#116 之前的任务目录没有，缺省即未处理。 */
  fitted?: FittedRecord;
}

/** 任务记录（task.json）：writeSubmission 写出、readSubmission 读回的同一份形状。 */
export interface TaskRecord {
  task_id: string;
  submitted_at: string;
  workflow: "image_edit" | "text_to_image" | VideoWorkflow;
  model: string;
  capability_format_version: number;
  capability_table_sha256: string;
  prompt: string;
  negative_prompt: string;
  /** 旧任务可能是旧口径（#113：叠加图占用户序号），仅供追溯；重新生成按当前规则重算。 */
  send_text: string;
  size_spec: SizeSpec;
  size: { width: number; height: number };
  layer_decomposition: boolean;
  layer_size?: import("./gateway").LayerSize;
  layer_max_images?: number;
  /** 这次提交要了富文本 OCR（#178）；旧任务没有这个字段，缺省即没要。 */
  layer_text_recognition?: boolean;
  transparent_background: boolean;
  output_options?: OutputOptions;
  prompt_options?: PromptOptions;
  optimize_prompt_mode?: OptimizePromptMode;
  /** 视频生成任务的专属参数（仅视频任务写入）。 */
  video?: VideoParams;
  /** 按发送序号排列。 */
  references: TaskRecordReference[];
}

function optionalRecordFields(plan: SubmissionPlan): Partial<TaskRecord> {
  return {
    ...(plan.layerSize ? { layer_size: plan.layerSize } : {}),
    ...(plan.layerMaxImages === undefined ? {} : { layer_max_images: plan.layerMaxImages }),
    ...(plan.layerTextRecognition ? { layer_text_recognition: true } : {}),
    ...(plan.outputOptions ? { output_options: plan.outputOptions } : {}),
    ...(plan.promptOptions ? { prompt_options: plan.promptOptions } : {}),
    ...(plan.optimizePromptMode ? { optimize_prompt_mode: plan.optimizePromptMode } : {}),
    ...(plan.video ? { video: plan.video } : {}),
  };
}

/** 写参考图快照 reference-N.ext 与 task.json；返回任务目录（相对数据根，正斜杠）与发给网关的参考图。 */
export async function writeSubmission(fs: Pick<TaskFs, "writeNewFile">, userRoot: string, plan: SubmissionPlan): Promise<{ relDir: string; references: (ReferenceImage & { port?: KeyframePort })[] }> {
  const kinds = plan.references.map((ref, i) => {
    const kind = sniffImage(ref.bytes);
    if (!kind) throw new Error(`图${i + 1} 不是可识别的图片格式`);
    return kind;
  });
  const dir = taskDirOf(plan.submittedAt, plan.taskId);
  const references: TaskRecordReference[] = [];
  for (const [i, ref] of plan.references.entries()) {
    const file = `reference-${i + 1}.${kinds[i].ext}`;
    await fs.writeNewFile(taskPath(userRoot, dir, file), ref.bytes);
    references.push({
      file,
      media_type: kinds[i].mediaType,
      sha256: await sha256Hex(ref.bytes),
      source: ref.source,
      ...(ref.port ? { port: ref.port } : {}),
      ...(ref.region ? { region: ref.region } : {}),
      ...(ref.fitted ? { fitted: ref.fitted } : {}),
    });
  }
  const record: TaskRecord = {
    task_id: plan.taskId,
    submitted_at: plan.submittedAt.toISOString(),
    workflow: plan.send.videoWorkflow ?? plan.send.workflow,
    model: plan.model,
    capability_format_version: plan.capabilityFormatVersion,
    capability_table_sha256: plan.capabilityTableSha256,
    prompt: plan.prompt,
    negative_prompt: plan.negativePrompt,
    send_text: plan.send.text,
    size_spec: plan.sizeSpec,
    size: plan.size,
    layer_decomposition: plan.layerDecomposition,
    ...optionalRecordFields(plan),
    transparent_background: plan.transparentBackground,
    references,
  };
  await fs.writeNewFile(taskPath(userRoot, dir, TASK_RECORD_FILE), new TextEncoder().encode(`${JSON.stringify(record, null, 2)}\n`));
  return { relDir: dir, references: plan.references.map((ref, i) => ({ mediaType: kinds[i].mediaType, bytes: ref.bytes, ...(ref.port ? { port: ref.port } : {}) })) };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/** 快照文件名只能是任务目录里的普通文件名，不许带目录。 */
const isPlainFileName = (v: unknown): v is string => typeof v === "string" && v !== "" && !/[\\/]/.test(v) && v !== "." && v !== "..";

function validReferenceRegion(region: unknown): boolean {
  return region === undefined || (isObject(region) && Array.isArray(region.rects) && typeof region.source_port === "number");
}

function validTaskReference(ref: unknown): boolean {
  return isObject(ref) && isPlainFileName(ref.file) && isObject(ref.source) && typeof ref.source.kind === "string" && validReferenceRegion(ref.region);
}

function isValidTaskSize(size: unknown): boolean {
  return isObject(size) && typeof size.width === "number" && typeof size.height === "number";
}

function isOutputFormat(value: unknown): boolean {
  return value === "png" || value === "jpeg" || value === "webp";
}

function isResponseFormat(value: unknown): boolean {
  return value === "url" || value === "b64_json";
}

function isOptionalOutputEnum(value: unknown, allowed: readonly string[]): boolean {
  return value === undefined || allowed.includes(value as string);
}

/** 重新生成会沿用 task.json 的输出选项，因此持久化记录里的格式/质量/复杂度也必须仍是受控枚举。 */
function validOutputOptions(raw: unknown): boolean {
  if (!isObject(raw)) return false;
  return isOutputFormat(raw.output_format) && isResponseFormat(raw.response_format) && typeof raw.watermark === "boolean"
    && isOptionalOutputEnum(raw.quality, GPT_IMAGE_QUALITIES) && isOptionalOutputEnum(raw.complexity, GPT_IMAGE_COMPLEXITIES);
}

function isValidTaskRecord(raw: unknown): boolean {
  return (
    isObject(raw) &&
    typeof raw.model === "string" &&
    typeof raw.prompt === "string" &&
    isValidTaskSize(raw.size) &&
    (raw.output_options === undefined || validOutputOptions(raw.output_options)) &&
    Array.isArray(raw.references) &&
    raw.references.every(validTaskReference)
  );
}

/** 解析 task.json；只校验重新生成必需的字段（model、prompt、size、references[].file / source），不合格即损坏。 */
function parseTaskRecord(bytes: Uint8Array): TaskRecord {
  const corrupt = () => new LocalError("上次任务的任务记录已损坏");
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw corrupt();
  }
  if (!isValidTaskRecord(raw)) throw corrupt();
  // 只校验重新生成读到的字段（model / prompt / size / references 的 file、source、region）；其余字段按写入口径信任，仅供追溯。
  return raw as unknown as TaskRecord;
}

/** 只读任务目录的 task.json（不读参考图快照）；供跨会话续查等仅需任务元数据的场景复用。 */
export async function readTaskRecord(fs: Pick<TaskFs, "readFile">, userRoot: string, taskId: string): Promise<TaskRecord> {
  const dir = taskDirOfTaskId(taskId);
  if (!dir) throw new LocalError(`上次任务的任务编号无效：${taskId}`);
  let bytes: Uint8Array;
  try {
    bytes = await fs.readFile(taskPath(userRoot, dir, TASK_RECORD_FILE));
  } catch (e) {
    throw readError("上次任务的任务记录", e);
  }
  return parseTaskRecord(bytes);
}

/**
 * 读回一次提交：任务记录与全部参考图快照（references 与 record.references 同序），与 writeSubmission 对称。
 * 只校验重新生成必需的字段；未知字段忽略，fitted / region 缺省即旧口径。
 */
export async function readSubmission(fs: Pick<TaskFs, "readFile">, userRoot: string, taskId: string): Promise<{ record: TaskRecord; references: Uint8Array[] }> {
  const record = await readTaskRecord(fs, userRoot, taskId);
  const dir = taskDirOfTaskId(taskId)!;
  const references: Uint8Array[] = [];
  for (const [i, ref] of record.references.entries()) {
    try {
      references.push(await fs.readFile(taskPath(userRoot, dir, ref.file)));
    } catch (e) {
      throw readError(`上次任务的图${i + 1}`, e);
    }
  }
  return { record, references };
}

/** 写结果图 result.<ext>；返回文件名与相对数据根的路径（画板结果节点的主引用）。 */
export async function saveResult(fs: Pick<TaskFs, "writeNewFile">, userRoot: string, relDir: string, bytes: Uint8Array): Promise<{ file: string; path: string }> {
  const kind = sniffImage(bytes);
  if (!kind) throw new Error("结果不是可识别的图片");
  const file = `result.${kind.ext}`;
  await fs.writeNewFile(taskPath(userRoot, relDir, file), bytes);
  return { file, path: `${relDir}/${file}` };
}

export interface LayerImage {
  bytes: Uint8Array;
  zIndex: number;
  boundingBox: LayerRecord["bounding_box"];
  name?: string;
  description?: string;
  /** 文字图层的 OCR 结果（#178）；没有就不写进 layers.json。 */
  textRecognition?: LayerRecord["text_recognition"];
}

/** 图层文件名（相对任务目录）：layers/<两位序号>.<ext>，序号 1 起、按 z_index 升序。 */
export function layerFileName(index: number, ext = "png"): string {
  return `layers/${pad(index)}.${ext}`;
}

/** 拆分图层落盘：按 z_index 升序写 layers/01.<ext>…；返回写盘后的图层记录。 */
export async function saveLayers(fs: Pick<TaskFs, "writeNewFile">, userRoot: string, relDir: string, layers: LayerImage[], metadata?: { base: { z_index: 0; name?: string; description?: string } }): Promise<LayerRecord[]> {
  const ordered = [...layers].sort((a, b) => a.zIndex - b.zIndex);
  const out: LayerRecord[] = [];
  for (const [i, layer] of ordered.entries()) {
    const kind = sniffImage(layer.bytes);
    if (!kind) throw new Error(`图层${i + 1} 不是可识别的图片`);
    const file = layerFileName(i + 1, kind.ext);
    await fs.writeNewFile(taskPath(userRoot, relDir, file), layer.bytes);
    out.push({
      file,
      z_index: layer.zIndex,
      bounding_box: layer.boundingBox,
      ...(layer.name !== undefined ? { name: layer.name } : {}),
      ...(layer.description !== undefined ? { description: layer.description } : {}),
      ...(layer.textRecognition === undefined ? {} : { text_recognition: layer.textRecognition }),
    });
  }
  await fs.writeNewFile(taskPath(userRoot, relDir, "layers.json"), new TextEncoder().encode(layersExportJson(out, metadata?.base)));
  return out;
}

/** layers.json 的底图身份（可选）：file 为导出包里实际写出的底图文件名。 */
export interface LayersBase {
  file?: string;
  z_index: 0;
  name?: string;
  description?: string;
}

/** 导出用 layers.json 内容：与结果记录里的 layers 一致；base 为底图身份（file 在导出包里指向实际写出的底图文件名）。 */
export function layersExportJson(layers: LayerRecord[], base?: LayersBase): string {
  return `${JSON.stringify({ ...(base ? { base } : {}), layers }, null, 2)}\n`;
}

function validLayerLabels(layer: Record<string, unknown>): boolean {
  return (layer.name === undefined || typeof layer.name === "string") && (layer.description === undefined || typeof layer.description === "string");
}

function validLayersBase(base: unknown): boolean {
  return base === undefined || (isObject(base) && (base.z_index === undefined || base.z_index === 0) && (base.file === undefined || typeof base.file === "string") && validLayerLabels(base));
}

function validLayerRecord(layer: unknown, index: number): boolean {
  return (
    isObject(layer) &&
    layer.z_index === index + 1 &&
    typeof layer.file === "string" &&
    /^layers\/\d{2}\.png$/.test(layer.file) &&
    validLayerBox(layer.bounding_box) &&
    validLayerLabels(layer) &&
    // OCR 是可选附带信息：没写 = 没拿到；写了就必须是完整形状（#178）。
    validTextRecognition(layer.text_recognition)
  );
}

/** 解析并校验 layers.json：底图身份（可选，z_index 缺省补 0）与图层记录；损坏或关键身份 / 定位无效明确失败。 */
export function parseLayersFile(bytes: Uint8Array): { base?: LayersBase; layers: LayerRecord[] } {
  let raw: unknown;
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    throw new LocalError("图层元数据损坏");
  }
  const base = isObject(raw) ? raw.base : undefined;
  const validBase = validLayersBase(base);
  const layers = isObject(raw) ? raw.layers : undefined;
  const validLayers =
    Array.isArray(layers) &&
    layers.length <= 16 &&
    layers.every(validLayerRecord);
  if (!validBase || !validLayers) throw new LocalError("图层元数据损坏");
  return { ...(base === undefined ? {} : { base: { ...(base as object), z_index: 0 } as LayersBase }), layers: layers as LayerRecord[] };
}

/** 读任务目录真源的图层元数据；没有 layers.json（旧普通结果）为 null，损坏或关键身份 / 定位无效为明确失败。 */
export async function readLayers(fs: Pick<TaskFs, "readFile">, userRoot: string, taskId: string): Promise<LayerRecord[] | null> {
  const path = taskFilePath(userRoot, taskId, "layers.json");
  if (!path) return null;
  let bytes: Uint8Array;
  try {
    bytes = await fs.readFile(path);
  } catch {
    return null;
  }
  return parseLayersFile(bytes).layers;
}

function hasLayeredResult(node: Board["nodes"][number]): node is import("./board").ResultNode {
  return node.type === "result" && ((node.layer_count ?? 0) > 0 || node.record.layers !== undefined);
}

/** 打开时按任务目录真源恢复拆分结果的图层（画板只冗余展示）；旧普通结果没有 layers.json，保持兼容。 */
export async function restoreResultLayers(fs: Pick<TaskFs, "readFile">, userRoot: string, board: Board): Promise<Board> {
  const nodes = await Promise.all(
    board.nodes.map(async (node) => {
      if (!hasLayeredResult(node)) return node;
      const layers = await readLayers(fs, userRoot, node.task_id);
      return layers === null ? node : { ...node, layer_count: layers.length, record: { ...node.record, layers } };
    }),
  );
  return { ...board, nodes };
}

/** 失败结局：label 是脱敏类别，detail 是脱敏后的具体说明；旧结局记录没有 detail。 */
export interface TaskFailure {
  kind: "failed";
  label: string;
  detail?: string;
}

/** 没有结果图的任务的结局；没有记录 = 上次进行中时程序异常退出（已中断）。 */
export type TaskOutcome = TaskFailure | { kind: "cancelled"; gatewayMayContinue: boolean };

/** 任务记录与结局记录的文件名（相对任务目录）。 */
export const TASK_RECORD_FILE = "task.json";
export const OUTCOME_FILE = "outcome.json";

/** 写结局记录 outcome.json：失败含脱敏类别与截断后的具体说明，取消记网关是否可能继续。 */
export async function writeOutcome(fs: Pick<TaskFs, "writeNewFile">, userRoot: string, relDir: string, outcome: TaskOutcome): Promise<void> {
  const record = outcome.kind === "failed"
    ? { outcome: "failed", label: outcome.label, detail: outcome.detail }
    : { outcome: "cancelled", gateway_may_continue: outcome.gatewayMayContinue };
  await fs.writeNewFile(taskPath(userRoot, relDir, OUTCOME_FILE), new TextEncoder().encode(`${JSON.stringify(record, null, 2)}\n`));
}

/** 按任务编号读结局记录；没有记录（HTTP 404 或桌面 PortError missing）或读不懂为 null。
 *  其他读失败（401、5xx、断网）必须抛出：它们不是「没有结局记录」，否则会把故障显示成已中断。 */
export async function readOutcome(fs: Pick<TaskFs, "readFile">, userRoot: string, taskId: string): Promise<TaskOutcome | null> {
  const path = taskFilePath(userRoot, taskId, OUTCOME_FILE);
  if (!path) return null;
  return fs.readFile(path).then(parseOutcome, (e) => {
    if (isMissingFileError(e)) return null;
    throw e;
  });
}

export function parseOutcome(bytes: Uint8Array): TaskOutcome | null {
  let raw: { outcome?: unknown; label?: unknown; detail?: unknown; gateway_may_continue?: unknown };
  try {
    raw = JSON.parse(new TextDecoder().decode(bytes));
  } catch {
    return null;
  }
  if (raw?.outcome === "failed" && typeof raw.label === "string")
    return { kind: "failed", label: raw.label, ...(typeof raw.detail === "string" ? { detail: raw.detail } : {}) };
  if (raw?.outcome === "cancelled") return { kind: "cancelled", gatewayMayContinue: raw.gateway_may_continue !== false };
  return null;
}
