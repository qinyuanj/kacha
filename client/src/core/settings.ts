// 高级设置、多模型来源与按来源隔离的模型发现。
// settings.json 只保存非敏感配置；API 密钥由桌面 Go 服务按来源保护存储，前端只读取“是否已配置”。
import { findModel, isVideoModel, maxReferencesOf, modelsByTier, protocolShapeOf, type CapabilityTable, type ModelCapability } from "./capabilities";
import { ERROR_CATEGORY_LABELS, GatewayError, isRequestShapeImplemented, listModels, type FetchLike, type GatewayConfig } from "./gateway";
import { errorText } from "./errors";
import {
  DEFAULT_SOURCE_PREFIX,
  canonicalSourceModel,
  isSourceEnabled,
  isModelSourceProtocol,
  normalizeSourceBaseUrl,
  ownRecordValue,
  qualifySourceModel,
  redactSourceAddress,
  sourcePrefixOf,
  supportsRequestShape,
  validateSourceBaseUrl,
  validateSourcePrefix,
  type ModelSource,
} from "./modelSources";
import { DEFAULT_THEME_CHOICE, parseThemeChoice, type ThemeChoice } from "./theme";
import { videoProtocols } from "./videoGateway";

export { inferSourceProtocol, isSourceEnabled, normalizeSourceBaseUrl } from "./modelSources";
export type { ModelSource, ModelSourceProtocol } from "./modelSources";

export const SETTINGS_FORMAT_VERSION = 1;
export const MIN_CONCURRENCY = 1;
export const MAX_CONCURRENCY = 10;

type Json = Record<string, unknown>;

export interface Settings {
  format_version: number;
  /** 兼容旧设置与旧调用方：始终镜像内置 lzxsvn 来源的 base_url。 */
  base_url: string;
  /** 固定包含内置 lzxsvn（第一项），其后为用户 BYOK 来源。 */
  model_sources: ModelSource[];
  concurrency: number;
  theme: ThemeChoice;
  extra: Json;
}

export const DEFAULT_SOURCE_BASE_URL = "http://lzxsvn:3001";

export const DEFAULT_MODEL_SOURCES: readonly ModelSource[] = Object.freeze([
  Object.freeze({ prefix: DEFAULT_SOURCE_PREFIX, base_url: DEFAULT_SOURCE_BASE_URL, protocol: "openai-compatible", enabled: true }),
]);

export const DEFAULT_SETTINGS: Settings = {
  format_version: SETTINGS_FORMAT_VERSION,
  base_url: DEFAULT_SOURCE_BASE_URL,
  model_sources: [{ ...DEFAULT_MODEL_SOURCES[0] }],
  concurrency: 4,
  theme: DEFAULT_THEME_CHOICE,
  extra: {},
};

export type LoadedSettings =
  | { kind: "ok"; settings: Settings }
  | { kind: "newer"; version: number; settings: Settings }
  | { kind: "corrupt"; reason: string; settings: Settings }
  /** 读取本机设置失败（权限、I/O 等）；文件不存在由 loadSettings 合成默认值，不会落到这里。 */
  | { kind: "unreadable"; settings: Settings };

/** 保存时能否写 settings.json：只有成功解析的 ok 文件可覆盖；corrupt / newer / unreadable 原文件必须保留。 */
export function mayOverwriteSettings(kind: LoadedSettings["kind"]): boolean {
  return kind === "ok";
}

// 已知字段不落进 extra；feedback_relay_url 是已移除字段，读取时显式丢弃。
const KNOWN_KEYS = ["format_version", "base_url", "model_sources", "feedback_relay_url", "concurrency", "theme"];
const isObject = (v: unknown): v is Json => typeof v === "object" && v !== null && !Array.isArray(v);

function corrupt(reason: string): LoadedSettings {
  return { kind: "corrupt", reason, settings: DEFAULT_SETTINGS };
}

function validateSourceListHeader(sources: readonly ModelSource[]): string | null {
  if (!Array.isArray(sources) || sources.length === 0) return "模型来源列表不能为空，必须包含内置 lzxsvn";
  if (!isObject(sources[0]) || sources[0].prefix !== DEFAULT_SOURCE_PREFIX) return "内置 lzxsvn 来源必须存在且排在首位，不能删除或改名";
  return null;
}

function isSourceShape(value: unknown): value is ModelSource {
  if (!isObject(value)) return false;
  return typeof value.prefix === "string" && typeof value.base_url === "string";
}

function validateSourceEntry(source: ModelSource, seen: Set<string>): string | null {
  const prefixError = validateSourcePrefix(source.prefix);
  if (prefixError) return `${prefixError}：${source.prefix || "（空）"}`;
  const key = source.prefix.toLowerCase();
  if (seen.has(key)) return `模型来源前缀重复（不区分大小写）：${source.prefix}`;
  seen.add(key);
  if (source.enabled !== undefined && typeof source.enabled !== "boolean") return `来源 ${source.prefix} 的启停状态必须是布尔值`;
  if (!isModelSourceProtocol(source.protocol)) return `来源 ${source.prefix} 的协议族不受支持`;
  const urlError = validateSourceBaseUrlForPrefix(source.prefix, source.base_url);
  if (urlError) return `来源 ${source.prefix}：${urlError}`;
  return null;
}

