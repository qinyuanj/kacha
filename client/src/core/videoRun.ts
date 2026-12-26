// 异步视频任务执行链路（#284 / ADR 0030）：
// 检查或创建远端任务 → 原子写入 remote.json → 受控时钟轮询（429/瞬时抖动退避重试）→ 流式直写 result.mp4 → 零依赖首帧封面提取。
// 不直接调用 setTimeout / Date.now；所有 I/O 与时钟均经 RunDeps 注入。
import type { VideoParams, VideoResultMeta } from "./board";
import { isSupported, type ModelCapability, type VideoCapability, type VideoResolution } from "./capabilities";
import { CancelledError, errorText } from "./errors";
import { GatewayError, type GatewayConfig, type GatewayErrorCategory } from "./gateway";
import type { RunResult } from "./layout";
import { joinPath } from "./paths";
import { readRemoteTask, remoteSourcePrefix, writeRemoteTask, type RemoteTaskRecord } from "./remoteTask";
import type { DownloadToFileRequest, RunDeps, WrittenJob } from "./run";
import type { SizeSpec } from "./size";
import { LocalError } from "./taskDir";
import { defaultVideoParams, resolvedVideoAspectRatio, videoWatermarkFixed } from "./video";
import {
  cancelVideoTask,
  createVideoTask,
  pollVideoTask,
  type VideoGenerationInput,
  type VideoPollResult,
  type VideoReferenceImage,
  type VideoTaskMeta,
} from "./videoGateway";
import { extractAndSaveVideoPoster, type VideoPosterOutcome } from "./videoPoster";
import { normalizeSourceBaseUrl, sourcePrefixOf } from "./modelSources";

/** 任务目录内视频成片文件名。 */
export const VIDEO_RESULT_FILE = "result.mp4";

/** 异步视频轮询策略：均使用注入时钟（now / schedule），测试可覆写短间隔。 */
export interface VideoPollPolicy {
  initialIntervalMs: number;
  maxIntervalMs: number;
  transientBackoffMs: readonly number[];
  maxWaitMs: number;
}

export const DEFAULT_VIDEO_POLL_POLICY: VideoPollPolicy = {
  initialIntervalMs: 3_000,
  maxIntervalMs: 10_000,
  transientBackoffMs: [5_000, 15_000, 30_000],
  maxWaitMs: 30 * 60_000,
};

/** 异步视频执行过程回调（供运行器记录 remoteTask、诊断日志与供 #285 续查扩展）。 */
export interface VideoExecutionCallbacks {
  /** 已有远端任务记录（例如 #285 跨会话续查）；传入时跳过 POST 创建直接进入轮询。 */
  existingRemote?: RemoteTaskRecord;
  /** 取得并落盘（或读回复用）remote.json 后立即回调。 */
  onRemoteTask?: (remote: RemoteTaskRecord) => void;
  /** 判断当前中止是否来自用户主动点击取消（而非关闭画板 detach），用于创建在途取消竞态补发远端取消。 */
  isUserCancelled?: () => boolean;
  /** 轮询返回 pending / running 时回调。 */
  onPollStatus?: (poll: Extract<VideoPollResult, { status: "pending" | "running" }>) => void;
  /** 轮询阶段遇 429 或瞬时抖动按退避重试时回调。 */
  onPollRetry?: (info: { attempt: number; waitMs: number; error: GatewayError }) => void;
  /** 封面提取或落盘失败优雅降级时回调（供日志记录）。 */
  onPosterWarning?: (warning: string) => void;
  /** 视频成片流式下载结束（日志用）；取消不回调。 */
  onDownload?: (result: { ok: true; images: number } | { ok: false; error: unknown }) => void;
}

const RESOLUTION_SHORT_EDGE: Record<VideoResolution, number> = {
  "480P": 480,
  "720P": 720,
  "1080P": 1080,
  "2K": 1440,
  "4K": 2160,
};

const HTTP_DOWNLOAD_CATEGORY: Record<number, GatewayErrorCategory> = {
  401: "auth",
  403: "auth",
  429: "rate_limited",
};

const DOWNLOAD_KIND_CATEGORY: Record<string, GatewayErrorCategory> = {
  timeout: "network",
  network: "network",
  redirect: "network",
  tooLarge: "invalid_response",
  invalid: "invalid_response",
  credentialLeak: "invalid_response",
  sourceChanged: "config",
};

