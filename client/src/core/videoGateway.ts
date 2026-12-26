// 异步视频网关协议抽象、注册与分派层：负责创建任务、轮询状态、尽力取消与敏感信息脱敏。
// 仅默认注册已通过团队网关实测夹具准入的协议（如 HappyWan）；未实测协议仍须通过注册或 RunDeps.videoProtocol 注入。
import type { VideoParams } from "./board";
import { isSupported, isVideoModel, type ModelCapability, type VideoCapability } from "./capabilities";
import { gatewayEndpoint, gatewayErrorDetail, gatewayRequestId, redactGatewayText, GatewayError, type FetchResponse, type GatewayConfig, type GatewayErrorCategory } from "./gateway";
import { HAPPYWAN_REQUEST_SHAPE, happywanProtocol } from "./happywanProtocol";
import { redactSourceAddress, registerCompatibleRequestShape } from "./modelSources";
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
  aspectRatio: string;
  watermark: boolean;
  references: VideoReferenceImage[];
}

export interface VideoCreateResult {
  remoteTaskId: string;
  pollPath?: string;
  requestId: string | null;
}

export interface VideoTaskMeta {
  durationSec?: number | null;
  resolution?: string | null;
}

export type VideoPollStatus = "pending" | "running" | "succeeded" | "failed" | "expired";

export type VideoPollResult =
  | { status: "pending" | "running"; requestId: string | null }
  | {
      status: "succeeded";
      videoUrl: string;
      downloadHeaders?: Record<string, string>;
      /** 协议适配器明确声明是否需要由来源注入托管凭据下载；false 表示匿名签名直链，即使同域也不附带来源凭据。 */
      requiresSourceAuth?: boolean;
      meta?: VideoTaskMeta;
      requestId: string | null;
    }
  | { status: "failed" | "expired"; reason: string; requestId: string | null };

export interface VideoProtocolHelpers {
  encodeDataUrl(mediaType: string, bytes: Uint8Array): string;
  mapStatus(raw: string): VideoPollStatus | null;
  redactSecret(text: string, apiKey: string): string;
  resolveUrl(path: string): string;
}

export interface VideoGatewayProtocol {
  buildCreateRequest(input: VideoGenerationInput, helpers: VideoProtocolHelpers): { path: string; body: unknown; headers?: Record<string, string> };
  parseCreateResponse(body: unknown, requestId: string | null, apiKey: string, helpers: VideoProtocolHelpers): VideoCreateResult;
  buildPollRequest(remote: RemoteTaskRecord): { path: string; headers?: Record<string, string> };
  parsePollResponse(body: unknown, requestId: string | null, apiKey: string, helpers: VideoProtocolHelpers): VideoPollResult;
  buildCancelRequest?(remote: RemoteTaskRecord): { method: string; path: string; headers?: Record<string, string> } | null;
}

const protocols = new Map<string, VideoGatewayProtocol>([[HAPPYWAN_REQUEST_SHAPE, happywanProtocol]]);

const STATUS_MAP: Record<string, VideoPollStatus> = {
  PENDING: "pending",
  QUEUED: "pending",
  SUBMITTED: "pending",
  RUNNING: "running",
  PROCESSING: "running",
  IN_PROGRESS: "running",
  SUCCEEDED: "succeeded",
  SUCCESS: "succeeded",
  COMPLETED: "succeeded",
  DONE: "succeeded",
  FAILED: "failed",
  ERROR: "failed",
  CANCELED: "failed",
  CANCELLED: "failed",
  TIMEOUT: "expired",
  EXPIRED: "expired",
};

const HTTP_STATUS_CATEGORY: Record<number, GatewayErrorCategory> = {
  401: "auth",
  403: "auth",
  429: "rate_limited",
};

/** 统一脱敏 API Key，避免错误原文泄露密钥。 */
export function redactSecret(text: string, apiKey: string): string {
  return apiKey ? text.split(apiKey).join("[REDACTED]") : text;
}

/** 将二进制图片编码为 data URL，供需要内联图片引用的视频协议复用。 */
function encodeVideoDataUrl(mediaType: string, bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) binary += String.fromCharCode(bytes[i]);
  return `data:${mediaType};base64,${btoa(binary)}`;
}