/** 内置 lzxsvn 兼容历史团队网关的明文 HTTP（含公网主机名）；自带来源仍要求公网 HTTPS。 */
const UNTRUSTED_HTTP_REASON = "公网来源必须使用 HTTPS；HTTP 仅允许可信内网或回环地址";
export function validateSourceBaseUrlForPrefix(prefix: string, value: string): string | null {
  const error = validateSourceBaseUrl(value);
  if (error === null) return null;
  if (prefix === DEFAULT_SOURCE_PREFIX && error === UNTRUSTED_HTTP_REASON) return null;
  return error;
}

/** 校验来源清单；返回第一条错误说明，合法为 null。内置 lzxsvn 必须存在且不可改名或删除。 */
export function validateModelSources(sources: readonly ModelSource[]): string | null {
  const headerError = validateSourceListHeader(sources);
  if (headerError) return headerError;
  const seen = new Set<string>();
  for (const source of sources) {
    if (!isSourceShape(source)) return "模型来源字段无效";
    const entryError = validateSourceEntry(source, seen);
    if (entryError) return entryError;
  }
  return null;
}

function normalizeSources(sources: readonly ModelSource[]): ModelSource[] {
  return sources.map((source) => ({
    prefix: source.prefix,
    base_url: normalizeSourceBaseUrl(source.base_url),
    protocol: source.protocol,
    enabled: isSourceEnabled(source),
  }));
}

function parseLegacySourceList(legacyBaseUrl: unknown): ModelSource[] | string {
  const baseUrl = legacyBaseUrl ?? DEFAULT_SOURCE_BASE_URL;
  if (typeof baseUrl !== "string") return "旧版 base_url 无法迁移：base_url 必须是字符串";
  const legacy: ModelSource = { prefix: DEFAULT_SOURCE_PREFIX, base_url: normalizeSourceBaseUrl(baseUrl), protocol: "openai-compatible", enabled: true };
  const migrationError = validateModelSources([legacy]);
  return migrationError === null ? [legacy] : `旧版 base_url 无法迁移为内置 lzxsvn 来源：${migrationError}`;
}

function parseSourceItem(item: unknown): ModelSource | string {
  if (!isObject(item)) return "model_sources 的每一项必须是对象";
  if (typeof item.prefix !== "string" || typeof item.base_url !== "string" || typeof item.protocol !== "string") {
    return "model_sources 的每一项必须包含 prefix、base_url、protocol";
  }
  if (item.enabled !== undefined && typeof item.enabled !== "boolean") return `来源 ${item.prefix} 的启停状态必须是布尔值`;
  return {
    prefix: item.prefix,
    base_url: normalizeSourceBaseUrl(item.base_url),
    protocol: item.protocol as ModelSource["protocol"],
    enabled: item.enabled !== false,
  };
}

function parseSourceList(raw: unknown, legacyBaseUrl: unknown): ModelSource[] | string {
  if (raw === undefined) return parseLegacySourceList(legacyBaseUrl);
  if (!Array.isArray(raw)) return "model_sources 必须是数组";
  const sources: ModelSource[] = [];
  for (const item of raw) {
    const parsed = parseSourceItem(item);
    if (typeof parsed === "string") return parsed;
    sources.push(parsed);
  }
  return validateModelSources(sources) ?? normalizeSources(sources);
}

/** 缺失字段取默认值；字段类型错误整份按损坏处理。旧版单 base_url 自动映射内置 lzxsvn。 */
export function parseSettings(text: string | null): LoadedSettings {
  if (text === null) return { kind: "ok", settings: DEFAULT_SETTINGS };
  if (text.trim() === "") return corrupt("设置文件为空，不是有效的 JSON");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return corrupt("不是有效的 JSON");
  }
  if (!isObject(raw)) return corrupt("顶层必须是对象");
  const version = raw.format_version;
  if (!Number.isInteger(version) || (version as number) < 1) return corrupt("format_version 必须是正整数");
  if ((version as number) > SETTINGS_FORMAT_VERSION) return { kind: "newer", version: version as number, settings: DEFAULT_SETTINGS };
  return parseSettingsFields(raw);
}

/** 版本可读后再校验设置值；未知字段原样保留。 */
function parseSettingsFields(raw: Json): LoadedSettings {
  const concurrency = raw.concurrency ?? DEFAULT_SETTINGS.concurrency;
  if (!Number.isInteger(concurrency) || (concurrency as number) < MIN_CONCURRENCY || (concurrency as number) > MAX_CONCURRENCY) {
    return corrupt(`concurrency 必须是 ${MIN_CONCURRENCY}～${MAX_CONCURRENCY} 的整数`);
  }
  const sources = parseSourceList(raw.model_sources, raw.base_url);
  if (typeof sources === "string") return corrupt(sources);
  const extra = Object.fromEntries(Object.entries(raw).filter(([k]) => !KNOWN_KEYS.includes(k)));
  return {
    kind: "ok",
    settings: {
      format_version: SETTINGS_FORMAT_VERSION,
      base_url: sources[0].base_url,
      model_sources: sources,
      concurrency: concurrency as number,
      // 主题是可选字段：非法值不整份判损坏，回退默认暗色并保留其它字段。
      theme: parseThemeChoice(raw.theme),
      extra,
    },
  };
}

