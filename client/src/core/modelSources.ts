// 来源模型标识：节点、任务记录与路由使用 <source>/<upstream>；能力表与上游请求只用裸上游 ID。
export const DEFAULT_SOURCE_PREFIX = "lzxsvn";

export type ModelSourceProtocol = "openai-compatible" | "openai-standard";

const OPENAI_STANDARD_REQUEST_SHAPES: ReadonlySet<string> = new Set(["gpt_image_2_6"]);
const OPENAI_COMPATIBLE_REQUEST_SHAPES: ReadonlySet<string> = new Set([
  "seedream_flash_images_generations",
  "qwen_images_edits",
  "qwen_image_35_generations",
  "seedream_images_generations",
  "moss_images_generations",
  "happywan_openai_video",
  "gpt_image_2_6",
]);
const registeredCompatibleRequestShapes = new Set<string>();

/** 供测试用动态视频协议登记临时兼容形态；返回清理函数，避免在生产白名单硬编码测试形态。 */
export function registerCompatibleRequestShape(requestShape: string): () => void {
  registeredCompatibleRequestShapes.add(requestShape);
  return () => {
    registeredCompatibleRequestShapes.delete(requestShape);
  };
}

export function isModelSourceProtocol(value: unknown): value is ModelSourceProtocol {
  return value === "openai-compatible" || value === "openai-standard";
}

export interface ModelSource {
  prefix: string;
  base_url: string;
  protocol: ModelSourceProtocol;
  /** 是否参与自动选模、刷新与新的付费提交；旧接口省略时按启用读取。 */
  enabled?: boolean;
}

