// 异步视频任务执行链路（#284 / ADR 0030）：
// 检查或创建远端任务 → 原子写入 remote.json → 受控时钟轮询（429/瞬时抖动退避重试）→ 流式直写 result.mp4 → 零依赖首帧封面提取。
// 不直接调用 setTimeout / Date.now；所有 I/O 与时钟均经 RunDeps 注入。
import type { VideoParams, VideoResultMeta } from "./board";
import type { ModelCapability, VideoCapability } from "./capabilities";
import { CancelledError, errorText } from "./errors";
import { GatewayError, type GatewayConfig } from "./gateway";
import type { RunResult } from "./layout";
import { joinPath } from "./paths";
import { readRemoteTask, writeRemoteTask, type RemoteTaskRecord } from "./remoteTask";
import type { RunDeps, WrittenJob } from "./run";
import type { SizeSpec } from "./size";
import { LocalError } from "./taskDir";
import { defaultVideoParams, resolvedVideoAspectRatio, videoWatermarkFixed } from "./video";
import { createVideoTask, pollVideoTask, type VideoGenerationInput, type VideoPollResult, type VideoReferenceImage, type VideoTaskMeta } from "./videoGateway";
import { extractAndSaveVideoPoster, type VideoPosterOutcome } from "./videoPoster";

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
  /** 轮询返回 pending / running 时回调。 */
  onPollStatus?: (poll: Extract<VideoPollResult, { status: "pending" | "running" }>) => void;
  /** 轮询阶段遇 429 或瞬时抖动按退避重试时回调。 */
  onPollRetry?: (info: { attempt: number; waitMs: number; error: GatewayError }) => void;
  /** 封面提取或落盘失败优雅降级时回调（供日志记录）。 */
  onPosterWarning?: (warning: string) => void;
  /** 视频成片流式下载结束（日志用）；取消不回调。 */
  onDownload?: (result: { ok: true; images: number } | { ok: false; error: unknown }) => void;
}

const RESOLUTION_SHORT_EDGE: Record<string, number> = {
  "480P": 480,
  "720P": 720,
  "1080P": 1080,
};

/** 按视频分辨率档与目标宽高比推导名义像素与 size_spec，供 task.json 与结果节点比例计算使用。 */
export function videoNominalSize(video: VideoCapability, params: VideoParams, hasInputs: boolean): { size: { width: number; height: number }; sizeSpec: SizeSpec } {
  const effectiveRatio = resolvedVideoAspectRatio(video, params, hasInputs);
  const ratioForCalc = effectiveRatio === "auto" ? video.fallback_ratio : effectiveRatio;
  const [rw, rh] = ratioForCalc.split(":").map(Number);
  const shortEdge = RESOLUTION_SHORT_EDGE[params.resolution.toUpperCase()] ?? 720;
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
  if (status === 401 || status === 403) return new GatewayError("auth", msg, status);
  if (status === 429) return new GatewayError("rate_limited", msg, status);
  if (status >= 500) return new GatewayError("server", msg, status);
  return new GatewayError("rejected", msg, status);
}

function mapDownloadError(error: unknown, signal?: AbortSignal): Error {
  if (signal?.aborted || error instanceof CancelledError) return new CancelledError();
  if (error instanceof GatewayError || error instanceof LocalError) return error;
  const e = error as { kind?: unknown; status?: unknown; message?: unknown };
  const msg = typeof e?.message === "string" && e.message.trim() ? e.message.trim() : errorText(error);
  const status = typeof e?.status === "number" && e.status > 0 ? e.status : null;
  if (e?.kind === "cancelled") return new CancelledError();
  if (e?.kind === "timeout" || e?.kind === "network") return new GatewayError("network", msg, status);
  if (e?.kind === "tooLarge" || e?.kind === "invalid") return new GatewayError("invalid_response", msg, status);
  if (status !== null && status >= 400) return mapHttpDownloadError(status, msg);
  return new LocalError(`保存视频成片失败：${msg}`);
}

function videoReferencesOf(job: WrittenJob): VideoReferenceImage[] {
  return job.input.references.map((ref) => ({
    role: ref.port ?? "reference_image",
    mediaType: ref.mediaType,
    bytes: ref.bytes,
  }));
}