/** 将远端任务状态字符串归一化为统一枚举；未知状态返回 null。 */
function mapRemoteVideoStatus(raw: string): VideoPollStatus | null {
  return STATUS_MAP[raw.trim().toUpperCase()] ?? null;
}

const protocolHelpers: VideoProtocolHelpers = {
  encodeDataUrl: encodeVideoDataUrl,
  mapStatus: mapRemoteVideoStatus,
  redactSecret,
  resolveUrl: (path) => path,
};

function helpersForConfig(config: GatewayConfig): VideoProtocolHelpers {
  const base = config.baseUrl.trim().replace(/\/+$/, "");
  return {
    ...protocolHelpers,
    redactSecret: (text) => redactGatewayText(text, config),
    resolveUrl: (path) => (/^https?:\/\//i.test(path) ? path : gatewayEndpoint(base, path)),
  };
}

/** 异步视频协议注册表：用于已实测协议注册、检查请求形态是否就绪以及共享状态/脱敏辅助。 */
export const videoProtocols = {
  register(requestShape: string, protocol: VideoGatewayProtocol): () => void {
    protocols.set(requestShape, protocol);
    const unregisterShape = registerCompatibleRequestShape(requestShape);
    return () => {
      if (protocols.get(requestShape) === protocol) {
        protocols.delete(requestShape);
        unregisterShape();
      }
    };
  },
  has(requestShape: string, override?: VideoGatewayProtocol): boolean {
    return Boolean(override) || protocols.has(requestShape);
  },
  helpers: protocolHelpers,
};

function resolveProtocol(requestShape: string, override?: VideoGatewayProtocol): VideoGatewayProtocol {
  const protocol = override ?? protocols.get(requestShape);
  if (!protocol) throw new GatewayError("rejected", `当前版本尚未接入视频请求形态 ${requestShape}`);
  return protocol;
}

function categoryForStatus(status: number): GatewayErrorCategory {
  if (HTTP_STATUS_CATEGORY[status]) return HTTP_STATUS_CATEGORY[status];
  return status >= 500 ? "server" : "rejected";
}

function resolveVideoEndpoint(config: GatewayConfig, path: string): string {
  const base = config.baseUrl.trim().replace(/\/+$/, "");
  if (!base) throw new GatewayError("config", "未配置网关基础地址，请在高级设置中填写");
  if (!config.apiKey && !config.managedCredential) throw new GatewayError("config", "未配置 API 密钥，请在高级设置中填写");
  return gatewayEndpoint(base, path);
}

async function readJsonBody(response: FetchResponse): Promise<unknown> {
  const raw = await response.text().catch(() => "");
  if (!raw) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

function extractErrorFields(parsed: unknown): { code: string; msg: string } {
  const top = parsed as { code?: unknown; message?: unknown; error?: { code?: unknown; message?: unknown } } | undefined;
  const err = top?.error;
  const code = typeof err?.code === "string" && err.code ? err.code : typeof top?.code === "string" ? top.code : "";
  const rawMsg = typeof err?.message === "string" && err.message ? err.message : typeof top?.message === "string" ? top.message : "";
  return { code, msg: rawMsg };
}

function formatHttpError(response: FetchResponse, parsed: unknown, config: GatewayConfig, requestId: string | null): GatewayError {
  const { code, msg } = extractErrorFields(parsed);
  const detail = gatewayErrorDetail(response.status, code, msg, config);
  return new GatewayError(categoryForStatus(response.status), detail, response.status, requestId);
}

function isTaskExpiredError(error: GatewayError): boolean {
  if (error.status === 404 || error.status === 410) return true;
  return error.status === 400 && /task_not_exist/i.test(error.message);
}

function buildHeaders(config: GatewayConfig, body: unknown, extra?: Record<string, string>): Record<string, string> {
  const headers: Record<string, string> = { Accept: "application/json", ...extra, ...(config.managedCredential ? {} : { Authorization: `Bearer ${config.apiKey}` }) };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  return headers;
}

function videoSourceSelection(config: GatewayConfig) {
  if (!config.sourcePrefix) return {};
  const draftApiKey = !config.managedCredential && config.apiKey ? { draftApiKey: config.apiKey } : {};
  return {
    source: {
      prefix: config.sourcePrefix,
      baseUrl: config.baseUrl,
      ...draftApiKey,
      ...(config.expectedBaseUrl ? { expectedBaseUrl: config.expectedBaseUrl } : {}),
      ...(config.expectedCredentialRevision ? { expectedCredentialRevision: config.expectedCredentialRevision } : {}),
    },
  };
}

function videoJsonInit(config: GatewayConfig, method: string, body: unknown, extraHeaders?: Record<string, string>) {
  return {
    method,
    headers: buildHeaders(config, body, extraHeaders),
    body: body === undefined ? undefined : JSON.stringify(body),
    ...videoSourceSelection(config),
  };
}

function videoNetworkError(error: unknown, config: GatewayConfig): GatewayError {
  const raw = (error instanceof Error ? error.message : String(error)).replace(/^无法连接网关：/, "");
  return new GatewayError("network", redactGatewayText(`无法连接网关：${raw}`, config));
}

async function sendVideoJson(
  config: GatewayConfig,
  method: string,
  path: string,
  body?: unknown,
  extraHeaders?: Record<string, string>,
): Promise<{ body: object; requestId: string | null }> {
  const url = resolveVideoEndpoint(config, path);
  let response: FetchResponse;
  try {
    response = await config.fetch(url, videoJsonInit(config, method, body, extraHeaders));
  } catch (e) {
    throw videoNetworkError(e, config);
  }
  const requestId = gatewayRequestId(response.headers.get("X-Oneapi-Request-Id"), config);
  const parsed = await readJsonBody(response);
  if (response.status >= 400) throw formatHttpError(response, parsed, config, requestId);
  if (typeof parsed !== "object" || parsed === null) {
    throw new GatewayError("invalid_response", "网关返回了无法解析的响应", response.status, requestId);
  }
  return { body: parsed, requestId };
}

/** 创建异步视频生成任务，返回远端任务编号与轮询路径。 */
export async function createVideoTask(
  config: GatewayConfig,
  input: VideoGenerationInput,
  protocolOverride?: VideoGatewayProtocol,
): Promise<VideoCreateResult> {
  const protocol = resolveProtocol(input.model.request_shape, protocolOverride);
  const helpers = helpersForConfig(config);
  const req = protocol.buildCreateRequest(input, helpers);
  const res = await sendVideoJson(config, "POST", req.path, req.body, req.headers);
  const created = protocol.parseCreateResponse(res.body, res.requestId, config.apiKey, helpers);
  if (redactSourceAddress(created.remoteTaskId, config.baseUrl) !== created.remoteTaskId) {
    throw new GatewayError("invalid_response", "远端任务编号包含来源地址");
  }
  return { ...created, requestId: gatewayRequestId(created.requestId, config) };
}

/** 轮询异步视频任务当前状态；遇到 404/410 或 400 task_not_exist 视为远端任务不存在或已过期（expired）。 */
export async function pollVideoTask(
  config: GatewayConfig,
  remote: RemoteTaskRecord,
  protocolOverride?: VideoGatewayProtocol,
): Promise<VideoPollResult> {
  const protocol = resolveProtocol(remote.request_shape, protocolOverride);
  const helpers = helpersForConfig(config);
  const req = protocol.buildPollRequest(remote);
  try {
    const res = await sendVideoJson(config, "GET", req.path, undefined, req.headers);
    return protocol.parsePollResponse(res.body, res.requestId, config.apiKey, helpers);
  } catch (e) {
    if (e instanceof GatewayError && isTaskExpiredError(e)) {
      return { status: "expired", reason: "远端视频任务已过期或不存在", requestId: e.requestId };
    }
    throw e;
  }
}

/** 尽力取消远端视频任务；模型声明不支持或远端失败时静默返回 false，不抛错。 */
export async function cancelVideoTask(
  config: GatewayConfig,
  remote: RemoteTaskRecord,
  model?: ModelCapability,
  protocolOverride?: VideoGatewayProtocol,
): Promise<boolean> {
  if (isVideoModel(model) && !isSupported(model.video.supports_remote_cancel)) return false;
  const protocol = protocolOverride ?? protocols.get(remote.request_shape);
  const req = protocol?.buildCancelRequest?.(remote);
  if (!req) return false;
  try {
    await sendVideoJson(config, req.method, req.path, undefined, req.headers);
    return true;
  } catch {
    return false;
  }
}