/** 写入前校验：新写入必须显式提供完整 model_sources；旧版单 base_url 只允许读取迁移，不能原样写回。 */
export function parseSettingsForWrite(text: string): LoadedSettings {
  if (text.trim() === "") return corrupt("设置文件为空，不是有效的 JSON");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return corrupt("不是有效的 JSON");
  }
  if (!isObject(raw)) return corrupt("顶层必须是对象");
  if (raw.format_version !== SETTINGS_FORMAT_VERSION) return corrupt("设置格式版本不受支持");
  if (!Object.prototype.hasOwnProperty.call(raw, "model_sources")) return corrupt("新写入的设置必须显式包含 model_sources");
  return parseSettingsFields(raw);
}

/** 并发上限输入框的草稿 → 最终值（四舍五入并钳到 MIN～MAX）。 */
export function parseConcurrency(draft: string, fallback: number): number {
  const value = draft.trim() === "" ? NaN : Number(draft);
  if (!Number.isFinite(value)) return fallback;
  return Math.min(MAX_CONCURRENCY, Math.max(MIN_CONCURRENCY, Math.round(value)));
}

export function serializeSettings(settings: Settings): string {
  const { extra, ...known } = settings;
  const model_sources = normalizeSources(settings.model_sources);
  return `${JSON.stringify({
    ...known,
    format_version: SETTINGS_FORMAT_VERSION,
    base_url: model_sources[0]?.base_url ?? settings.base_url,
    model_sources,
    ...extra,
  }, null, 2)}\n`;
}

/** ADR 0003：明文 HTTP 仅限可信网络，设置面板保留风险提示。 */
export function isPlainHttp(value: string): boolean {
  return /^http:\/\//i.test(value.trim());
}

// ---- 按来源分桶的模型发现 ----

/** 旧单来源缓存形状；也作为 v2 每桶的值（v2 桶额外带 prefix）。 */
export interface ModelsCache {
  base_url: string;
  fetched_at: string;
  model_ids: string[];
}

export interface SourceModelsCache extends ModelsCache {
  prefix: string;
}

export interface ModelsCacheBook {
  version: 2;
  sources: Record<string, SourceModelsCache>;
}

export type Discovery = { source: "live" | "cached"; ids: string[]; fetchedAt: string } | { source: "none"; failed?: boolean };

export function emptyModelsCaches(): ModelsCacheBook {
  return { version: 2, sources: {} };
}

function validCacheFields(raw: Json): raw is Json & ModelsCache {
  return typeof raw.base_url === "string" && raw.base_url.trim().length > 0
    && typeof raw.fetched_at === "string"
    && Array.isArray(raw.model_ids) && raw.model_ids.every((id) => typeof id === "string");
}

function parseV2CacheEntry(prefix: string, value: unknown): SourceModelsCache | null {
  if (validateSourcePrefix(prefix) || !isObject(value) || value.prefix !== prefix || !validCacheFields(value)) return null;
  return { prefix, base_url: normalizeSourceBaseUrl(value.base_url), fetched_at: value.fetched_at, model_ids: [...value.model_ids] };
}

function parseV2CacheSources(raw: Json): Record<string, SourceModelsCache> {
  const sources: Record<string, SourceModelsCache> = {};
  for (const [prefix, value] of Object.entries(raw)) {
    const cache = parseV2CacheEntry(prefix, value);
    if (cache) sources[prefix] = cache;
  }
  return sources;
}

function parseLegacyModelsCache(raw: Json): ModelsCacheBook {
  if (!validCacheFields(raw)) return emptyModelsCaches();
  const legacy: SourceModelsCache = {
    prefix: DEFAULT_SOURCE_PREFIX,
    base_url: normalizeSourceBaseUrl(raw.base_url),
    fetched_at: raw.fetched_at,
    model_ids: [...raw.model_ids],
  };
  return { version: 2, sources: { [DEFAULT_SOURCE_PREFIX]: legacy } };
}

function parseCacheJson(text: string): unknown {
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    return null;
  }
  return raw;
}

/** 读取分桶缓存；旧版单对象缓存只迁入内置 lzxsvn 桶。损坏/缺失返回空缓存。 */
export function parseModelsCaches(text: string | null): ModelsCacheBook {
  if (text === null || text.trim() === "") return emptyModelsCaches();
  const raw = parseCacheJson(text);
  if (!isObject(raw)) return emptyModelsCaches();
  if (raw.version === 2 && isObject(raw.sources)) return { version: 2, sources: parseV2CacheSources(raw.sources) };
  return parseLegacyModelsCache(raw);
}

export function serializeModelsCaches(book: ModelsCacheBook): string {
  const sources: Record<string, SourceModelsCache> = {};
  for (const [prefix, cache] of Object.entries(book.sources)) {
    sources[prefix] = { prefix, base_url: normalizeSourceBaseUrl(cache.base_url), fetched_at: cache.fetched_at, model_ids: [...cache.model_ids] };
  }
  return `${JSON.stringify({ version: 2, sources }, null, 2)}\n`;
}

