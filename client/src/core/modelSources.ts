// 来源模型标识：节点、任务记录与路由使用 <source>/<upstream>；能力表与上游请求只用裸上游 ID。
export const DEFAULT_SOURCE_PREFIX = "lzxsvn";

export type ModelSourceProtocol = "openai-compatible" | "openai-standard";

export interface ModelSource {
  prefix: string;
  base_url: string;
  protocol: ModelSourceProtocol;
}

export interface ParsedSourceModel {
  prefix: string;
  upstreamId: string;
}

const PREFIX_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;

/** 返回错误说明；合法为 null。 */
export function validateSourcePrefix(value: string): string | null {
  if (!value) return "来源前缀不能为空";
  if (!PREFIX_RE.test(value)) return "来源前缀只能由小写字母、数字和中划线组成";
  return null;
}

export function parseSourceModel(modelId: string): ParsedSourceModel {
  if (!modelId) throw new Error("模型 ID 不能为空");
  const slash = modelId.indexOf("/");
  if (slash < 0) return { prefix: DEFAULT_SOURCE_PREFIX, upstreamId: modelId };
  const prefix = modelId.slice(0, slash);
  const upstreamId = modelId.slice(slash + 1);
  const prefixError = validateSourcePrefix(prefix);
  if (prefixError) throw new Error(prefixError);
  if (!upstreamId) throw new Error("模型 ID 缺少上游模型部分");
  return { prefix, upstreamId };
}

export function qualifySourceModel(prefix: string, upstreamId: string): string {
  const error = validateSourcePrefix(prefix);
  if (error) throw new Error(error);
  if (!upstreamId) throw new Error("模型 ID 缺少上游模型部分");
  return `${prefix}/${upstreamId}`;
}

export function canonicalSourceModel(modelId: string): string {
  const parsed = parseSourceModel(modelId);
  return qualifySourceModel(parsed.prefix, parsed.upstreamId);
}

export function sourcePrefixOf(modelId: string): string {
  return parseSourceModel(modelId).prefix;
}

export function upstreamModelId(modelId: string): string {
  return parseSourceModel(modelId).upstreamId;
}

export function normalizeSourceBaseUrl(value: string): string {
  return value.trim().replace(/\/+$/, "");
}

function ipv4Parts(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map(Number);
  return nums.every((n, i) => /^\d{1,3}$/.test(parts[i]) && n >= 0 && n <= 255) ? nums : null;
}

function isLocalHostName(host: string): boolean {
  return host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local");
}

const PRIVATE_IPV4_SECOND_OCTETS: Readonly<Record<number, readonly [number, number]>> = {
  192: [168, 168],
  169: [254, 254],
  172: [16, 31],
  100: [64, 127],
};

/** RFC1918 / 回环 / 链路本地 / 运营商级 NAT 的可信 IPv4 段。 */
function isPrivateIpv4([a, b]: number[]): boolean {
  if (a === 127 || a === 10) return true;
  const range = PRIVATE_IPV4_SECOND_OCTETS[a];
  if (!range) return false;
  return b >= range[0] && b <= range[1];
}

function isPrivateIpv6(host: string): boolean {
  if (host === "::1") return true;
  if (/^f[cd][0-9a-f]{2}:/.test(host)) return true;
  return /^fe[89ab][0-9a-f]:/.test(host);
}

function trustedHttpHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (isLocalHostName(host)) return true;
  const v4 = ipv4Parts(host);
  if (v4) return isPrivateIpv4(v4);
  if (host.includes(":")) return isPrivateIpv6(host);
  // 单标签主机只可能是内网名字；含点且不是私网 IP 的公网名字一律要求 HTTPS。
  return !host.includes(".");
}

function parseSourceUrl(text: string): URL | null {
  try {
    return new URL(text);
  } catch {
    return null;
  }
}

function isHttpProtocol(protocol: string): boolean {
  return protocol === "http:" || protocol === "https:";
}

function hasUrlCredentials(url: URL): boolean {
  return Boolean(url.username || url.password);
}

function hasUrlQueryOrFragment(url: URL): boolean {
  return Boolean(url.search || url.hash);
}

function requiresLanHttpTrust(url: URL): boolean {
  return url.protocol === "http:" && !trustedHttpHost(url.hostname);
}

