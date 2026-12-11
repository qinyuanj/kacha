// 受控测试用视频能力表夹具：仅用于单测，严禁写入内置上架清单 capabilities.builtin.json。
import { BUILTIN_TABLE, mergeOverride, parseCapabilityTable, type CapabilityTable } from "../capabilities";

export const TEST_VIDEO_MODEL_ID = "happywan-video-2.6-test";
export const TEST_VIDEO_ECONOMY_ID = "happywan-video-2.6-fast-test";
export const TEST_VIDEO_REQUEST_SHAPE = "test_video_async";

/** 符合 #281 契约的受控视频模型能力条目（覆盖表 JSON 形态）。 */
export function makeTestVideoModelRaw(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  const baseVideo = {
    workflows: ["text_to_video", "keyframe", "multi_reference"],
    resolutions: ["480P", "720P", "1080P"],
    default_resolution: "720P",
    ratios: ["16:9", "9:16", "1:1", "4:3", "3:4"],
    supports_auto_ratio: true,
    default_ratio: "auto",
    fallback_ratio: "16:9",
    duration: { min: 2, max: 45, supports_auto: true, default: 5, presets: [5, 10, 15] },
    audio: { supported: "supported", default: true },
    watermark_fixed: false,
    max_references: 4,
    input_image_rule: {
      formats: ["png", "jpeg", "webp"],
      max_bytes: 10 * 1024 * 1024,
      min_total_pixels: null,
      max_total_pixels: null,
      min_short_edge: 240,
      min_aspect_ratio: 0.4,
      max_aspect_ratio: 2.5,
    },
    supports_negative_prompt: "supported",
    supports_remote_cancel: "supported",
  };
  const { video: videoOverrides, ...rest } = overrides;
  return {
    model_id: TEST_VIDEO_MODEL_ID,
    display_name: "HappyWan Video（测试）",
    tier: "flagship",
    media_type: "video",
    help_url: "https://example.invalid/happywan",
    request_shape: TEST_VIDEO_REQUEST_SHAPE,
    fixed_params: { watermark: false },
    video: { ...baseVideo, ...(typeof videoOverrides === "object" && videoOverrides !== null ? videoOverrides : {}) },
    ...rest,
  };
}

export function makeTestVideoOverrideJson(models: Record<string, unknown>[] = [makeTestVideoModelRaw()]): string {
  return JSON.stringify({ format_version: 1, models });
}

export function tableWithTestVideoModels(extraModels: Record<string, unknown>[] = []): CapabilityTable {
  const raw = {
    format_version: 1,
    models: [
      makeTestVideoModelRaw(),
      makeTestVideoModelRaw({
        model_id: TEST_VIDEO_ECONOMY_ID,
        display_name: "HappyWan Fast（测试）",
        tier: "economy",
      }),
      ...extraModels,
    ],
  };
  const parsed = parseCapabilityTable(raw);
  if (!parsed.ok) throw new Error(`测试视频能力表构造失败：${parsed.errors.join("；")}`);
  return mergeOverride(BUILTIN_TABLE, parsed.table);
}
