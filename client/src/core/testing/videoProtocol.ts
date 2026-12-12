// 受控测试用异步视频协议实现：仅用于单元测试注册或注入，不代表任何未实测的生产厂商协议。
import { GatewayError } from "../gateway";
import type { RemoteTaskRecord } from "../remoteTask";
import {
  videoProtocols,
  type VideoCreateResult,
  type VideoGatewayProtocol,
  type VideoGenerationInput,
  type VideoPollResult,
  type VideoProtocolHelpers,
} from "../videoGateway";
import { TEST_VIDEO_REQUEST_SHAPE } from "./videoCapabilities";

export const TEST_VIDEO_CREATE_PATH = "/v1/test-video/tasks";
export const TEST_VIDEO_TASKS_PREFIX = "/v1/test-video/tasks";

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function readString(obj: Record<string, unknown> | null, key: string): string | undefined {
  const value = obj?.[key];
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

function readPositiveNumber(obj: Record<string, unknown> | null, key: string): number | undefined {
  const value = obj?.[key];
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

function buildTestCreateRequest(input: VideoGenerationInput, helpers: VideoProtocolHelpers) {
  const inputPayload: Record<string, unknown> = { prompt: input.text };
  if (input.nativeNegativePrompt) inputPayload.negative_prompt = input.nativeNegativePrompt;
  if (input.references.length > 0) {
    inputPayload.media = input.references.map((ref) => ({
      type: ref.role,
      url: helpers.encodeDataUrl(ref.mediaType, ref.bytes),
    }));
  }
  const parameters: Record<string, unknown> = {
    resolution: input.video.resolution,
    ratio: input.aspectRatio,
    duration: input.video.duration,
    audio: input.video.audio,
    watermark: input.watermark,
    ...(input.model.fixed_params ?? {}),
  };
  return {
    path: TEST_VIDEO_CREATE_PATH,
    headers: { "X-Test-Video-Async": "enable" },
    body: { model: input.model.model_id, input: inputPayload, parameters },
  };
}

function parseTestCreateResponse(body: unknown, requestId: string | null, apiKey: string, helpers: VideoProtocolHelpers): VideoCreateResult {
  const root = asRecord(body);
  const output = asRecord(root?.output) ?? root;
  const remoteTaskId = readString(output, "task_id") ?? readString(output, "id");
  if (!remoteTaskId) {
    const errMsg = readString(root, "message") ?? readString(asRecord(root?.error), "message");
    throw new GatewayError("invalid_response", helpers.redactSecret(errMsg ?? "视频任务创建响应缺少 task_id", apiKey), null, requestId);
  }
  const reqId = readString(root, "request_id") ?? requestId;
  return {
    remoteTaskId,
    pollPath: `${TEST_VIDEO_TASKS_PREFIX}/${encodeURIComponent(remoteTaskId)}`,
    requestId: reqId ?? null,
  };
}

function readHeaders(obj: Record<string, unknown> | null, key: string): Record<string, string> | undefined {
  const raw = asRecord(obj?.[key]);
  if (!raw) return undefined;
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (typeof v === "string") out[k] = v;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

function parseTestPollResponse(body: unknown, requestId: string | null, apiKey: string, helpers: VideoProtocolHelpers): VideoPollResult {
  const root = asRecord(body);
  const output = asRecord(root?.output) ?? root;
  const reqId = readString(root, "request_id") ?? requestId ?? null;
  const rawStatus = readString(output, "task_status") ?? readString(output, "status");
  if (!rawStatus) throw new GatewayError("invalid_response", "视频任务轮询响应缺少状态字段", null, reqId);
  const status = helpers.mapStatus(rawStatus);
  if (!status) throw new GatewayError("invalid_response", helpers.redactSecret(`未知的视频任务状态：${rawStatus}`, apiKey), null, reqId);
  if (status === "pending" || status === "running") return { status, requestId: reqId };
  if (status === "succeeded") {
    const videoUrl = readString(output, "video_url") ?? readString(asRecord(output?.result), "video_url");
    if (!videoUrl) throw new GatewayError("invalid_response", "视频任务已成功但缺少下载地址", null, reqId);
    const durationSec =
      readPositiveNumber(output, "duration_sec") ??
      readPositiveNumber(output, "duration") ??
      readPositiveNumber(asRecord(root?.usage), "duration");
    const resolution = readString(output, "resolution");
    const downloadHeaders = readHeaders(output, "download_headers");
    return {
      status: "succeeded",
      videoUrl,
      ...(downloadHeaders ? { downloadHeaders } : {}),
      meta: { ...(durationSec !== undefined ? { durationSec } : {}), ...(resolution ? { resolution } : {}) },
      requestId: reqId,
    };
  }
  const code = readString(output, "code") ?? readString(root, "code");
  const message = readString(output, "message") ?? readString(root, "message");
  const combined = code && message && !message.includes(code) ? `${code}：${message}` : (message ?? code ?? "");
  const fallback = status === "expired" ? "远端视频任务已过期" : "远端视频生成失败";
  return { status, reason: helpers.redactSecret(combined || fallback, apiKey), requestId: reqId };
}

function pollPathFor(remote: RemoteTaskRecord): string {
  return remote.poll_path || `${TEST_VIDEO_TASKS_PREFIX}/${encodeURIComponent(remote.remote_task_id)}`;
}

export function createTestVideoProtocol(): VideoGatewayProtocol {
  return {
    buildCreateRequest: buildTestCreateRequest,
    parseCreateResponse: parseTestCreateResponse,
    buildPollRequest: (remote) => ({ path: pollPathFor(remote) }),
    parsePollResponse: parseTestPollResponse,
    buildCancelRequest: (remote) => ({ method: "POST", path: `${pollPathFor(remote).replace(/\/+$/, "")}/cancel` }),
  };
}

/** 在测试中注册受控异步视频协议，返回清理函数。 */
export function registerTestVideoProtocol(shape: string = TEST_VIDEO_REQUEST_SHAPE): () => void {
  return videoProtocols.register(shape, createTestVideoProtocol());
}
