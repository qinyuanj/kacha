import { DEFAULT_SOURCE_PREFIX, normalizeSourceBaseUrl, type ModelSource, type ModelSourceProtocol } from "../../core/modelSources";

/** BYOK 预设与占位提示共用的默认地址，避免同一地址在界面模块重复定义。 */
export const OPENAI_OFFICIAL_BASE_URL = "https://api.openai.com/v1";
export const TEAM_SOURCE_DISPLAY_NAME = "团队网关（内置）";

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
    id: "openai", name: "OpenAI 官方", prefix: "openai", baseUrl: OPENAI_OFFICIAL_BASE_URL, protocol: "openai-standard",
    description: "官方 API，只使用已接入的 OpenAI 官方图片协议族。",
    keywords: Object.freeze(["openai", "官方", "gpt image", "图片", "standard"]),
  }),
  Object.freeze({
    id: "openai-compatible", name: "OpenAI 兼容", prefix: "custom", baseUrl: OPENAI_OFFICIAL_BASE_URL, protocol: "openai-compatible",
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

/** 只有在来源前缀、同址与协议族都匹配预设时才视为已添加；停用来源仍占位，仅前缀相同不算。 */
export function sourcePresetAdded(preset: SourcePreset, sources: readonly ModelSource[]): boolean {
  const base = normalizeSourceBaseUrl(preset.baseUrl);
  return sources.some((source) => source.prefix.toLowerCase() === preset.prefix.toLowerCase()
    && normalizeSourceBaseUrl(source.base_url) === base && source.protocol === preset.protocol);
}

/** 来源显示名：内置网关、匹配到的静态预设名，或带具体前缀的自带来源兜底名称。 */
export function sourceDisplayName(source: Pick<ModelSource, "prefix" | "base_url" | "protocol">): string {
  if (source.prefix === DEFAULT_SOURCE_PREFIX) return TEAM_SOURCE_DISPLAY_NAME;
  const base = normalizeSourceBaseUrl(source.base_url);
  const preset = SOURCE_PRESETS.find((item) => item.prefix === source.prefix
    && normalizeSourceBaseUrl(item.baseUrl) === base && item.protocol === source.protocol);
  return preset?.name ?? `自带来源 · ${source.prefix}`;
}
