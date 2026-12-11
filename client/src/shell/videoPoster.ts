// 桌面 WebView2 / 浏览器零依赖视频首帧封面提取（#284 / ADR 0030）：
// 复用 kacha://（http://kacha.localhost/）Range 资源服务，通过离屏原生 <video> + <canvas> 截取首帧 JPEG，
// 绝不引入 ffmpeg；finally 中清空 src 并 load() 释放 Windows 文件句柄。
import type { VideoPosterExtraction, VideoPosterExtractor } from "../core/videoPoster";
import { servedFileUrl } from "./desktopStores";
import { canvasOf, encodeCanvas } from "./imageCodec";

const POSTER_TIMEOUT_MS = 10_000;
const POSTER_JPEG_QUALITY = 0.85;

function createOffscreenVideo(): HTMLVideoElement {
  const video = document.createElement("video");
  video.muted = true;
  video.playsInline = true;
  video.preload = "auto";
  video.crossOrigin = "anonymous";
  return video;
}

function waitForFirstFrame(video: HTMLVideoElement, signal: AbortSignal | undefined, timeoutMs: number): Promise<void> {
  if (signal?.aborted) return Promise.reject(new Error("已取消封面提取"));
  return new Promise((resolve, reject) => {
    const settle = (err?: Error) => {
      clearTimeout(timer);
      video.removeEventListener("loadeddata", onLoaded);
      video.removeEventListener("error", onError);
      signal?.removeEventListener("abort", onAbort);
      if (err) reject(err);
      else resolve();
    };
    const onLoaded = () => settle();
    const onError = () => settle(new Error(video.error?.message || "视频解码失败"));
    const onAbort = () => settle(new Error("已取消封面提取"));
    const timer = setTimeout(() => settle(new Error("视频首帧加载超时")), timeoutMs);
    video.addEventListener("loadeddata", onLoaded, { once: true });
    video.addEventListener("error", onError, { once: true });
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function releaseVideo(video: HTMLVideoElement): void {
  try {
    video.pause();
    video.removeAttribute("src");
    video.load();
  } catch {
    // 释放阶段忽略清理错误。
  }
}

function normalizeDuration(raw: number): number | null {
  return Number.isFinite(raw) && raw > 0 ? Math.round(raw * 100) / 100 : null;
}

function validFrameSize(width: number, height: number): boolean {
  return Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0;
}

async function captureFrame(video: HTMLVideoElement): Promise<VideoPosterExtraction> {
  const width = video.videoWidth;
  const height = video.videoHeight;
  const durationSec = normalizeDuration(video.duration);
  if (!validFrameSize(width, height)) {
    return { posterBytes: null, durationSec, resolution: null, reason: "视频帧尺寸无效" };
  }
  const { canvas, ctx } = canvasOf(width, height);
  ctx.drawImage(video, 0, 0, width, height);
  const posterBytes = await encodeCanvas(canvas, "jpeg", POSTER_JPEG_QUALITY);
  return { posterBytes, durationSec, resolution: `${width}x${height}` };
}

async function extractFromVideo(
  userRoot: string,
  absPath: string,
  signal: AbortSignal | undefined,
  timeoutMs: number,
): Promise<VideoPosterExtraction> {
  const video = createOffscreenVideo();
  try {
    const ready = waitForFirstFrame(video, signal, timeoutMs);
    video.src = servedFileUrl(userRoot, absPath);
    video.load();
    await ready;
    return await captureFrame(video);
  } catch (e) {
    return { posterBytes: null, reason: e instanceof Error ? e.message : String(e) };
  } finally {
    releaseVideo(video);
  }
}

/** 创建基于当前数据根的零依赖视频首帧提取器（WebView2 / 浏览器原生 <video> + <canvas>）。 */
export function createDesktopVideoPosterExtractor(userRoot: string, timeoutMs = POSTER_TIMEOUT_MS): VideoPosterExtractor {
  return async ({ absPath, signal }): Promise<VideoPosterExtraction> => {
    if (typeof document === "undefined") {
      return { posterBytes: null, reason: "当前运行环境不支持 DOM 视频解码" };
    }
    return extractFromVideo(userRoot, absPath, signal, timeoutMs);
  };
}
