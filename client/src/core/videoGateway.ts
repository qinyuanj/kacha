// 异步视频网关协议抽象（#284 / ADR 0030）：
// 按 request_shape 分派创建（createVideoTask）、轮询（pollVideoTask）与可选远端取消（cancelVideoTask）。
// 复用 gateway.ts 的配置校验、鉴权头、脱敏与 HTTP 错误分类；未实测模型严禁写入 capabilities.builtin.json。
import type { VideoParams } from "./board";
import { isSupported, type ModelCapability, type VideoCapability } from "./capabilities";
import { encodeDataUrl, GatewayError, redactSecret, sendGatewayJson, type GatewayConfig } from "./gateway";
import type { RemoteTaskRecord } from "./remoteTask";

export type VideoReferenceRole = "first_frame" | "last_frame" | "reference_image";

export interface VideoReferenceImage {
  role: VideoReferenceRole;
  mediaType: string;
  bytes: Uint8Array;
}

export interface VideoGenerationInput {
  model: ModelCapability & { video: VideoCapability };
  text: string;
  nativeNegativePrompt: string | null;
  video: VideoParams;
  /** 已解析的宽高比（无图 auto 已回落 fallback_ratio；有图可为 auto）。 */
  aspectRatio: string;
  watermark: boolean;
  references: VideoReferenceImage[];
}

export interface VideoTaskCreated {
  remoteTaskId: string;
  initialStatus: "pending" | "running";
  pollPath?: string;
  requestId: string | null;
}

export interface VideoTaskMeta {
  durationSec?: number | null;
  resolution?: string | null;
}

export type VideoPollResult =
  | { status: "pending"; requestId: string | null }
  | { status: "running"; progress?: number; requestId: string | null }
  | {
      status: "succeeded";
      videoUrl: string;
      downloadHeaders?: Record<string, string>;
      meta?: VideoTaskMeta;
      requestId: string | null;
    }
  | { status: "failed"; reason: string; code?: string; requestId: string | null }
  | { status: "expired"; reason: string; requestId: string | null };

export interface VideoCancelResult {
  supported: boolean;
  cancelled: boolean;
  requestId: string | null;
}

interface VideoRequestShape {
  buildCreate(input: VideoGenerationInput): { path: string; headers?: Record<string, string>; body: Record<string, unknown> };
  parseCreate(body: unknown, requestId: string | null): VideoTaskCreated;
  buildPoll(remote: Pick<RemoteTaskRecord, "remote_task_id" | "poll_path">): { path: string; headers?: Record<string, string> };
  parsePoll(body: unknown, requestId: string | null, apiKey: string): VideoPollResult;
  buildCancel?(remote: Pick<RemoteTaskRecord, "remote_task_id">): { method: "POST" | "DELETE"; path: string; headers?: Record<string, string> };
}

const HAPPYWAN_VIDEO_CREATE_PATH = "/api/v1/services/aigc/video-generation/video-synthesis";
const HAPPYWAN_VIDEO_TASK_PREFIX = "/api/v1/tasks";
const HAPPYWAN_ASYNC_SHAPE = "happywan_video_async";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmptyStr = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

function assertNoMixedVideoRoles(references: readonly VideoReferenceImage[]): void {
  const hasKeyframe = references.some((r) => r.role === "first_frame" || r.role === "last_frame");
  const hasMultiRef = references.some((r) => r.role === "reference_image");
  if (hasKeyframe && hasMultiRef) {
    throw new GatewayError("config", "首尾帧与多参考图片不能同时提交");
  }
}

function buildHappywanCreate(input: VideoGenerationInput): { path: string; headers: Record<string, string>; body: Record<string, unknown> } {
  assertNoMixedVideoRoles(input.references);
  const inputPayload: Record<string, unknown> = { prompt: input.text };
  if (input.nativeNegativePrompt) inputPayload.negative_prompt = input.nativeNegativePrompt;
  if (input.references.length > 0) {
    inputPayload.media = input.references.map((ref) => ({ type: ref.role, url: encodeDataUrl(ref.mediaType, ref.bytes) }));
  }
  const parameters: Record<string, unknown> = {
    resolution: input.video.resolution,
    ratio: input.aspectRatio === "auto" ? "adaptive" : input.aspectRatio,
    duration: input.video.duration === "auto" ? -1 : input.video.duration,
    audio: input.video.audio,
    watermark: input.watermark,
  };
  return {
    path: HAPPYWAN_VIDEO_CREATE_PATH,
    headers: { "X-DashScope-Async": "enable" },
    body: { model: input.model.model_id, input: inputPayload, parameters },
  };
}

