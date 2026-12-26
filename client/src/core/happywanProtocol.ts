// HappyWan 团队网关协议适配器（happywan_openai_video）：
// 严格对齐 2026-12-12-team-gateway-happywan 实测脱敏夹具与 docs/contracts/team-gateway-contract.md。
import { GatewayError } from "./gateway";
import type { RemoteTaskRecord } from "./remoteTask";
import type {
  VideoCreateResult,
  VideoGatewayProtocol,
  VideoGenerationInput,
  VideoPollResult,
  VideoProtocolHelpers,
  VideoReferenceImage,
  VideoTaskMeta,
} from "./videoGateway";

export const HAPPYWAN_REQUEST_SHAPE = "happywan_openai_video";

type JsonRecord = Record<string, unknown>;

const isRecord = (v: unknown): v is JsonRecord => typeof v === "object" && v !== null && !Array.isArray(v);
const nonEmptyString = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);

function attachKeyframeUrls(payload: JsonRecord, refs: VideoReferenceImage[], helpers: VideoProtocolHelpers): void {
  for (const ref of refs) {
    if (ref.role === "reference_image") {
      throw new GatewayError("rejected", "当前网关 HappyWan 不支持多参考图模式");
    }
    const key = ref.role === "first_frame" ? "first_frame_url" : "last_frame_url";
    if (key in payload) throw new GatewayError("rejected", `关键帧重复传入：${ref.role}`);
    payload[key] = helpers.encodeDataUrl(ref.mediaType, ref.bytes);
  }
}

function buildCreateRequest(input: VideoGenerationInput, helpers: VideoProtocolHelpers) {
  const body: JsonRecord = {
    model: input.model.model_id,
    prompt: input.text,
    // 始终显式发送 resolution、ratio 与 duration，防止网关缺省回落 1080P × 45s 高额预授权；
    // 自动比例发 ratio: "adaptive" 且绝不传 size（传 size 会触发精确像素表校验）。
    resolution: input.video.resolution,
    ratio: input.aspectRatio === "auto" ? "adaptive" : input.aspectRatio,
    duration: input.video.duration === "auto" ? -1 : input.video.duration,
  };
  attachKeyframeUrls(body, input.references, helpers);
  return { path: "/v1/videos", body };
}

function parseCreateResponse(body: unknown, requestId: string | null): VideoCreateResult {
  const id = isRecord(body) ? nonEmptyString(body.id) : null;
  if (!id) throw new GatewayError("invalid_response", "网关创建视频任务未返回有效任务编号", null, requestId);
  return { remoteTaskId: id, pollPath: `/v1/videos/${encodeURIComponent(id)}`, requestId };
}

function buildPollRequest(remote: RemoteTaskRecord) {
  return { path: remote.poll_path || `/v1/videos/${encodeURIComponent(remote.remote_task_id)}` };
}

function parseFailureReason(body: JsonRecord, apiKey: string, helpers: VideoProtocolHelpers): string {
  const nested = isRecord(body.error) ? body.error : null;
  const code = nonEmptyString(nested?.code) ?? nonEmptyString(body.code) ?? "";
  const msg = nonEmptyString(nested?.message) ?? nonEmptyString(body.message) ?? "";
  const raw = code && msg && !msg.includes(code) ? `${code}：${msg}` : msg || code || "远端视频生成失败";
  return helpers.redactSecret(raw, apiKey).slice(0, 160);
}

function parseSeconds(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value;
  if (typeof value === "string" && value.trim()) {
    const n = Number(value.trim());
    if (Number.isFinite(n) && n > 0) return n;
  }
  return null;
}

function parseMeta(body: JsonRecord): VideoTaskMeta | undefined {
  const durationSec = parseSeconds(body.seconds);
  const resolution = nonEmptyString(body.size);
  if (durationSec === null && resolution === null) return undefined;
  return { ...(durationSec !== null ? { durationSec } : {}), ...(resolution !== null ? { resolution } : {}) };
}

function parseSucceeded(body: JsonRecord, requestId: string | null, apiKey: string, helpers: VideoProtocolHelpers): VideoPollResult {
  const id = nonEmptyString(body.id);
  const meta = parseMeta(body);
  // 默认走网关 /v1/videos/{id}/content（需携带 Bearer 鉴权，无 302 跨主机重定向）；缺 id 时兜底直链 video_url（不带鉴权头）。
  if (id) {
    const contentPath = `/v1/videos/${encodeURIComponent(id)}/content`;
    return {
      status: "succeeded",
      videoUrl: helpers.resolveUrl(contentPath),
      requiresSourceAuth: true,
      ...(apiKey ? { downloadHeaders: { Authorization: `Bearer ${apiKey}` } } : {}),
      ...(meta ? { meta } : {}),
      requestId,
    };
  }
  const direct = nonEmptyString(body.video_url);
  if (direct && /^https?:\/\//i.test(direct)) {
    return { status: "succeeded", videoUrl: direct, requiresSourceAuth: false, ...(meta ? { meta } : {}), requestId };
  }
  throw new GatewayError("invalid_response", "视频任务已完成但缺少可用下载地址", null, requestId);
}

function parsePollResponse(body: unknown, requestId: string | null, apiKey: string, helpers: VideoProtocolHelpers): VideoPollResult {
  if (!isRecord(body)) throw new GatewayError("invalid_response", "网关轮询响应不是有效对象", null, requestId);
  const rawStatus = nonEmptyString(body.status) ?? nonEmptyString(body.task_status);
  if (!rawStatus) throw new GatewayError("invalid_response", "网关轮询响应缺少任务状态", null, requestId);
  // 网关在尚未取到可识别上游状态时返回 status: "unknown"，属于非终态，继续轮询。
  if (rawStatus.toLowerCase() === "unknown") return { status: "running", requestId };
  const mapped = helpers.mapStatus(rawStatus);
  if (!mapped) throw new GatewayError("invalid_response", `无法识别的视频任务状态：${helpers.redactSecret(rawStatus, apiKey)}`, null, requestId);
  if (mapped === "pending" || mapped === "running") return { status: mapped, requestId };
  if (mapped === "succeeded") return parseSucceeded(body, requestId, apiKey, helpers);
  return { status: mapped, reason: parseFailureReason(body, apiKey, helpers), requestId };
}

export const happywanProtocol: VideoGatewayProtocol = {
  buildCreateRequest,
  parseCreateResponse,
  buildPollRequest,
  parsePollResponse,
  buildCancelRequest: () => null,
};
