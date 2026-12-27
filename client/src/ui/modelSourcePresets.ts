import { normalizeSourceBaseUrl, type ModelSource, type ModelSourceProtocol } from "../core/modelSources";

/** 静态本地来源元数据：只用于预填草稿，不联网、不写设置、不携带密钥。 */
export interface SourcePreset {
  id: string;
  name: string;
  prefix: string;
  baseUrl: string;
  protocol: ModelSourceProtocol;
  description: string;
  keywords: readonly string[];
}

export const SOURCE_PRESETS: readonly SourcePreset[] = Object.freeze([
  Object.freeze({
    id: "openai", name: "OpenAI 官方", prefix: "openai", baseUrl: "https://api.openai.com/v1", protocol: "openai-standard",
    description: "官方 API，只使用已接入的 OpenAI 官方图片协议族。",
    keywords: Object.freeze(["openai", "官方", "gpt image", "图片", "standard"]),
  }),
  Object.freeze({
    id: "openai-compatible", name: "OpenAI 兼容", prefix: "custom", baseUrl: "https://api.openai.com/v1", protocol: "openai-compatible",
    description: "通用兼容模板：端点可改成任意中转、自建或局域网兼容服务。",
    keywords: Object.freeze(["openai", "兼容", "通用", "中转", "自建", "relay", "compatible"]),
  }),
]);

/** 中英文名称、说明、前缀、地址与关键词均可搜索；空搜索返回完整目录。 */
export function filterSourcePresets(query: string): readonly SourcePreset[] {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean);
  if (tokens.length === 0) return SOURCE_PRESETS;
  return SOURCE_PRESETS.filter((preset) => {
    const haystack = [preset.name, preset.prefix, preset.baseUrl, preset.protocol, preset.description, ...preset.keywords].join(" ").toLowerCase();
    return tokens.every((token) => haystack.includes(token));
  });
}

/** 同前缀或同地址且同协议族即视为已有来源；停用来源仍占位，不能重复添加。 */
export function sourcePresetAdded(preset: SourcePreset, sources: readonly ModelSource[]): boolean {
  const base = normalizeSourceBaseUrl(preset.baseUrl);
  return sources.some((source) => source.prefix.toLowerCase() === preset.prefix.toLowerCase()
    || (normalizeSourceBaseUrl(source.base_url) === base && source.protocol === preset.protocol));
}