/** 只有 prefix 与规范化 base_url 同时匹配才回落到该桶；绝不拿别的来源缓存兜底。 */
export function modelsCacheFor(book: ModelsCacheBook, source: Pick<ModelSource, "prefix" | "base_url">): SourceModelsCache | null {
  const cache = ownRecordValue(book.sources, source.prefix);
  if (!cache || cache.prefix !== source.prefix) return null;
  return normalizeSourceBaseUrl(cache.base_url) === normalizeSourceBaseUrl(source.base_url) ? cache : null;
}

export function discoveryFromSourceCache(cache: ModelsCache | SourceModelsCache | null | undefined, source: Pick<ModelSource, "prefix" | "base_url">): Discovery {
  if (!cache || normalizeSourceBaseUrl(cache.base_url) !== normalizeSourceBaseUrl(source.base_url)) return { source: "none" };
  if (Object.prototype.hasOwnProperty.call(cache, "prefix") && (cache as SourceModelsCache).prefix !== source.prefix) return { source: "none" };
  return { source: "cached", ids: [...cache.model_ids], fetchedAt: cache.fetched_at };
}

/** 只更新指定来源的桶，其它来源缓存原样保留。 */
export function withSourceCache(book: ModelsCacheBook, source: ModelSource, cache: ModelsCache | null): ModelsCacheBook {
  const sources = { ...book.sources };
  if (cache === null) delete sources[source.prefix];
  else sources[source.prefix] = { prefix: source.prefix, base_url: normalizeSourceBaseUrl(cache.base_url), fetched_at: cache.fetched_at, model_ids: [...cache.model_ids] };
  return { version: 2, sources };
}

export function removeSourceCache(book: ModelsCacheBook, prefix: string): ModelsCacheBook {
  if (!Object.prototype.hasOwnProperty.call(book.sources, prefix)) return book;
  const sources = { ...book.sources };
  delete sources[prefix];
  return { version: 2, sources };
}

// ---- 来源状态与可选模型 ----

export interface SourceState {
  source: ModelSource;
  keyConfigured: boolean;
  discovery: Discovery;
  /** 桌面壳给出的不透明凭据修订；旧端口/旧测试没有该接口时为空串。 */
  credentialRevision?: string;
}

export interface AvailableSourceModel {
  /** 完整来源模型标识：<sourcePrefix>/<upstreamModelId>。 */
  id: string;
  sourcePrefix: string;
  model: ModelCapability;
}

/** 单个来源某个上架模型的资格事实；可用 = 匹配 ∩ 来源启用 ∩ 已配置密钥。 */
export interface SourceModelProjection extends AvailableSourceModel {
  discovered: boolean;
  implemented: boolean;
  protocolCompatible: boolean;
  matched: boolean;
  available: boolean;
}

export interface SourceModelsProjection {
  sourcePrefix: string;
  enabled: boolean;
  keyConfigured: boolean;
  discovery: Discovery;
  /** 上游返回的原始模型条数，包含未上架或不兼容的项。 */
  upstreamCount: number;
  /** 上架 ∩ 发现 ∩ 本地实现请求形态 ∩ 来源协议兼容；不因停用或缺钥抹去匹配事实。 */
  matchedCount: number;
  /** 匹配中当前真正可选的模型数；停用或缺钥时为 0。 */
  availableCount: number;
  /** 每个上架模型的逐项资格；详情只展示 matched 项，总览与任务选项只计 available。 */
  models: SourceModelProjection[];
  availableSourceModels: AvailableSourceModel[];
}

function shelved(table: CapabilityTable): ModelCapability[] {
  return modelsByTier(table).flatMap((g) => g.models);
}

/** 本地是否已实现该模型的请求形态（图片看 gateway，视频看协议注册表）。 */
export function sourceSupportsModel(model: ModelCapability): boolean {
  return isVideoModel(model) ? videoProtocols.has(protocolShapeOf(model)) : isRequestShapeImplemented(model);
}

function sourceStateList(states: readonly SourceState[] | Readonly<Record<string, SourceState>>): readonly SourceState[] {
  return Array.isArray(states) ? states : Object.values(states as Readonly<Record<string, SourceState>>);
}

/** 逐来源资格投影：总览计数、详情匹配列表与任务候选共用同一套规则。 */
export function projectSourceModels(table: CapabilityTable, state: SourceState): SourceModelsProjection {
  const enabled = isSourceEnabled(state.source);
  const discoveredIds = state.discovery.source === "none" ? null : new Set(state.discovery.ids);
  const models = shelved(table).map((model): SourceModelProjection => {
    const discovered = discoveredIds?.has(model.model_id) ?? false;
    const implemented = sourceSupportsModel(model);
    const protocolCompatible = supportsRequestShape(state.source, protocolShapeOf(model));
    const matched = discovered && implemented && protocolCompatible;
    return {
      id: qualifySourceModel(state.source.prefix, model.model_id), sourcePrefix: state.source.prefix, model,
      discovered, implemented, protocolCompatible, matched, available: matched && enabled && state.keyConfigured,
    };
  });
  const available = models.filter((item) => item.available);
  return {
    sourcePrefix: state.source.prefix, enabled, keyConfigured: state.keyConfigured, discovery: state.discovery,
    upstreamCount: state.discovery.source === "none" ? 0 : state.discovery.ids.length,
    matchedCount: models.filter((item) => item.matched).length, availableCount: available.length,
    models, availableSourceModels: available.map(({ id, sourcePrefix, model }) => ({ id, sourcePrefix, model })),
  };
}

