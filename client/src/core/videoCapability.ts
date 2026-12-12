// 视频模型能力声明与 schema 校验：供 capabilities.ts 复用，保持每项校验短小清晰。
import type { InputImageRule, ModelCapability, TriState, WorkflowCapability } from "./capabilities";

export type MediaType = "image" | "video";
export const MEDIA_TYPE_LABELS: Record<MediaType, string> = { image: "图片", video: "视频" };

export type VideoWorkflow = "text_to_video" | "keyframe" | "multi_reference";
export type VideoResolution = "480P" | "720P" | "1080P" | "2K" | "4K";

interface VideoDurationRule {
  min: number;
  max: number;
  supports_auto: boolean;
  default: number | "auto";
  presets: number[];
}

interface VideoAudioRule {
  supported: TriState;
  default: boolean;
}

export interface VideoCapability {
  workflows: VideoWorkflow[];
  resolutions: VideoResolution[];
  default_resolution: VideoResolution;
  ratios: string[];
  supports_auto_ratio: boolean;
  default_ratio: string;
  fallback_ratio: string;
  duration: VideoDurationRule;
  audio: VideoAudioRule;
  watermark_fixed: boolean;
  max_references: number;
  input_image_rule?: InputImageRule | null;
  supports_negative_prompt: TriState;
  supports_remote_cancel: TriState;
}

const VIDEO_WORKFLOW_SET = new Set<string>(["text_to_video", "keyframe", "multi_reference"]);
export const VIDEO_RESOLUTION_SET = new Set<string>(["480P", "720P", "1080P", "2K", "4K"]);
const RATIO_RE = /^([1-9]\d*):([1-9]\d*)$/;

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const isPosInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 1;
const isNonNegInt = (v: unknown): v is number => Number.isInteger(v) && (v as number) >= 0;

function checkUniqueList(value: unknown, valid: (item: string) => boolean, path: string, label: string, errors: string[]): string[] {
  if (!Array.isArray(value) || value.length === 0) {
    errors.push(`${path} 必须是非空数组`);
    return [];
  }
  const seen = new Set<string>();
  const validItems: string[] = [];
  for (const item of value) {
    if (typeof item !== "string" || !valid(item)) errors.push(`${path} 包含无效${label}：${String(item)}`);
    else if (seen.has(item)) errors.push(`${path} 包含重复${label}：${item}`);
    else {
      seen.add(item);
      validItems.push(item);
    }
  }
  return validItems;
}

function checkVideoWorkflows(video: Record<string, unknown>, path: string, errors: string[]): void {
  const wfs = checkUniqueList(video.workflows, (w) => VIDEO_WORKFLOW_SET.has(w), `${path}.workflows`, "视频工作流", errors);
  if (!isNonNegInt(video.max_references)) {
    errors.push(`${path}.max_references 必须是非负整数`);
    return;
  }
  const needsRef = wfs.includes("keyframe") || wfs.includes("multi_reference");
  if (needsRef && video.max_references < 1) errors.push(`${path}.max_references 在声明关键帧或多参考工作流时必须 ≥ 1`);
}

function checkVideoResolutions(video: Record<string, unknown>, path: string, errors: string[]): void {
  const list = checkUniqueList(video.resolutions, (r) => VIDEO_RESOLUTION_SET.has(r), `${path}.resolutions`, "分辨率档", errors);
  if (typeof video.default_resolution !== "string" || !list.includes(video.default_resolution)) {
    errors.push(`${path}.default_resolution 必须是 resolutions 中的一项`);
  }
}

function checkVideoRatios(video: Record<string, unknown>, path: string, errors: string[]): void {
  const ratios = checkUniqueList(video.ratios, (r) => RATIO_RE.test(r), `${path}.ratios`, "宽高比", errors);
  if (typeof video.supports_auto_ratio !== "boolean") errors.push(`${path}.supports_auto_ratio 必须是布尔值`);
  const allowAuto = video.supports_auto_ratio === true;
  const validDefault =
    typeof video.default_ratio === "string" &&
    (ratios.includes(video.default_ratio) || (video.default_ratio === "auto" && allowAuto));
  if (!validDefault) errors.push(`${path}.default_ratio 必须是 ratios 中的一项或在支持自动时为 auto`);
  if (typeof video.fallback_ratio !== "string" || !ratios.includes(video.fallback_ratio)) {
    errors.push(`${path}.fallback_ratio 必须是 ratios 中的一项`);
  }
}

function checkDurationDefault(d: Record<string, unknown>, min: number, max: number, path: string, errors: string[]): void {
  if (d.default === "auto") {
    if (d.supports_auto !== true) errors.push(`${path}.default 为 auto 时 supports_auto 必须为 true`);
    return;
  }
  if (!isPosInt(d.default) || d.default < min || d.default > max) {
    errors.push(`${path}.default 必须是 ${min}–${max} 间的整数或 auto`);
  }
}