async function ensureRemoteTask(
  deps: RunDeps,
  config: GatewayConfig,
  model: ModelCapability & { video: VideoCapability },
  job: WrittenJob,
  userRoot: string,
  callbacks: VideoExecutionCallbacks,
  signal?: AbortSignal,
): Promise<RemoteTaskRecord> {
  const existing = callbacks.existingRemote ?? (await readRemoteTask(deps, userRoot, job.taskId));
  if (existing) {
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
  const created = await createVideoTask(config, input);
  const remote: RemoteTaskRecord = {
    remote_task_id: created.remoteTaskId,
    submitted_at: deps.now().toISOString(),
    request_shape: model.request_shape,
    model: model.model_id,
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
  if (signal?.aborted) throw new CancelledError();
  return remote;
}

type SucceededPoll = Extract<VideoPollResult, { status: "succeeded" }>;

async function pollOnce(config: GatewayConfig, remote: RemoteTaskRecord): Promise<VideoPollResult> {
  return pollVideoTask(config, remote);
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
  let transientRetries = 0;

  while (true) {
    if (signal?.aborted) throw new CancelledError();
    let poll: VideoPollResult;
    try {
      poll = await pollOnce(config, remote);
    } catch (e) {
      if (signal?.aborted || e instanceof CancelledError) throw new CancelledError();
      if (!isTransientPollError(e) || transientRetries >= policy.transientBackoffMs.length) throw e;
      const waitMs = policy.transientBackoffMs[transientRetries++];
      callbacks.onPollRetry?.({ attempt: transientRetries, waitMs, error: e });
      await sleepWithSignal(deps.schedule, waitMs, signal);
      continue;
    }
    transientRetries = 0;
    if (poll.status === "succeeded") return poll;
    if (poll.status === "failed") throw new GatewayError("rejected", poll.reason, null, poll.requestId);
    if (poll.status === "expired") throw new GatewayError("rejected", poll.reason, 410, poll.requestId);
    callbacks.onPollStatus?.(poll);
    if (deps.now().getTime() - startedAt >= policy.maxWaitMs) {
      throw new GatewayError("network", "视频生成轮询超时", null, poll.requestId);
    }
    await sleepWithSignal(deps.schedule, intervalMs, signal);
    intervalMs = Math.min(policy.maxIntervalMs, Math.round(intervalMs * 1.5));
  }
}

async function downloadVideoResult(
  deps: RunDeps,
  userRoot: string,
  relDir: string,
  done: SucceededPoll,
  signal: AbortSignal | undefined,
  onDownload: VideoExecutionCallbacks["onDownload"],
): Promise<{ absPath: string; relPath: string; file: string }> {
  if (!deps.downloadToFile) {
    const err = new LocalError("当前环境不支持视频流式下载");
    onDownload?.({ ok: false, error: err });
    throw err;
  }
  const absPath = joinPath(userRoot, ...relDir.split("/"), VIDEO_RESULT_FILE);
  try {
    await deps.downloadToFile({
      url: done.videoUrl,
      targetPath: absPath,
      ...(done.downloadHeaders ? { headers: done.downloadHeaders } : {}),
      signal,
    });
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
 * 复用或创建远端任务 → 写 remote.json → 受控轮询 → 流式下载 result.mp4 → 零依赖提取 poster.jpg。
 */
export async function executeVideoJob(
  deps: RunDeps,
  args: {
    job: WrittenJob;
    model: ModelCapability & { video: VideoCapability };
    userRoot: string;
    baseUrl: string;
    apiKey: string;
    signal?: AbortSignal;
    callbacks?: VideoExecutionCallbacks;
  },
): Promise<RunResult> {
  const { job, model, userRoot, signal } = args;
  const callbacks = args.callbacks ?? {};
  const config: GatewayConfig = { baseUrl: args.baseUrl, apiKey: args.apiKey, fetch: deps.fetch };
  const policy = resolvePollPolicy(deps.videoPollPolicy);

  const remote = await ensureRemoteTask(deps, config, model, job, userRoot, callbacks, signal);
  const done = await pollUntilDone(deps, config, remote, policy, callbacks, signal);
  const downloaded = await downloadVideoResult(deps, userRoot, job.relDir, done, signal, callbacks.onDownload);
  const poster = await extractAndSaveVideoPoster(deps, {
    userRoot,
    relDir: job.relDir,
    videoAbsPath: downloaded.absPath,
    videoRelPath: downloaded.relPath,
    signal,
  });
  if (signal?.aborted) throw new CancelledError();
  if (poster.warning) callbacks.onPosterWarning?.(poster.warning);

  const planVideo = job.plan.video ?? defaultVideoParams(model.video);
  return {
    taskId: job.taskNodeId,
    submittedTaskId: job.taskId,
    file: downloaded.file,
    path: downloaded.relPath,
    record: job.record,
    mediaType: "video",
    ...(poster.posterRelPath ? { poster: poster.posterRelPath } : {}),
    video: buildVideoResultMeta(planVideo, done.meta, poster),
  };
}