/**
 * 可选来源模型 = 已配置密钥 ∩ 来源启用 ∩ 该来源发现/缓存命中 ∩ 上架清单 ∩ 本地协议实现。
 * 同一上游模型可在多个来源下各占一个选项，id 始终是完整来源模型标识。
 */
export function availableSourceModels(
  table: CapabilityTable,
  states: readonly SourceState[] | Readonly<Record<string, SourceState>>,
): AvailableSourceModel[] {
  return sourceStateList(states).flatMap((state) => projectSourceModels(table, state).availableSourceModels);
}

/** 旧单来源可用清单（保留给旧调用方）；新界面使用 availableSourceModels。 */
export function availableModels(table: CapabilityTable, discovery: Discovery): ModelCapability[] {
  if (discovery.source === "none") return [];
  const ids = new Set(discovery.ids);
  return shelved(table).filter((m) => ids.has(m.model_id));
}

export function modelAvailabilityIssue(table: CapabilityTable, discovery: Discovery, modelId: string): string | null {
  if (modelId === PREFERRED_TASK_MODEL && (discovery.source === "none" ? discovery.failed : !discovery.ids.includes(modelId))) return "Flash 不可用，请刷新模型列表或手动选择其它可用模型";
  if (discovery.source === "none") return discovery.failed ? "模型发现失败，请刷新模型列表" : null;
  if (discovery.ids.includes(modelId)) return null;
  const name = table.models.find((m) => m.model_id === modelId)?.display_name ?? modelId;
  return `网关未提供模型 ${name}`;
}

export const PREFERRED_TASK_MODEL = "doubao-seedream-5-0-flash-260915";

/** 旧默认模型推导；保留给旧 core/UI 调用方。 */
export function defaultTaskModel(table: CapabilityTable, discovery: Discovery, lastModel: string | null | undefined): string | null {
  const available = availableModels(table, discovery);
  const known = available.length === 0 && discovery.source === "none" ? table.models : available;
  if (lastModel && known.some((m) => m.model_id === lastModel && !isVideoModel(m))) return lastModel;
  return PREFERRED_TASK_MODEL;
}

function safeCanonicalModel(modelId: string | null | undefined): string | null {
  if (!modelId) return null;
  try {
    return canonicalSourceModel(modelId);
  } catch {
    return null;
  }
}

/** 离线起草只证明“能选一个本地可运行的模型”，不代表来源已可用；调用方保证来源已启用。 */
function draftEligibleForState(state: SourceState, model: ModelCapability): boolean {
  // 内置网关沿用旧回退；BYOK 必须同时满足本地实现该请求形态与来源协议兼容。
  if (state.source.prefix === DEFAULT_SOURCE_PREFIX) return true;
  return sourceSupportsModel(model) && supportsRequestShape(state.source, protocolShapeOf(model));
}

function draftModelForState(state: SourceState, shelvedImages: readonly ModelCapability[], preferred: ModelCapability): string | null {
  const candidates = [preferred, ...shelvedImages.filter((item) => item !== preferred)];
  for (const model of candidates) {
    if (draftEligibleForState(state, model)) return qualifySourceModel(state.source.prefix, model.model_id);
  }
  return null;
}

function draftLastModelForStates(
  canonicalLast: string | null,
  lastCap: ModelCapability | undefined,
  shelvedImages: readonly ModelCapability[],
  states: readonly SourceState[],
): string | null {
  if (!canonicalLast || !lastCap || !shelvedImages.includes(lastCap)) return null;
  const lastState = states.find((state) => state.source.prefix === sourcePrefixOf(canonicalLast));
  // 删除来源的既有离线行为保持不变：来源已不在设置里时仍保留画板最近所选已上架模型。
  // 现存来源则必须启用且具备本地实现/协议资格，停用或不兼容时不再沿用。
  if (!lastState) return canonicalLast;
  return isSourceEnabled(lastState.source) && draftEligibleForState(lastState, lastCap) ? canonicalLast : null;
}

function offlineFallbackTaskModel(
  table: CapabilityTable,
  canonicalLast: string | null,
  states: readonly SourceState[],
): string | null {
  const enabledStates = states.filter((state) => isSourceEnabled(state.source));
  if (enabledStates.length === 0) return null;
  const shelvedImages = shelved(table).filter((m) => !isVideoModel(m));
  if (shelvedImages.length === 0) return null;
  const lastCap = canonicalLast ? findModel(table, canonicalLast) : undefined;
  const lastDraft = draftLastModelForStates(canonicalLast, lastCap, shelvedImages, states);
  if (lastDraft !== null) return lastDraft;
  const preferred = shelvedImages.find((m) => m.model_id === PREFERRED_TASK_MODEL) ?? shelvedImages[0];
  for (const state of enabledStates) {
    const fallback = draftModelForState(state, shelvedImages, preferred);
    if (fallback !== null) return fallback;
  }
  return null;
}