/** 缺失启停字段的旧来源按启用处理；只有显式 false 才停用。 */
export function isSourceEnabled(source: Pick<ModelSource, "enabled">): boolean {
  return source.enabled !== false;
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

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function redactSourceAddress(text: string, baseUrl: string): string {
  const marker = "[来源地址已脱敏]";
  const withoutUrls = text.replace(/https?:\/\/[^\s"'<>，。；）)]+/gi, marker);
  const source = URL.parse(baseUrl);
  if (!source?.hostname) return baseUrl ? withoutUrls.replaceAll(baseUrl, marker) : withoutUrls;
  const host = escapeRegExp(source.hostname.replace(/^\[|\]$/g, ""));
  const address = new RegExp("(?<![a-z0-9-])\\[?" + host + "\\]?(?![a-z0-9-])(?::\\d+)?", "gi");
  return withoutUrls.replace(address, marker);
}

function ipv4Parts(host: string): number[] | null {
  const parts = host.split(".");
  if (parts.length !== 4) return null;
  const nums = parts.map(Number);
  return nums.every((n, i) => /^\d{1,3}$/.test(parts[i]) && n >= 0 && n <= 255) ? nums : null;
}

const PRIVATE_IPV4_SECOND_OCTETS: Readonly<Record<number, readonly [number, number]>> = {
  192: [168, 168],
  169: [254, 254],
  172: [16, 31],
  100: [64, 127],
};

/** RFC1918 / 回环 / 链路本地 / 运营商级 NAT 的可信 IPv4 段；明确排除 0.0.0.0 等未指定地址。 */
function isPrivateIpv4([a, b]: number[]): boolean {
  if (a === 127 || a === 10) return true;
  const range = PRIVATE_IPV4_SECOND_OCTETS[a];
  if (!range) return false;
  return b >= range[0] && b <= range[1];
}

function parseIpv6SegmentList(part: string): number[] | null {
  if (!part) return [];
  const raw = part.split(":");
  const groups: number[] = [];
  for (let i = 0; i < raw.length; i++) {
    const token = raw[i];
    if (token.includes(".")) {
      if (i !== raw.length - 1) return null;
      const v4 = ipv4Parts(token);
      if (!v4) return null;
      groups.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      continue;
    }
    if (!/^[0-9a-f]{1,4}$/.test(token)) return null;
    groups.push(Number.parseInt(token, 16));
  }
  return groups;
}

/** 解析 IPv6 字面量（含 :: 压缩与尾部 IPv4-mapped）为 8 个 16-bit 组。 */
function parseIpv6Groups(host: string): number[] | null {
  const halves = host.split("::");
  if (halves.length > 2) return null;
  if (halves.length === 1) {
    const groups = parseIpv6SegmentList(halves[0]);
    return groups && groups.length === 8 ? groups : null;
  }
  const left = parseIpv6SegmentList(halves[0]);
  const right = parseIpv6SegmentList(halves[1]);
  if (!left || !right) return null;
  const fill = 8 - left.length - right.length;
  if (fill < 1) return null;
  return [...left, ...new Array<number>(fill).fill(0), ...right];
}

function isIpv4Mapped(groups: readonly number[]): boolean {
  return groups[0] === 0 && groups[1] === 0 && groups[2] === 0 && groups[3] === 0 && groups[4] === 0 && groups[5] === 0xffff;
}

function isPrivateIpv6(host: string): boolean {
  const groups = parseIpv6Groups(host);
  if (!groups) return false;
  if (isIpv4Mapped(groups)) {
    return isPrivateIpv4([groups[6] >> 8, groups[6] & 0xff, groups[7] >> 8, groups[7] & 0xff]);
  }
  const isLoopback = groups.slice(0, 7).every((g) => g === 0) && groups[7] === 1;
  if (isLoopback) return true;
  if ((groups[0] & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  return (groups[0] & 0xffc0) === 0xfe80; // Link-local unicast fe80::/10
}

function isTrustedLanHostname(host: string): boolean {
  const name = host.endsWith(".") ? host.slice(0, -1) : host;
  if (!name || name.startsWith(".") || name.endsWith(".") || name.includes("..")) return false;
  if (name === "localhost" || name.endsWith(".localhost") || name.endsWith(".local")) return true;
  // 单标签主机只可能是内网名字；含点且不是私网 IP 的公网名字一律要求 HTTPS。
  return !name.includes(".");
}

/** 与 Go httpclient.IsLANHost 同源的可信 HTTP 主机判定（见 contracts/source-http-hosts.json）。 */
export function isTrustedHttpHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return false;
  const v4 = ipv4Parts(host);
  if (v4) return isPrivateIpv4(v4);
  if (host.includes(":")) return isPrivateIpv6(host);
  return isTrustedLanHostname(host);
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
  return url.protocol === "http:" && !isTrustedHttpHost(url.hostname);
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

/** 根据已知官方端点识别建议协议族；未知地址默认 openai-compatible。 */
export function inferSourceProtocol(baseUrl: string): ModelSourceProtocol {
  const url = parseSourceUrl(baseUrl.trim());
  if (!url || url.protocol !== "https:") return "openai-compatible";
  const host = url.hostname.toLowerCase().replace(/\.$/, "");
  return host === "api.openai.com" ? "openai-standard" : "openai-compatible";
}

/** 来源协议族能否承载该请求形态；两类协议族均使用显式白名单，不盲放行未知形态。 */
export function supportsRequestShape(source: Pick<ModelSource, "protocol">, requestShape: string): boolean {
  if (source.protocol === "openai-standard") return OPENAI_STANDARD_REQUEST_SHAPES.has(requestShape);
  if (source.protocol === "openai-compatible") {
    return OPENAI_COMPATIBLE_REQUEST_SHAPES.has(requestShape) || registeredCompatibleRequestShapes.has(requestShape);
  }
  return false;
}

/** 提交时冻结的来源目标（运行器 RunTarget 的结构子集）。 */
export interface SourceRouteTarget {
  baseUrl: string;
  apiKey: string;
  sources?: readonly ModelSource[];
  sourceKeys?: Readonly<Record<string, boolean>>;
  /** 提交时冻结的各来源不透明凭据修订标识；Go 在派发/下载时据此拒绝同址换钥后的旧任务。 */
  sourceCredentials?: Readonly<Record<string, string>>;
  /** 提交时冻结的各来源状态（含同址发现/缓存、密钥布尔值与协议）；未经发现或缓存命中不得提交。 */
  sourceStates?: Readonly<Record<string, { source: ModelSource; keyConfigured: boolean; credentialRevision?: string; discovery: { source: "live" | "cached" | "none"; ids?: readonly string[]; failed?: boolean } }>>;
}

export interface SourceRoute {
  prefix: string;
  baseUrl: string;
  apiKey: string;
  managedCredential: boolean;
  /** 托管来源冻结的凭据修订；旧测试/旧接口无此字段时省略。 */
  credentialRevision?: string;
}

export type SourceRouteErrorCode = "redacted_base_url" | "invalid_model" | "source_missing" | "source_disabled" | "source_key_missing" | "address_changed" | "legacy_source_missing" | "protocol_incompatible";

export type SourceRouteResult = { ok: true; route: SourceRoute } | { ok: false; reason: string; code?: SourceRouteErrorCode };

/** 停用来源的唯一用户可见原因；路由阻断、任务标红与历史模型标签共用。 */
export function sourceDisabledReason(prefix: string): string {
  return `模型来源 ${prefix} 已停用，不可选`;
}

/** 来源索引只读自有键：`constructor` 等合法前缀不能命中原型链。 */
export function ownRecordValue<T>(record: Readonly<Record<string, T>> | undefined, key: string): T | undefined {
  return record !== undefined && Object.prototype.hasOwnProperty.call(record, key) ? record[key] : undefined;
}

function configuredSourceBlocker(
  source: ModelSource,
  prefix: string,
  expectedBase: string | null,
  sourceKeys: Readonly<Record<string, boolean>> | undefined,
  requestShape: string | undefined,
  continuingRemote: boolean,
): Extract<SourceRouteResult, { ok: false }> | null {
  if (!isSourceEnabled(source) && !continuingRemote) {
    return { ok: false, reason: sourceDisabledReason(prefix), code: "source_disabled" };
  }
  if (expectedBase !== null && expectedBase !== normalizeSourceBaseUrl(source.base_url)) {
    return { ok: false, reason: `模型来源 ${prefix} 的地址已变更，不再匹配原任务固化的来源地址`, code: "address_changed" };
  }
  if (sourceKeys && ownRecordValue(sourceKeys, prefix) !== true) {
    return { ok: false, reason: `模型来源 ${prefix} 未配置 API 密钥`, code: "source_key_missing" };
  }
  if (requestShape !== undefined && !supportsRequestShape(source, requestShape)) {
    return { ok: false, reason: `来源 ${prefix} 的协议不支持该模型请求形态`, code: "protocol_incompatible" };
  }
  return null;
}

function resolveConfiguredSourceRoute(
  prefix: string,
  expectedBase: string | null,
  sources: readonly ModelSource[],
  sourceKeys?: Readonly<Record<string, boolean>>,
  requestShape?: string,
  sourceCredentials?: Readonly<Record<string, string>>,
  sourceStates?: SourceRouteTarget["sourceStates"],
  continuingRemote = false,
): SourceRouteResult {
  const source = sources.find((item) => item.prefix === prefix);
  if (!source) return { ok: false, reason: `模型来源 ${prefix} 已不存在`, code: "source_missing" };
  const blocked = configuredSourceBlocker(source, prefix, expectedBase, sourceKeys, requestShape, continuingRemote);
  if (blocked) return blocked;
  const credentialRevision = ownRecordValue(sourceCredentials, prefix) ?? ownRecordValue(sourceStates, prefix)?.credentialRevision ?? "";
  return { ok: true, route: { prefix, baseUrl: source.base_url, apiKey: "", managedCredential: true, ...(credentialRevision ? { credentialRevision } : {}) } };
}

function resolveLegacySourceRoute(target: SourceRouteTarget, prefix: string, expectedBase: string | null): SourceRouteResult {
  if (prefix !== DEFAULT_SOURCE_PREFIX) return { ok: false, reason: `模型来源 ${prefix} 未配置`, code: "legacy_source_missing" };
  const legacyBase = normalizeSourceBaseUrl(target.baseUrl);
  if (expectedBase !== null && expectedBase !== legacyBase) {
    return { ok: false, reason: `模型来源 ${prefix} 的地址已变更，不再匹配原任务固化的来源地址`, code: "address_changed" };
  }
  return { ok: true, route: { prefix, baseUrl: target.baseUrl, apiKey: target.apiKey, managedCredential: false } };
}

export interface SourceRouteRemote {
  source_prefix?: string;
  base_url?: string;
  base_url_redacted?: boolean;
}

/**
 * 按任务模型（续查时按 remote.json 固化的来源）解析唯一路由。
 * 来源缺失、未配密钥或地址已变更都返回失败原因，调用方必须明确失败，绝不自动换源。
 */
export function resolveSourceRoute(
  target: SourceRouteTarget,
  modelId: string,
  remote?: SourceRouteRemote,
  options: { requireKey?: boolean; requestShape?: string } = {},
): SourceRouteResult {
  // 导出画板包移除了原地址；即使本机存在同名来源（或已无任何密钥），也不能猜回原地址或落到内置网关。
  if (remote?.base_url_redacted === true) {
    return { ok: false, reason: "该异步任务来自导出的画板包，原来源地址已脱敏，无法跨机续查", code: "redacted_base_url" };
  }
  let modelPrefix: string;
  try {
    modelPrefix = sourcePrefixOf(modelId);
  } catch {
    return { ok: false, reason: `模型 ${modelId} 缺少有效来源`, code: "invalid_model" };
  }
  const prefix = remote?.source_prefix ?? modelPrefix;
  const expectedBase = remote?.base_url ? normalizeSourceBaseUrl(remote.base_url) : null;
  return target.sources
    ? resolveConfiguredSourceRoute(prefix, expectedBase, target.sources, options.requireKey === false ? undefined : target.sourceKeys, options.requestShape, target.sourceCredentials, target.sourceStates, remote !== undefined)
    : resolveLegacySourceRoute(target, prefix, expectedBase);
}

/**
 * 续查是否应等待配置密钥（仅同址现存来源缺该来源密钥；旧单来源看全局密钥）。
 * 来源已删除、地址变更或导出脱敏不算等待：必须交给运行器明确失败并写结局。
 */
export function resumeNeedsSourceKey(target: SourceRouteTarget, modelId: string, remote: SourceRouteRemote, hasGlobalApiKey: boolean): boolean {
  const resolved = resolveSourceRoute(target, modelId, remote, { requireKey: false });
  if (!resolved.ok) return false;
  if (target.sources) return target.sourceKeys !== undefined && ownRecordValue(target.sourceKeys, resolved.route.prefix) !== true;
  return !hasGlobalApiKey;
}

/**
 * 同址已配置来源的续查是否仍在等待凭据修订：托管凭据的冻结请求必须携带非空修订才能联网，
 * 修订尚未取得时暂缓入队，待修订可用后重新扫描；来源缺失、地址变更或脱敏记录仍交运行器明确失败。
 */
export function resumeNeedsCredentialRevision(target: SourceRouteTarget, modelId: string, remote: SourceRouteRemote): boolean {
  if (!target.sources) return false;
  const resolved = resolveSourceRoute(target, modelId, remote, { requireKey: false });
  if (!resolved.ok) return false;
  return resolved.route.managedCredential && !resolved.route.credentialRevision;
}
