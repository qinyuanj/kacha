// 视频首帧封面提取编排与优雅降级（#284 / ADR 0030）：
// 调用壳层注入的零依赖截帧回调（原生 <video> + <canvas>），将有效 JPEG 原子写入任务目录 poster.jpg；
// 截帧失败或写盘失败时绝不阻断任务成功，降级为 has_poster: false 并返回告警说明供诊断日志记录。
import { errorText } from "./errors";
import { joinPath } from "./paths";
import { sniffImage, type TaskFs } from "./taskDir";

/** 任务目录内首帧封面文件名。 */
export const VIDEO_POSTER_FILE = "poster.jpg";

/** 壳层零依赖首帧提取回调的返回结果。 */
export interface VideoPosterExtraction {
  posterBytes: Uint8Array | null;
  /** 从视频容器读出的实际时长（秒）；读不出时为 null / undefined。 */
  durationSec?: number | null;
  /** 从视频帧读出的实际分辨率（如 "1280x720"）；读不出时为 null / undefined。 */
  resolution?: string | null;
  /** 未能产出封面时的脱敏原因说明（仅诊断日志用）。 */
  reason?: string;
}

/** 可注入的视频首帧提取器（由壳层提供原生 <video> + <canvas> 实现，测试可替换）。 */
export type VideoPosterExtractor = (args: {
  absPath: string;
  relPath: string;
  signal?: AbortSignal;
}) => Promise<VideoPosterExtraction>;

/** 封面提取与落盘的汇总结果。 */
export interface VideoPosterOutcome {
  /** 相对数据根的封面路径（<relDir>/poster.jpg）；降级时省略。 */
  posterRelPath?: string;
  hasPoster: boolean;
  durationSec: number | null;
  resolution: string | null;
  /** 降级告警文案（用于记录日志）；成功时省略。 */
  warning?: string;
}

function validDuration(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;
}

function validResolution(value: string | null | undefined): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function degraded(warning: string, durationSec: number | null = null, resolution: string | null = null): VideoPosterOutcome {
  return { hasPoster: false, durationSec, resolution, warning };
}

/** 提取视频首帧并原子保存为任务目录内 poster.jpg；任何失败均优雅降级，不抛错。 */
export async function extractAndSaveVideoPoster(
  deps: Pick<TaskFs, "writeNewFile"> & { extractVideoPoster?: VideoPosterExtractor },
  args: { userRoot: string; relDir: string; videoAbsPath: string; videoRelPath: string; signal?: AbortSignal },
): Promise<VideoPosterOutcome> {
  if (!deps.extractVideoPoster) return degraded("当前环境未提供视频封面提取器");
  let extracted: VideoPosterExtraction;
  try {
    extracted = await deps.extractVideoPoster({ absPath: args.videoAbsPath, relPath: args.videoRelPath, signal: args.signal });
  } catch (e) {
    return degraded(`视频首帧提取失败：${errorText(e)}`);
  }
  const durationSec = validDuration(extracted.durationSec);
  const resolution = validResolution(extracted.resolution);
  const bytes = extracted.posterBytes;
  if (!bytes || bytes.length === 0) {
    return degraded(extracted.reason || "视频首帧提取未产出图片", durationSec, resolution);
  }
  if (sniffImage(bytes)?.ext !== "jpg") {
    return degraded("视频封面不是有效的 JPEG 图片", durationSec, resolution);
  }
  const posterAbsPath = joinPath(args.userRoot, ...args.relDir.split("/"), VIDEO_POSTER_FILE);
  try {
    await deps.writeNewFile(posterAbsPath, bytes);
  } catch (e) {
    return degraded(`保存视频封面失败：${errorText(e)}`, durationSec, resolution);
  }
  return { posterRelPath: `${args.relDir}/${VIDEO_POSTER_FILE}`, hasPoster: true, durationSec, resolution };
}