/** 按视频分辨率档与目标宽高比推导名义像素与 size_spec，供 task.json 与结果节点比例计算使用。 */
export function videoNominalSize(video: VideoCapability, params: VideoParams, hasInputs: boolean): { size: { width: number; height: number }; sizeSpec: SizeSpec } {
  const effectiveRatio = resolvedVideoAspectRatio(video, params, hasInputs);
  const ratioForCalc = effectiveRatio === "auto" ? video.fallback_ratio : effectiveRatio;
  const [rw, rh] = ratioForCalc.split(":").map(Number);
  const shortEdge = RESOLUTION_SHORT_EDGE[params.resolution.toUpperCase() as VideoResolution] ?? 720;
  const valid = rw > 0 && rh > 0;
  const width = valid ? (rw >= rh ? Math.round((shortEdge * rw) / rh) : shortEdge) : Math.round((shortEdge * 16) / 9);
  const height = valid ? (rw >= rh ? shortEdge : Math.round((shortEdge * rh) / rw)) : shortEdge;
  return {
    size: { width, height },
    sizeSpec: { tier: params.resolution, ratio: effectiveRatio, width: null, height: null },
  };
}

function resolvePollPolicy(override?: Partial<VideoPollPolicy>): VideoPollPolicy {
  return {
    initialIntervalMs: override?.initialIntervalMs ?? DEFAULT_VIDEO_POLL_POLICY.initialIntervalMs,
    maxIntervalMs: override?.maxIntervalMs ?? DEFAULT_VIDEO_POLL_POLICY.maxIntervalMs,
    transientBackoffMs: override?.transientBackoffMs ?? DEFAULT_VIDEO_POLL_POLICY.transientBackoffMs,
    maxWaitMs: override?.maxWaitMs ?? DEFAULT_VIDEO_POLL_POLICY.maxWaitMs,
  };
}