/** 多来源默认模型：优先可用且有效的最近选择，其次内置 lzxsvn 的首选模型，最后首个可用项；尚未配置/发现任何可用来源模型时回落离线默认。 */
export function defaultSourceTaskModel(
  table: CapabilityTable,
  states: readonly SourceState[] | Readonly<Record<string, SourceState>>,
  lastModel: string | null | undefined,
): string | null {
  const images = availableSourceModels(table, states).filter((item) => !isVideoModel(item.model));
  const canonical = safeCanonicalModel(lastModel);
  if (images.length === 0) return offlineFallbackTaskModel(table, canonical, sourceStateList(states));
  if (canonical && images.some((item) => item.id === canonical)) return canonical;
  const preferred = images.find((item) => item.sourcePrefix === DEFAULT_SOURCE_PREFIX && item.model.model_id === PREFERRED_TASK_MODEL);
  return preferred?.id ?? images[0].id;
}

/** 旧默认编辑模型推导；保留给旧 core/UI 调用方。 */
export function defaultEditModel(table: CapabilityTable, discovery: Discovery, lastModel: string | null | undefined): ModelCapability | null {
  const canEdit = (m: ModelCapability) => !isVideoModel(m) && maxReferencesOf(m, "image_edit") > 0;
  const toolbar = table.models.find((m) => m.model_id === defaultTaskModel(table, discovery, lastModel));
  if (toolbar && canEdit(toolbar)) return toolbar;
  return availableModels(table, discovery).find(canEdit) ?? shelved(table).find(canEdit) ?? null;
}

// ---- 载入 / 保存 / 模型刷新：无明文回读，密钥按来源独立 ----

export interface ApplySourceSettingsRequest {
  writeSettings: boolean;
  settingsText: string;
  changes: readonly SourceKeyChange[];
  prefixes: readonly string[];
}

export interface ApplySourceSettingsResult {
  settingsWritten: boolean;
  configured: Record<string, boolean>;
  /** 提交后各来源的新凭据修订；旧端口不返回时前端保留旧值或置空。 */
  revisions?: Record<string, string>;
}

export interface SettingsPorts {
  readSettings(): Promise<string | null>;
  defaultBaseUrl(): Promise<string>;
  writeSettings(text: string): Promise<void>;
  readModelsCache(): Promise<string | null>;
  writeModelsCache(text: string): Promise<void>;
  /** 桌面壳新接口：只查询某来源是否已配置，不返回明文密钥。 */
  hasApiKey?(prefix: string): Promise<boolean>;
  writeApiKeyForSource?(prefix: string, key: string): Promise<void>;
  deleteApiKeyForSource?(prefix: string): Promise<void>;
  /** 桌面壳事务提交接口：settings.json 与多来源 DPAPI 密钥一次原子提交，任一失败回滚。 */
  applySourceSettings?(request: ApplySourceSettingsRequest): Promise<ApplySourceSettingsResult>;
  /** 桌面壳给出的不透明凭据修订标识；旧端口没有该接口时按空串处理。 */
  credentialRevision?(prefix: string): Promise<string>;
  /** 旧接口仅用于历史测试适配；生产桌面桥不再提供 readApiKey。 */
  readApiKey?(): Promise<string | null>;
  writeApiKey?(key: string): Promise<void>;
  deleteApiKey?(): Promise<void>;
  fetch: FetchLike;
  now(): Date;
  log(kind: "connection", fields: Record<string, unknown>): void;
}

export interface InitialSettings {
  file: LoadedSettings;
  sources: SourceState[];
  cache: ModelsCacheBook;
}

async function readSettingsFile(ports: SettingsPorts): Promise<LoadedSettings> {
  const text = await ports.readSettings();
  const loaded = parseSettings(text);
  if (text !== null) return loaded;
  const baseUrl = normalizeSourceBaseUrl(await ports.defaultBaseUrl());
  return {
    ...loaded,
    settings: {
      ...loaded.settings,
      base_url: baseUrl,
      model_sources: [{ prefix: DEFAULT_SOURCE_PREFIX, base_url: baseUrl, protocol: "openai-compatible", enabled: true }],
    },
  };
}

async function modernSourceKeyConfigured(ports: SettingsPorts, prefix: string): Promise<boolean> {
  try {
    return await ports.hasApiKey!(prefix);
  } catch {
    return false;
  }
}

async function legacySourceKeyConfigured(ports: SettingsPorts): Promise<boolean> {
  try {
    return Boolean(await ports.readApiKey!());
  } catch {
    return false;
  }
}

async function sourceKeyConfigured(ports: SettingsPorts, prefix: string): Promise<boolean> {
  if (ports.hasApiKey) return modernSourceKeyConfigured(ports, prefix);
  // 兼容旧测试替身：旧版只有一把全局密钥，视作内置团队网关来源。
  if (prefix === DEFAULT_SOURCE_PREFIX && ports.readApiKey) return legacySourceKeyConfigured(ports);
  return false;
}

async function sourceCredentialRevision(ports: SettingsPorts, prefix: string): Promise<string> {
  const readRevision = ports.credentialRevision;
  if (!readRevision) return "";
  try {
    return (await readRevision(prefix)) || "";
  } catch {
    return "";
  }
}