function unwrapOutput(body: unknown): Record<string, unknown> | null {
  if (!isObj(body)) return null;
  return isObj(body.output) ? body.output : body;
}

function parseInitialStatus(raw: unknown): "pending" | "running" {
  const upper = nonEmptyStr(raw)?.toUpperCase();
  if (upper === "RUNNING" || upper === "PROCESSING" || upper === "IN_PROGRESS") return "running";
  return "pending";
}

function parseHappywanCreate(body: unknown, requestId: string | null): VideoTaskCreated {
  const out = unwrapOutput(body);
  const remoteTaskId = nonEmptyStr(out?.task_id) ?? nonEmptyStr(out?.id);
  if (!remoteTaskId) {
    throw new GatewayError("invalid_response", "视频任务创建响应缺少远端任务编号", 200, requestId);
  }
  const pollPath = nonEmptyStr(out?.poll_path) ?? undefined;
  return {
    remoteTaskId,
    initialStatus: parseInitialStatus(out?.task_status ?? out?.status),
    ...(pollPath ? { pollPath } : {}),
    requestId,
  };
}

function buildHappywanPoll(remote: Pick<RemoteTaskRecord, "remote_task_id" | "poll_path">): { path: string } {
  return { path: remote.poll_path ?? `${HAPPYWAN_VIDEO_TASK_PREFIX}/${encodeURIComponent(remote.remote_task_id)}` };
}

function buildHappywanCancel(remote: Pick<RemoteTaskRecord, "remote_task_id">): { method: "POST"; path: string } {
  return { method: "POST", path: `${HAPPYWAN_VIDEO_TASK_PREFIX}/${encodeURIComponent(remote.remote_task_id)}/cancel` };
}

function parseStringRecord(raw: unknown): Record<string, string> | undefined {
  if (!isObj(raw)) return undefined;
  const entries = Object.entries(raw).filter(([, v]) => typeof v === "string") as [string, string][];
  return entries.length ? Object.fromEntries(entries) : undefined;
}

function parseVideoUrl(out: Record<string, unknown>): string | null {
  const nested = isObj(out.video) ? out.video.url : undefined;
  const candidate = nonEmptyStr(out.video_url) ?? nonEmptyStr(nested) ?? nonEmptyStr(out.url);
  return candidate && /^https?:\/\//i.test(candidate) ? candidate : null;
}

function parseVideoMeta(out: Record<string, unknown>): VideoTaskMeta | undefined {
  const durRaw = out.duration_sec ?? out.duration ?? out.video_duration;
  const durationSec = typeof durRaw === "number" && Number.isFinite(durRaw) && durRaw > 0 ? durRaw : null;
  const resStr = nonEmptyStr(out.resolution);
  const dims =
    typeof out.width === "number" && typeof out.height === "number" && out.width > 0 && out.height > 0
      ? `${Math.round(out.width)}x${Math.round(out.height)}`
      : null;
  const resolution = resStr ?? dims;
  return durationSec !== null || resolution !== null ? { durationSec, resolution } : undefined;
}

function sanitizeRemoteFailure(out: Record<string, unknown>, body: unknown, apiKey: string): { reason: string; code?: string } {
  const errObj = isObj(out.error) ? out.error : isObj(body) && isObj(body.error) ? body.error : null;
  const code = nonEmptyStr(out.code) ?? nonEmptyStr(out.error_code) ?? nonEmptyStr(errObj?.code) ?? undefined;
  const msg = nonEmptyStr(out.message) ?? nonEmptyStr(out.error_message) ?? nonEmptyStr(errObj?.message) ?? "";
  const clipped = msg.slice(0, 120);
  const combined = code && !clipped.includes(code) ? [code, clipped].filter(Boolean).join("：") : clipped;
  const reason = redactSecret(combined || "远端视频生成失败", apiKey);
  return { reason, ...(code ? { code } : {}) };
}

const PENDING_STATES = new Set(["PENDING", "QUEUED", "SUBMITTED"]);
const RUNNING_STATES = new Set(["RUNNING", "PROCESSING", "IN_PROGRESS"]);
const SUCCEEDED_STATES = new Set(["SUCCEEDED", "COMPLETED", "SUCCESS"]);
const FAILED_STATES = new Set(["FAILED", "ERROR", "CANCELED", "CANCELLED"]);
const EXPIRED_STATES = new Set(["EXPIRED", "NOT_FOUND", "UNKNOWN"]);

function parseProgress(raw: unknown): number | undefined {
  return typeof raw === "number" && Number.isFinite(raw) && raw >= 0 && raw <= 100 ? raw : undefined;
}