/** 受控定时等待：仅依赖注入的 schedule，signal 中止时立刻清除定时器并抛 CancelledError。 */
function sleepWithSignal(schedule: RunDeps["schedule"], ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.reject(new CancelledError());
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      cancel();
      reject(new CancelledError());
    };
    const cancel = schedule(ms, () => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function isTransientPollError(error: unknown): error is GatewayError {
  return error instanceof GatewayError && (error.category === "rate_limited" || error.category === "network" || error.category === "server");
}

function mapHttpDownloadError(status: number, msg: string): GatewayError {
  const category = HTTP_DOWNLOAD_CATEGORY[status] ?? (status >= 500 ? "server" : "rejected");
  return new GatewayError(category, msg, status);
}

function extractDownloadErrorFields(error: unknown): { kind: string; code: string; status: number | null; msg: string } {
  const e = error as { kind?: unknown; code?: unknown; status?: unknown; message?: unknown };
  const kind = typeof e?.kind === "string" ? e.kind : "";
  const code = typeof e?.code === "string" ? e.code : "";
  const status = typeof e?.status === "number" && e.status > 0 ? e.status : null;
  const msg = typeof e?.message === "string" && e.message.trim() ? e.message.trim() : errorText(error);
  return { kind, code, status, msg };
}

function mapDownloadError(error: unknown, signal?: AbortSignal): Error {
  if (signal?.aborted || error instanceof CancelledError) return new CancelledError();
  if (error instanceof GatewayError || error instanceof LocalError) return error;
  const { kind, code, status, msg } = extractDownloadErrorFields(error);
  if (kind === "cancelled") return new CancelledError();
  const kindCategory = DOWNLOAD_KIND_CATEGORY[kind] ?? DOWNLOAD_KIND_CATEGORY[code];
  if (kindCategory) return new GatewayError(kindCategory, msg, status);
  if (status !== null && status >= 400) return mapHttpDownloadError(status, msg);
  return new LocalError(`保存视频成片失败：${msg}`);
}

function videoReferencesOf(job: WrittenJob): VideoReferenceImage[] {
  return job.input.references.map((ref, i) => ({
    role: job.referencePorts?.[i] ?? "reference_image",
    mediaType: ref.mediaType,
    bytes: ref.bytes,
  }));
}

function fireLateRemoteCancel(
  deps: RunDeps,
  config: GatewayConfig,
  model: ModelCapability & { video: VideoCapability },
  remote: RemoteTaskRecord,
  callbacks: VideoExecutionCallbacks,
): void {
  if (!callbacks.isUserCancelled?.() || !isSupported(model.video.supports_remote_cancel)) return;
  void cancelVideoTask(config, remote, model, deps.videoProtocol).catch(() => undefined);
}

/**
 * 只有契约记载的内置团队网关 90% 保护码才表示未转发；BYOK 或通用 503 可能已在上游建单，付费 POST 一律不重放。
 * 必须同时核对实际请求地址是内置团队网关：lzxsvn 来源地址可由 owner 修改，不能只凭前缀信任第三方响应。
 */
function isConfirmedTeamOverload(config: GatewayConfig, error: unknown): boolean {
  const trustedTeam = normalizeSourceBaseUrl(config.baseUrl) === "http://lzxsvn:3001";
  return trustedTeam
    && error instanceof GatewayError
    && error.status === 503
    && /^HTTP 503：system_cpu_overloaded(?:：|$)/.test(error.message);
}

async function createWithOverloadBackoff(
  deps: RunDeps,
  config: GatewayConfig,
  input: VideoGenerationInput,
  policy: VideoPollPolicy,
  signal?: AbortSignal,
) {
  let retries = 0;
  while (true) {
    if (signal?.aborted) throw new CancelledError();
    try {
      return await createVideoTask(config, input, deps.videoProtocol);
    } catch (e) {
      // 仅重试团队网关已证实未转发的过载错误；其它 5xx 与 BYOK 的 503 直接失败，防重复扣费。
      if (!isConfirmedTeamOverload(config, e) || retries >= policy.transientBackoffMs.length) throw e;
      const waitMs = policy.transientBackoffMs[retries++];
      await sleepWithSignal(deps.schedule, waitMs, signal);
    }
  }
}

async function ensureRemoteTask(
  deps: RunDeps,
  config: GatewayConfig,
  model: ModelCapability & { video: VideoCapability },
  job: WrittenJob,
  userRoot: string,
  policy: VideoPollPolicy,
  callbacks: VideoExecutionCallbacks,
  signal?: AbortSignal,
): Promise<RemoteTaskRecord> {
  const existing = callbacks.existingRemote ?? (await readRemoteTask(deps, userRoot, job.taskId));
  if (existing) {
    const expectedPrefix = remoteSourcePrefix(existing);
    const configuredPrefix = config.sourcePrefix ?? "lzxsvn";
    if (expectedPrefix !== configuredPrefix) {
      throw new GatewayError("config", `续查任务来源 ${expectedPrefix} 与当前路由 ${configuredPrefix} 不一致，不能换源续查`);
    }
    if (existing.base_url && normalizeSourceBaseUrl(existing.base_url) !== normalizeSourceBaseUrl(config.baseUrl)) {
      throw new GatewayError("config", `模型来源 ${expectedPrefix} 的地址已变更，不再匹配原任务固化的来源地址`);
    }
    callbacks.onRemoteTask?.(existing);
    return existing;
  }
  const video = job.plan.video ?? defaultVideoParams(model.video);
  const references = videoReferencesOf(job);
  const input: VideoGenerationInput = {
    model,
    text: job.input.text,
    nativeNegativePrompt: job.input.nativeNegativePrompt,
    video,
    aspectRatio: resolvedVideoAspectRatio(model.video, video, references.length > 0),
    watermark: videoWatermarkFixed(model.video),
    references,
  };
  const created = await createWithOverloadBackoff(deps, config, input, policy, signal);
  const remote: RemoteTaskRecord = {
    remote_task_id: created.remoteTaskId,
    submitted_at: deps.now().toISOString(),
    request_shape: model.request_shape,
    model: model.model_id,
    source_prefix: config.sourcePrefix ?? sourcePrefixOf(job.plan.model),
    base_url: normalizeSourceBaseUrl(config.baseUrl),
    ...(created.pollPath ? { poll_path: created.pollPath } : {}),
    ...(created.requestId !== null ? { request_id: created.requestId } : {}),
  };
  try {
    // 远端任务一经创建立即原子落盘 remote.json，即便此时刚好取消也留下追溯记录。
    await writeRemoteTask(deps, userRoot, job.relDir, remote);
  } catch (e) {
    throw new LocalError(`写远端任务记录失败：${errorText(e)}`);
  }
  callbacks.onRemoteTask?.(remote);
  if (signal?.aborted) {
    // 创建在途期间用户主动点击取消：落盘 remote.json 后立即尽力补发一次远端取消。
    fireLateRemoteCancel(deps, config, model, remote, callbacks);
    throw new CancelledError();
  }
  return remote;
}

type SucceededPoll = Extract<VideoPollResult, { status: "succeeded" }>;

function terminalFailureError(poll: Extract<VideoPollResult, { status: "failed" | "expired" }>): GatewayError {
  return new GatewayError("rejected", poll.reason, poll.status === "expired" ? 410 : null, poll.requestId);
}

async function pollStep(
  deps: RunDeps,
  config: GatewayConfig,
  remote: RemoteTaskRecord,
  policy: VideoPollPolicy,
  callbacks: VideoExecutionCallbacks,
  retries: number,
  signal?: AbortSignal,
): Promise<{ poll: VideoPollResult; retries: number } | { retryWaitMs: number; retries: number }> {
  try {
    const poll = await pollVideoTask(config, remote, deps.videoProtocol);
    return { poll, retries: 0 };
  } catch (e) {
    if (signal?.aborted || e instanceof CancelledError) throw new CancelledError();
    if (!isTransientPollError(e) || retries >= policy.transientBackoffMs.length) throw e;
    const waitMs = policy.transientBackoffMs[retries];
    const nextRetries = retries + 1;
    callbacks.onPollRetry?.({ attempt: nextRetries, waitMs, error: e });
    return { retryWaitMs: waitMs, retries: nextRetries };
  }
}

async function pollUntilDone(
  deps: RunDeps,
  config: GatewayConfig,
  remote: RemoteTaskRecord,
  policy: VideoPollPolicy,
  callbacks: VideoExecutionCallbacks,
  signal?: AbortSignal,
): Promise<SucceededPoll> {
  const startedAt = deps.now().getTime();
  let intervalMs = policy.initialIntervalMs;
  let retries = 0;

  while (true) {
    if (signal?.aborted) throw new CancelledError();
    const step = await pollStep(deps, config, remote, policy, callbacks, retries, signal);
    retries = step.retries;
    if ("retryWaitMs" in step) {
      await sleepWithSignal(deps.schedule, step.retryWaitMs, signal);
      continue;
    }
    const { poll } = step;
    if (poll.status === "succeeded") return poll;
    if ("reason" in poll) throw terminalFailureError(poll);
    callbacks.onPollStatus?.(poll);
    if (deps.now().getTime() - startedAt >= policy.maxWaitMs) {
      throw new GatewayError("network", "视频生成轮询超时", null, poll.requestId);
    }
    await sleepWithSignal(deps.schedule, intervalMs, signal);
    intervalMs = Math.min(policy.maxIntervalMs, Math.round(intervalMs * 1.5));
  }
}

function isSameSourceVideoUrl(videoUrl: string, baseUrl: string): boolean {
  if (!/^https?:\/\//i.test(videoUrl)) return true;
  try {
    const target = new URL(videoUrl);
    const base = new URL(baseUrl);
    if (target.origin !== base.origin) return false;
    const basePath = base.pathname.replace(/\/+$/, "");
    if (!basePath) return true;
    return target.pathname === basePath || target.pathname.startsWith(`${basePath}/`);
  } catch {
    return false;
  }
}

function videoDownloadRequest(done: SucceededPoll, targetPath: string, signal: AbortSignal | undefined, config: GatewayConfig): DownloadToFileRequest {
  // 优先遵守协议适配器声明：requiresSourceAuth === false 的签名直链即使同域也保持匿名，不触发来源前缀鉴权。
  const needsSourceAuth = done.requiresSourceAuth !== undefined
    ? done.requiresSourceAuth
    : isSameSourceVideoUrl(done.videoUrl, config.baseUrl);
  return {
    url: done.videoUrl,
    targetPath,
    ...(done.downloadHeaders ? { headers: done.downloadHeaders } : {}),
    ...(needsSourceAuth && config.sourcePrefix
      ? {
          sourcePrefix: config.sourcePrefix,
          ...(config.expectedBaseUrl ? { expectedBaseUrl: config.expectedBaseUrl } : {}),
          ...(config.expectedCredentialRevision ? { expectedCredentialRevision: config.expectedCredentialRevision } : {}),
        }
      : {}),
    signal,
  };
}

async function downloadVideoResult(
  deps: RunDeps,
  userRoot: string,
  relDir: string,
  done: SucceededPoll,
  signal: AbortSignal | undefined,
  onDownload: VideoExecutionCallbacks["onDownload"],
  config: GatewayConfig,
): Promise<{ absPath: string; relPath: string; file: string }> {
  if (!deps.downloadToFile) {
    const err = new LocalError("当前环境不支持视频流式下载");
    onDownload?.({ ok: false, error: err });
    throw err;
  }
  const absPath = joinPath(userRoot, ...relDir.split("/"), VIDEO_RESULT_FILE);
  try {
    // 同源成片（相对地址或与来源同 origin）由壳层带着该来源的托管凭据下载；外链 CDN 不附加来源。
    await deps.downloadToFile(videoDownloadRequest(done, absPath, signal, config));
    if (signal?.aborted) throw new CancelledError();
  } catch (e) {
    const mapped = mapDownloadError(e, signal);
    if (!(mapped instanceof CancelledError)) onDownload?.({ ok: false, error: mapped });
    throw mapped;
  }
  onDownload?.({ ok: true, images: 1 });
  return { absPath, relPath: `${relDir}/${VIDEO_RESULT_FILE}`, file: VIDEO_RESULT_FILE };
}

function buildVideoResultMeta(planVideo: VideoParams, pollMeta: VideoTaskMeta | undefined, poster: VideoPosterOutcome): VideoResultMeta {
  const planDuration = typeof planVideo.duration === "number" ? planVideo.duration : null;
  return {
    duration_sec: poster.durationSec ?? pollMeta?.durationSec ?? planDuration,
    resolution: poster.resolution ?? pollMeta?.resolution ?? planVideo.resolution,
    has_poster: poster.hasPoster,
  };
}

/**
 * 执行一个异步视频任务（写完任务目录之后）：
 * 若本地已落盘 result.mp4（崩溃恢复场景），跳过轮询与下载直接补截封面并产出结果；
 * 否则复用或创建远端任务 → 写 remote.json → 受控轮询 → 流式下载 result.mp4 → 零依赖提取 poster.jpg。
 */
export async function executeVideoJob(
  deps: RunDeps,
  args: {
    job: WrittenJob;
    model: ModelCapability & { video: VideoCapability };
    userRoot: string;
    baseUrl: string;
    apiKey: string;
    sourcePrefix?: string;
    managedCredential?: boolean;
    expectedBaseUrl?: string;
    expectedCredentialRevision?: string;
    signal?: AbortSignal;
    callbacks?: VideoExecutionCallbacks;
  },
): Promise<RunResult> {
  const { job, model, userRoot, signal } = args;
  const callbacks = args.callbacks ?? {};
  const config: GatewayConfig = {
    baseUrl: args.baseUrl,
    apiKey: args.apiKey,
    fetch: deps.fetch,
    sourcePrefix: args.sourcePrefix,
    managedCredential: args.managedCredential,
    ...(args.expectedBaseUrl ? { expectedBaseUrl: args.expectedBaseUrl } : {}),
    ...(args.expectedCredentialRevision ? { expectedCredentialRevision: args.expectedCredentialRevision } : {}),
  };
  const policy = resolvePollPolicy(deps.videoPollPolicy);

  const absPath = joinPath(userRoot, ...job.relDir.split("/"), VIDEO_RESULT_FILE);
  const relPath = `${job.relDir}/${VIDEO_RESULT_FILE}`;
  const hasLocalVideo = deps.isFile ? await deps.isFile(absPath).catch(() => false) : false;

  let pollMeta: VideoTaskMeta | undefined;
  if (!hasLocalVideo) {
    const remote = await ensureRemoteTask(deps, config, model, job, userRoot, policy, callbacks, signal);
    const done = await pollUntilDone(deps, config, remote, policy, callbacks, signal);
    await downloadVideoResult(deps, userRoot, job.relDir, done, signal, callbacks.onDownload, config);
    pollMeta = done.meta;
  }
  const poster = await extractAndSaveVideoPoster(deps, {
    userRoot,
    relDir: job.relDir,
    videoAbsPath: absPath,
    videoRelPath: relPath,
    signal,
  });
  if (signal?.aborted) throw new CancelledError();
  if (poster.warning) callbacks.onPosterWarning?.(poster.warning);

  const planVideo = job.plan.video ?? defaultVideoParams(model.video);
  return {
    taskId: job.taskNodeId,
    submittedTaskId: job.taskId,
    file: VIDEO_RESULT_FILE,
    path: relPath,
    record: job.record,
    mediaType: "video",
    ...(poster.posterRelPath ? { poster: poster.posterRelPath } : {}),
    video: buildVideoResultMeta(planVideo, pollMeta, poster),
  };
}