/** 读 settings.json、按 prefix 分桶的模型缓存与各来源“是否已配置”状态；不读取密钥明文。 */
export async function loadSettings(ports: SettingsPorts): Promise<InitialSettings> {
  let file = await readSettingsFile(ports).catch((): LoadedSettings => ({ kind: "unreadable", settings: DEFAULT_SETTINGS }));
  if (file.kind === "ok" && file.settings.model_sources.length === 0) {
    const baseUrl = normalizeSourceBaseUrl(file.settings.base_url || DEFAULT_SOURCE_BASE_URL);
    file = { ...file, settings: { ...file.settings, model_sources: [{ prefix: DEFAULT_SOURCE_PREFIX, base_url: baseUrl, protocol: "openai-compatible", enabled: true }], base_url: baseUrl } };
  }
  const cache = parseModelsCaches(await ports.readModelsCache().catch(() => null));
  const sources: SourceState[] = [];
  for (const source of file.settings.model_sources) {
    sources.push({
      source,
      keyConfigured: await sourceKeyConfigured(ports, source.prefix),
      credentialRevision: await sourceCredentialRevision(ports, source.prefix),
      discovery: discoveryFromSourceCache(modelsCacheFor(cache, source), source),
    });
  }
  return { file, sources, cache };
}

export type SourceKeyChange =
  | { prefix: string; action: "replace"; key: string }
  | { prefix: string; action: "delete" };

export interface SourceSaveBaseline {
  fileKind: LoadedSettings["kind"];
  configured: Readonly<Record<string, boolean>>;
}

export type SourceSaveResult =
  | { ok: true; settingsWritten: boolean; configured: Record<string, boolean>; revisions?: Record<string, string> }
  | { ok: false; error: string };

async function writeKeyForSource(ports: SettingsPorts, prefix: string, key: string): Promise<void> {
  if (ports.writeApiKeyForSource) return ports.writeApiKeyForSource(prefix, key);
  if (prefix === DEFAULT_SOURCE_PREFIX && ports.writeApiKey) return ports.writeApiKey(key);
  throw new Error(`当前桌面壳不支持保存来源 ${prefix} 的密钥`);
}

async function deleteKeyForSource(ports: SettingsPorts, prefix: string): Promise<void> {
  if (ports.deleteApiKeyForSource) return ports.deleteApiKeyForSource(prefix);
  if (prefix === DEFAULT_SOURCE_PREFIX && ports.deleteApiKey) return ports.deleteApiKey();
  throw new Error(`当前桌面壳不支持清除来源 ${prefix} 的密钥`);
}

function effectiveSourceKeyChanges(changes: readonly SourceKeyChange[]): SourceKeyChange[] {
  return changes.filter((change) => change.action === "delete" || change.key.trim().length > 0);
}

async function commitThroughAtomicPort(
  ports: SettingsPorts,
  request: ApplySourceSettingsRequest,
): Promise<SourceSaveResult> {
  try {
    const committed = await ports.applySourceSettings!(request);
    return {
      ok: true,
      settingsWritten: committed.settingsWritten,
      configured: committed.configured,
      ...(committed.revisions !== undefined ? { revisions: committed.revisions } : {}),
    };
  } catch (e) {
    return { ok: false, error: errorText(e) };
  }
}

async function applyLegacyKeyChange(ports: SettingsPorts, change: SourceKeyChange): Promise<boolean> {
  if (change.action === "replace") {
    await writeKeyForSource(ports, change.prefix, change.key);
    return true;
  }
  await deleteKeyForSource(ports, change.prefix);
  return false;
}

async function applyLegacyKeyChanges(
  ports: SettingsPorts,
  baselineConfigured: Readonly<Record<string, boolean>>,
  changes: readonly SourceKeyChange[],
): Promise<{ ok: true; configured: Record<string, boolean> } | { ok: false; error: string }> {
  const configured = { ...baselineConfigured };
  for (const change of changes) {
    try {
      configured[change.prefix] = await applyLegacyKeyChange(ports, change);
    } catch (e) {
      return { ok: false, error: `保存来源 ${change.prefix} 的 API 密钥失败：${errorText(e)}` };
    }
  }
  return { ok: true, configured };
}

async function commitLegacySourceSave(
  ports: SettingsPorts,
  baselineConfigured: Readonly<Record<string, boolean>>,
  settingsText: string,
  settingsWritten: boolean,
  changes: readonly SourceKeyChange[],
): Promise<SourceSaveResult> {
  const applied = await applyLegacyKeyChanges(ports, baselineConfigured, changes);
  if (!applied.ok) return applied;
  try {
    if (settingsWritten) await ports.writeSettings(settingsText);
    return { ok: true, settingsWritten, configured: applied.configured };
  } catch (e) {
    return { ok: false, error: errorText(e) };
  }
}

/**
 * 保存多来源设置与密钥变更。
 * 写 settings 且同时有密钥变更时必须走桌面壳事务端口 applySourceSettings（DPAPI 与写盘两阶段提交，任一失败全部回滚）；
 * 无事务端口的历史替身拒绝这种跨资源提交，绝不先写地址再写密钥制造半保存。仅改设置或只改密钥可独立完成。
 */