/** 返回错误说明；合法为 null。公网来源只允许 HTTPS，HTTP 仅限可信 LAN / 回环。 */
export function validateSourceBaseUrl(value: string): string | null {
  const text = value.trim();
  if (!text) return "来源基础地址不能为空";
  const url = parseSourceUrl(text);
  if (!url) return "来源基础地址格式无效";
  if (!isHttpProtocol(url.protocol)) return "来源只支持 HTTP 或 HTTPS 地址";
  if (!url.hostname) return "来源地址缺少主机名";
  if (hasUrlCredentials(url)) return "来源地址不能包含用户名或密码";
  if (hasUrlQueryOrFragment(url)) return "来源基础地址不能包含查询参数或片段";
  if (requiresLanHttpTrust(url)) return "公网来源必须使用 HTTPS；HTTP 仅允许可信内网或回环地址";
  return null;
}

/** 来源协议族能否承载该请求形态；openai-standard 只承载官方 GPT Image 2.6 JSON 形态。 */
export function supportsRequestShape(source: Pick<ModelSource, "protocol">, requestShape: string): boolean {
  if (source.protocol === "openai-standard") return requestShape === "gpt_image_2_6";
  if (source.protocol === "openai-compatible") return true;
  return false;
}

/** 提交时冻结的来源目标（运行器 RunTarget 的结构子集）。 */
export interface SourceRouteTarget {
  baseUrl: string;
  apiKey: string;
  sources?: readonly ModelSource[];
  sourceKeys?: Readonly<Record<string, boolean>>;
}

export interface SourceRoute {
  prefix: string;
  baseUrl: string;
  apiKey: string;
  managedCredential: boolean;
}

export type SourceRouteResult = { ok: true; route: SourceRoute } | { ok: false; reason: string };

function resolveConfiguredSourceRoute(
  prefix: string,
  expectedBase: string | null,
  sources: readonly ModelSource[],
  sourceKeys?: Readonly<Record<string, boolean>>,
): SourceRouteResult {
  const source = sources.find((item) => item.prefix === prefix);
  if (!source) return { ok: false, reason: `模型来源 ${prefix} 已不存在` };
  if (sourceKeys && sourceKeys[prefix] !== true) return { ok: false, reason: `模型来源 ${prefix} 未配置 API 密钥` };
  const currentBase = normalizeSourceBaseUrl(source.base_url);
  if (expectedBase !== null && expectedBase !== currentBase) {
    return { ok: false, reason: `模型来源 ${prefix} 的地址已变更，不再匹配原任务固化的来源地址` };
  }
  return { ok: true, route: { prefix, baseUrl: source.base_url, apiKey: "", managedCredential: true } };
}

function resolveLegacySourceRoute(target: SourceRouteTarget, prefix: string, expectedBase: string | null): SourceRouteResult {
  if (prefix !== DEFAULT_SOURCE_PREFIX) return { ok: false, reason: `模型来源 ${prefix} 未配置` };
  const legacyBase = normalizeSourceBaseUrl(target.baseUrl);
  if (expectedBase !== null && expectedBase !== legacyBase) {
    return { ok: false, reason: `模型来源 ${prefix} 的地址已变更，不再匹配原任务固化的来源地址` };
  }
  return { ok: true, route: { prefix, baseUrl: target.baseUrl, apiKey: target.apiKey, managedCredential: false } };
}

/**
 * 按任务模型（续查时按 remote.json 固化的来源）解析唯一路由。
 * 来源缺失、未配密钥或地址已变更都返回失败原因，调用方必须明确失败，绝不自动换源。
 */
export function resolveSourceRoute(
  target: SourceRouteTarget,
  modelId: string,
  remote?: { source_prefix?: string; base_url?: string },
): SourceRouteResult {
  let modelPrefix: string;
  try {
    modelPrefix = sourcePrefixOf(modelId);
  } catch {
    return { ok: false, reason: `模型 ${modelId} 缺少有效来源` };
  }
  const prefix = remote?.source_prefix ?? modelPrefix;
  const expectedBase = remote?.base_url ? normalizeSourceBaseUrl(remote.base_url) : null;
  return target.sources
    ? resolveConfiguredSourceRoute(prefix, expectedBase, target.sources, target.sourceKeys)
    : resolveLegacySourceRoute(target, prefix, expectedBase);
}