function checkDurationPresets(presets: unknown, min: number, max: number, path: string, errors: string[]): void {
  if (!Array.isArray(presets)) return void errors.push(`${path}.presets 必须是整数数组`);
  for (const p of presets) {
    if (!isPosInt(p) || p < min || p > max) errors.push(`${path}.presets 项 ${String(p)} 超出 ${min}–${max}`);
  }
}

function checkVideoDuration(raw: unknown, path: string, errors: string[]): void {
  if (!isObj(raw)) return void errors.push(`${path} 必须是对象`);
  if (!isPosInt(raw.min)) errors.push(`${path}.min 必须是正整数`);
  if (!isPosInt(raw.max)) errors.push(`${path}.max 必须是正整数`);
  if (typeof raw.supports_auto !== "boolean") errors.push(`${path}.supports_auto 必须是布尔值`);
  if (!isPosInt(raw.min) || !isPosInt(raw.max)) return;
  if (raw.min > raw.max) return void errors.push(`${path}.min 不能大于 max`);
  checkDurationDefault(raw, raw.min, raw.max, path, errors);
  checkDurationPresets(raw.presets, raw.min, raw.max, path, errors);
}

export interface VideoCheckDeps {
  checkTri: (value: unknown, path: string, errors: string[]) => void;
  checkInputImageRule: (value: unknown, path: string, errors: string[]) => void;
}

export function checkVideoCapability(raw: unknown, path: string, errors: string[], deps: VideoCheckDeps): void {
  if (!isObj(raw)) return void errors.push(`${path} 必须是对象`);
  checkVideoWorkflows(raw, path, errors);
  checkVideoResolutions(raw, path, errors);
  checkVideoRatios(raw, path, errors);
  checkVideoDuration(raw.duration, `${path}.duration`, errors);
  if (!isObj(raw.audio)) errors.push(`${path}.audio 必须是对象`);
  else {
    deps.checkTri(raw.audio.supported, `${path}.audio.supported`, errors);
    if (typeof raw.audio.default !== "boolean") errors.push(`${path}.audio.default 必须是布尔值`);
  }
  if (typeof raw.watermark_fixed !== "boolean") errors.push(`${path}.watermark_fixed 必须是布尔值`);
  if (raw.input_image_rule != null) deps.checkInputImageRule(raw.input_image_rule, `${path}.input_image_rule`, errors);
  deps.checkTri(raw.supports_negative_prompt, `${path}.supports_negative_prompt`, errors);
  deps.checkTri(raw.supports_remote_cancel, `${path}.supports_remote_cancel`, errors);
}

const EMPTY_INPUT_RULE: InputImageRule = {
  formats: [],
  max_bytes: null,
  min_total_pixels: null,
  max_total_pixels: null,
  min_short_edge: null,
  min_aspect_ratio: null,
  max_aspect_ratio: null,
};

const EMPTY_IMAGE_WORKFLOW: WorkflowCapability = {
  supports_negative_prompt: "unsupported",
  min_references: 0,
  max_references: 0,
  size_rule: { tiers: {}, custom: null },
  layer_decomposition: "unsupported",
};

/** 补齐视频条目省略的图片专属占位字段，使既有模型读取结构安全。 */
export function normalizeVideoModel(raw: Record<string, unknown>): ModelCapability {
  const video = raw.video as VideoCapability;
  return {
    ...(raw as unknown as ModelCapability),
    media_type: "video",
    input_image_rule: (raw.input_image_rule as InputImageRule | undefined) ?? video.input_image_rule ?? EMPTY_INPUT_RULE,
    reference_phrasing: (raw.reference_phrasing as ModelCapability["reference_phrasing"] | undefined) ?? { en_verified: "unsupported" },
    region_hint: (raw.region_hint as ModelCapability["region_hint"] | undefined) ?? {
      highlight_overlay: "unsupported",
      marked_image: "unsupported",
      bbox_tag: "unsupported",
    },
    region_hint_phrasing: (raw.region_hint_phrasing as ModelCapability["region_hint_phrasing"] | undefined) ?? {},
    native_mask: (raw.native_mask as TriState | undefined) ?? "unsupported",
    transparent_background: (raw.transparent_background as TriState | undefined) ?? "unsupported",
    workflows: (raw.workflows as ModelCapability["workflows"] | undefined) ?? {
      text_to_image: EMPTY_IMAGE_WORKFLOW,
      image_edit: EMPTY_IMAGE_WORKFLOW,
    },
  };
}

/** 视频模型说明浮层列出的「待测」能力。 */
export function untestedVideoCapabilities(video: VideoCapability): string[] {
  const out: string[] = [];
  if (video.audio.supported === "untested") out.push("原生音频");
  if (video.supports_negative_prompt === "untested") out.push("负向提示词");
  if (video.supports_remote_cancel === "untested") out.push("远端取消");
  return out;
}