export async function saveSettingsForSources(
  ports: SettingsPorts,
  baseline: SourceSaveBaseline,
  next: Settings,
  changes: readonly SourceKeyChange[],
): Promise<SourceSaveResult> {
  const validation = validateModelSources(next.model_sources);
  if (validation) return { ok: false, error: validation };
  const settingsWritten = mayOverwriteSettings(baseline.fileKind);
  const settingsText = settingsWritten ? serializeSettings(next) : "";
  if (settingsWritten) {
    const writeable = parseSettingsForWrite(settingsText);
    if (writeable.kind !== "ok") return { ok: false, error: writeable.kind === "corrupt" ? `设置内容无效：${writeable.reason}` : "设置内容无效" };
  }
  const effectiveChanges = effectiveSourceKeyChanges(changes);

  if (ports.applySourceSettings) {
    return commitThroughAtomicPort(ports, {
      writeSettings: settingsWritten,
      settingsText,
      changes: effectiveChanges,
      prefixes: next.model_sources.map((source) => source.prefix),
    });
  }
  if (settingsWritten && effectiveChanges.length > 0) {
    return { ok: false, error: "当前桌面壳不支持原子保存设置与密钥，请更新桌面端后重试" };
  }
  return commitLegacySourceSave(ports, baseline.configured, settingsText, settingsWritten, effectiveChanges);
}

export type ProbeResult =
  | { ok: true; ids: string[]; fetchedAt: string }
  | { ok: false; message: string | null };

export type RefreshResult =
  | { ok: true; cache: SourceModelsCache; discovery: Discovery }
  | { ok: false; message: string | null; discovery: Discovery };

export interface RefreshOptions {
  /** 默认无草稿时落盘；调用方需要做并发版本校验后再统一落盘时可传 false。草稿测连始终不落盘。 */
  persist?: boolean;
}

/**
 * 纯探测单来源的 /v1/models（用于未保存草稿测连）：
 * 不写本机密钥库、不写 models-cache.json、不改动任何正式发现缓存。
 */
export async function probeSourceModels(
  ports: SettingsPorts,
  source: ModelSource,
  draftApiKey?: string,
): Promise<ProbeResult> {
  const normalizedSource: ModelSource = { ...source, base_url: normalizeSourceBaseUrl(source.base_url) };
  const trimmedDraft = draftApiKey?.trim() || undefined;
  try {
    const wrapped: FetchLike = (url, init) => ports.fetch(url, {
      ...init,
      source: {
        prefix: normalizedSource.prefix,
        baseUrl: normalizedSource.base_url,
        ...(trimmedDraft ? { draftApiKey: trimmedDraft } : {}),
      },
    } as FetchLike extends (url: string, init: infer I) => unknown ? I : never);
    // managedCredential：由桌面壳按来源注入鉴权头；草稿密钥只存在本次请求。
    // 新路径由 Go 在 requestForSource 中覆盖鉴权头，不会落盘或回读草稿。
    const config = { baseUrl: normalizedSource.base_url, apiKey: trimmedDraft ?? "", fetch: wrapped, managedCredential: true } as GatewayConfig;
    const ids = await listModels(config);
    const fetchedAt = ports.now().toISOString();
    ports.log("connection", { stage: "list_models", ok: true, source: normalizedSource.prefix, models: ids.length });
    return { ok: true, ids, fetchedAt };
  } catch (e) {
    const gateway = e instanceof GatewayError ? e : null;
    const redacted = redactSourceAddress(gateway?.message ?? String(e), normalizedSource.base_url);
    ports.log("connection", {
      stage: "list_models", ok: false, source: normalizedSource.prefix,
      category: gateway?.category ?? "unknown", status_code: gateway?.status, message: redacted,
    });
    const message = gateway ? `${ERROR_CATEGORY_LABELS[gateway.category]}：${redacted}` : null;
    return { ok: false, message };
  }
}

/**
 * 只刷新一个来源。draftApiKey 非空时只做临时探测，绝不写正式 models-cache.json、也不回落正式缓存；
 * 正式刷新（无草稿）成功时更新本桶（可由 options.persist 控制落盘），失败只回落本来源同地址缓存。
 */
export async function refreshSourceModels(
  ports: SettingsPorts,
  source: ModelSource,
  draftApiKey: string | undefined,
  book: ModelsCacheBook,
  options?: RefreshOptions,
): Promise<RefreshResult> {
  const normalizedSource: ModelSource = { ...source, base_url: normalizeSourceBaseUrl(source.base_url) };
  const isDraft = Boolean(draftApiKey?.trim());
  const probed = await probeSourceModels(ports, normalizedSource, draftApiKey);
  if (probed.ok) {
    const cache: SourceModelsCache = {
      prefix: normalizedSource.prefix,
      base_url: normalizedSource.base_url,
      fetched_at: probed.fetchedAt,
      model_ids: probed.ids,
    };
    if (!isDraft && options?.persist !== false) {
      const nextBook = withSourceCache(book, normalizedSource, cache);
      await ports.writeModelsCache(serializeModelsCaches(nextBook)).catch(() => undefined);
    }
    return { ok: true, cache, discovery: { source: "live", ids: probed.ids, fetchedAt: probed.fetchedAt } };
  }
  if (isDraft) {
    return { ok: false, message: probed.message, discovery: { source: "none", failed: true } };
  }
  const cached = discoveryFromSourceCache(modelsCacheFor(book, normalizedSource), normalizedSource);
  return { ok: false, message: probed.message, discovery: cached.source === "none" ? { source: "none", failed: true } : cached };
}

// 旧单来源保存/刷新已由 saveSettingsForSources / refreshSourceModels 取代。
