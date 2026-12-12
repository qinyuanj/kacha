// 视频任务参数的安全默认值、归一化、无图自动宽高比解析、校验与白话摘要。
// 供 edit / taskView / submission / sendSummary / VideoParamsFields 共用。
import type { TaskNode, VideoDuration, VideoInputMode, VideoParams } from "./board";
import { isSupported, isVideoModel, type ModelCapability, type VideoCapability } from "./capabilities";

/** 视频输入模式列表（顺序与界面分段控件一致）。 */
export const VIDEO_INPUT_MODES: readonly VideoInputMode[] = ["keyframe", "multi_reference"];

/** 视频输入模式的中文展示名。 */
export function videoModeLabel(mode: VideoInputMode): string {
  return mode === "keyframe" ? "首尾帧" : "多参考";
}

/** 推导视频任务节点当前的有效输入模式；非视频模型为 null。 */
export function videoModeOf(task: TaskNode, model: ModelCapability | undefined): VideoInputMode | null {
  if (!isVideoModel(model)) return null;
  return task.video?.mode ?? defaultVideoMode(model.video);
}

/** 模型默认的视频输入模式：声明了关键帧则取 keyframe，否则取 multi_reference。 */
export function defaultVideoMode(video: VideoCapability): VideoInputMode {
  return video.workflows.includes("keyframe") ? "keyframe" : "multi_reference";
}

/** 切换到视频模型时应用的安全默认参数（如 720P、5 秒、自动宽高比、原生音频开启）。 */
export function defaultVideoParams(video: VideoCapability): VideoParams {
  return {
    mode: defaultVideoMode(video),
    resolution: video.default_resolution,
    aspect_ratio: video.default_ratio,
    duration: video.duration.default,
    audio: isSupported(video.audio.supported) ? video.audio.default : false,
  };
}

function validVideoRatio(video: VideoCapability, ratio: string): boolean {
  return ratio === "auto" ? video.supports_auto_ratio : video.ratios.includes(ratio);
}

function validVideoDuration(video: VideoCapability, duration: VideoDuration): boolean {
  if (duration === "auto") return video.duration.supports_auto;
  return Number.isInteger(duration) && duration >= video.duration.min && duration <= video.duration.max;
}

function modeSupported(video: VideoCapability, mode: VideoInputMode): boolean {
  return video.workflows.includes(mode);
}

/** 在视频模型间切换时，保留兼容的参数值，将不支持或越界的项回落到目标模型安全默认值。 */
export function normalizeVideoParams(video: VideoCapability, current?: VideoParams): VideoParams {
  const fallback = defaultVideoParams(video);
  if (!current) return fallback;
  return {
    ...current,
    mode: modeSupported(video, current.mode) ? current.mode : fallback.mode,
    resolution: video.resolutions.includes(current.resolution as VideoCapability["resolutions"][number])
      ? current.resolution
      : fallback.resolution,
    aspect_ratio: validVideoRatio(video, current.aspect_ratio) ? current.aspect_ratio : fallback.aspect_ratio,
    duration: validVideoDuration(video, current.duration) ? current.duration : fallback.duration,
    audio: isSupported(video.audio.supported) ? current.audio : false,
  };
}

/** 解析视频宽高比：aspect_ratio === "auto" 且无输入图时回落 fallback_ratio（如 16:9）。 */
export function resolvedVideoAspectRatio(video: VideoCapability, params: VideoParams, hasInputImages: boolean): string {
  if (params.aspect_ratio !== "auto") return params.aspect_ratio;
  return hasInputImages ? "auto" : video.fallback_ratio;
}

/** 视频模型固定水印参数（安全默认固定关闭）。 */
export function videoWatermarkFixed(video: VideoCapability): boolean {
  return video.watermark_fixed;
}

/** 校验视频任务参数是否在能力表允许范围内。 */
export function videoParamIssues(video: VideoCapability, params: VideoParams | undefined): string[] {
  if (!params) return ["缺少视频生成参数"];
  const issues: string[] = [];
  if (!video.resolutions.includes(params.resolution as VideoCapability["resolutions"][number])) {
    issues.push(`分辨率档 ${params.resolution} 不在模型支持范围内`);
  }
  if (!validVideoRatio(video, params.aspect_ratio)) {
    issues.push(`宽高比 ${params.aspect_ratio} 不在模型支持范围内`);
  }
  if (!validVideoDuration(video, params.duration)) {
    const label = params.duration === "auto" ? "自动" : `${params.duration} 秒`;
    issues.push(`视频时长 ${label} 超出模型范围 ${video.duration.min}–${video.duration.max} 秒`);
  }
  if (params.audio && !isSupported(video.audio.supported)) {
    issues.push("模型不支持原生音频");
  }
  return issues;
}

/** 视频时长在界面与摘要中的简短文本。 */
export function videoDurationLabel(duration: VideoDuration): string {
  return duration === "auto" ? "自动时长" : `${duration}s`;
}

/** 视频任务节点的白话参数摘要：分辨率档 · 宽高比 · 时长 · 音频 · 无水印。 */
export function videoParamsSummary(video: VideoCapability, params: VideoParams, hasInputImages: boolean): string {
  const ratio = resolvedVideoAspectRatio(video, params, hasInputImages);
  const ratioText = ratio === "auto" ? "自动宽高比" : ratio;
  const parts = [params.resolution, ratioText, videoDurationLabel(params.duration)];
  if (isSupported(video.audio.supported)) parts.push(params.audio ? "原生音频" : "静音");
  if (!videoWatermarkFixed(video)) parts.push("无水印");
  return parts.join(" · ");
}