function parseHappywanPoll(body: unknown, requestId: string | null, apiKey: string): VideoPollResult {
  const out = unwrapOutput(body);
  const rawStatus = nonEmptyStr(out?.task_status) ?? nonEmptyStr(out?.status);
  const status = rawStatus?.toUpperCase() ?? "";
  if (!out || !status) throw new GatewayError("invalid_response", "视频轮询响应缺少任务状态", 200, requestId);
  if (PENDING_STATES.has(status)) return { status: "pending", requestId };
  if (RUNNING_STATES.has(status)) {
    const progress = parseProgress(out.progress);
    return { status: "running", ...(progress !== undefined ? { progress } : {}), requestId };
  }
  if (SUCCEEDED_STATES.has(status)) {
    const videoUrl = parseVideoUrl(out);
    if (!videoUrl) throw new GatewayError("invalid_response", "视频生成成功响应缺少有效下载地址", 200, requestId);
    const downloadHeaders = parseStringRecord(out.download_headers);
    const meta = parseVideoMeta(out);
    return { status: "succeeded", videoUrl, ...(downloadHeaders ? { downloadHeaders } : {}), ...(meta ? { meta } : {}), requestId };
  }
  if (FAILED_STATES.has(status)) {
    return { status: "failed", ...sanitizeRemoteFailure(out, body, apiKey), requestId };
  }
  if (EXPIRED_STATES.has(status)) {
    return { status: "expired", reason: "远端视频任务已过期或不存在", requestId };
  }
  throw new GatewayError("invalid_response", `无法识别的视频任务状态：${status.slice(0, 40)}`, 200, requestId);
}

const VIDEO_REQUEST_SHAPES: Record<string, VideoRequestShape> = {
  [HAPPYWAN_ASYNC_SHAPE]: {
    buildCreate: buildHappywanCreate,
    parseCreate: parseHappywanCreate,
    buildPoll: buildHappywanPoll,
    parsePoll: parseHappywanPoll,
    buildCancel: buildHappywanCancel,
  },
};

/** 检查视频模型的异步 request_shape 是否已接入。 */
export function isVideoRequestShapeImplemented(model: Pick<ModelCapability, "request_shape">): boolean {
  return model.request_shape in VIDEO_REQUEST_SHAPES;
}

function videoShapeOf(shapeName: string): VideoRequestShape {
  const shape = VIDEO_REQUEST_SHAPES[shapeName];
  if (!shape) throw new GatewayError("config", `视频异步请求形态（${shapeName}）尚未实现`);
  return shape;
}

/** 创建异步视频任务：返回远端任务编号与初始状态。 */
export async function createVideoTask(config: GatewayConfig, input: VideoGenerationInput): Promise<VideoTaskCreated> {
  const shape = videoShapeOf(input.model.request_shape);
  const req = shape.buildCreate(input);
  const res = await sendGatewayJson(config, "POST", req.path, req.body, req.headers);
  return shape.parseCreate(res.body, res.requestId);
}

/** 按远端任务记录轮询异步视频任务状态；HTTP 404/410 映射为 expired。 */
export async function pollVideoTask(
  config: GatewayConfig,
  remote: Pick<RemoteTaskRecord, "remote_task_id" | "request_shape" | "poll_path">,
): Promise<VideoPollResult> {
  const shape = videoShapeOf(remote.request_shape);
  const req = shape.buildPoll(remote);
  try {
    const res = await sendGatewayJson(config, "GET", req.path, undefined, req.headers);
    return shape.parsePoll(res.body, res.requestId, config.apiKey);
  } catch (e) {
    if (e instanceof GatewayError && (e.status === 404 || e.status === 410)) {
      return { status: "expired", reason: "远端视频任务已过期或不存在", requestId: e.requestId };
    }
    throw e;
  }
}

/** 可选远端取消通知：仅当模型能力声明支持且协议形态实现取消端点时发出请求。 */
export async function cancelVideoTask(
  config: GatewayConfig,
  remote: Pick<RemoteTaskRecord, "remote_task_id" | "request_shape">,
  model?: ModelCapability,
): Promise<VideoCancelResult> {
  if (!model?.video || !isSupported(model.video.supports_remote_cancel)) {
    return { supported: false, cancelled: false, requestId: null };
  }
  const shape = VIDEO_REQUEST_SHAPES[remote.request_shape];
  if (!shape?.buildCancel) {
    return { supported: false, cancelled: false, requestId: null };
  }
  const req = shape.buildCancel(remote);
  const res = await sendGatewayJson(config, req.method, req.path, undefined, req.headers);
  return { supported: true, cancelled: true, requestId: res.requestId };
}
