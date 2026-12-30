// 模型来源切片的桌面生产适配器：把桌面桥的文本读写、凭据事务与按来源请求接到切片唯一外部端口上。
// 明文密钥只存在于桌面端按来源请求的当次调用，本适配器不读取、不回传、不落盘任何明文。
import { errorText } from "../core/errors";
import { ERROR_CATEGORY_LABELS, GatewayError, listModels, type FetchLike, type FetchResponse } from "../core/gateway";
import { DEFAULT_SOURCE_PREFIX, normalizeSourceBaseUrl, redactSourceAddress, validateSourceBaseUrl, type ModelSource } from "../core/modelSources";
import { DEFAULT_SETTINGS, parseSettings, parseSettingsForWrite } from "../core/settings";
import type {
  DiscoveryProbeInput, DiscoveryProbeResult, FavoritesChange, FavoritesCommitResult, FavoritesSnapshot,
  ModelSourceCredentialChange, ModelSourceCredentialFact, ModelSourcesCachePort, ModelSourcesFavoritesPort, ModelSourcesPort, ModelSourcesVaultPort,
  SettingsCommitRequest, SettingsCommitResult,
} from "../slices/modelSources";
import type { DesktopGatewayBridge, DesktopGatewayResponse, DesktopLocalBridge, DesktopOutcome, DesktopSourceSettingsRequest } from "./desktop";
import { headerValue } from "./desktopGateway";
import { checked, localRun } from "./desktopStores";
import { PortError } from "./port";
import type { FavoritesUiStateStore, FavoritesUpdateResult } from "./uiStateCoordinator";

type LocalTextBridge = Pick<DesktopLocalBridge, "readSettings" | "writeSettings" | "readModelsCache" | "writeModelsCache">;
type GatewaySourceBridge = Pick<DesktopGatewayBridge, "hasApiKey" | "sourceCredentialRevision" | "applySourceSettings" | "requestForSource">;

export interface DesktopModelSourcesDeps {
  readonly local: LocalTextBridge;
  readonly gateway: GatewaySourceBridge;
  /** 界面状态单写者协调器的收藏面；收藏与工作台偏好共用同一份串行写盘队列。 */
  readonly favorites: FavoritesUiStateStore;
  readonly now?: () => Date;
  readonly logConnection?: (fields: Record<string, unknown>) => void;
  readonly defaultTeamGatewayBaseUrl?: () => Promise<string>;
}

/** 缺失文件映射为 null；已存在的零字节文件原样返回 ""，其它读取错误拒绝。 */
async function readLocalText(read: () => Promise<string | null>): Promise<string | null> {
  try {
    return await localRun(read);
  } catch (error) {
    if (error instanceof PortError && error.kind === "missing") return null;
    throw error;
  }
}

async function writeLocalText(write: () => Promise<DesktopOutcome>): Promise<void> {
  const outcome = await localRun(write);
  checked(outcome);
}

async function readCredentialFacts(gateway: GatewaySourceBridge, prefixes: readonly string[]): Promise<Record<string, ModelSourceCredentialFact>> {
  const facts: Record<string, ModelSourceCredentialFact> = {};
  for (const prefix of new Set(prefixes)) {
    let configured = false;
    try {
      configured = await localRun(() => gateway.hasApiKey(prefix));
    } catch {
      // 单个来源的凭据存储损坏或不可解密只降级该来源，不影响其它来源的配置态与启动探测。
      facts[prefix] = { configured: false, revision: "" };
      continue;
    }
    if (!configured) {
      facts[prefix] = { configured: false, revision: "" };
      continue;
    }
    let revision = "";
    try {
      revision = await localRun(() => gateway.sourceCredentialRevision(prefix));
    } catch {
      // 已确认配置的来源读不到不透明修订时保留配置态，只把本轮修订降为空。
    }
    facts[prefix] = { configured: true, revision };
  }
  return facts;
}

function desktopKeyChanges(changes: readonly ModelSourceCredentialChange[]): DesktopSourceSettingsRequest["changes"] {
  return changes.map((change) => change.action === "replace"
    ? { prefix: change.prefix, action: "replace" as const, key: change.key }
    : { prefix: change.prefix, action: "delete" as const });
}

async function commitSettings(gateway: GatewaySourceBridge, request: SettingsCommitRequest): Promise<SettingsCommitResult> {
  if (request.writeSettings) {
    const parsed = parseSettingsForWrite(request.settingsText);
    if (parsed.kind !== "ok") throw new Error(parsed.kind === "corrupt" ? `设置内容无效：${parsed.reason}` : "设置内容无效");
  }
  const result = await localRun(() => gateway.applySourceSettings({
    write_settings: request.writeSettings,
    settings_text: request.settingsText,
    changes: desktopKeyChanges(request.changes),
    prefixes: [...request.prefixes],
  }));
  return { settingsWritten: result.settings_written, configured: result.configured ?? {}, revisions: result.revisions ?? {} };
}

function toFavoritesResult(result: FavoritesUpdateResult): FavoritesCommitResult {
  if (result.ok) return { ok: true, favorites: [...result.favorites] };
  return { ok: false, reason: result.reason, favorites: [...result.favorites], message: errorText(result.error) };
}

function desktopFavorites(favorites: FavoritesUiStateStore): ModelSourcesFavoritesPort {
  return {
    readFavorites: async (): Promise<FavoritesSnapshot> => {
      const result = await favorites.read();
      return { favorites: [...result.favorites], readFailed: result.readFailed };
    },
    commitFavorites: async (change: FavoritesChange): Promise<FavoritesCommitResult> => {
      const result = change.kind === "write-list"
        ? await favorites.write(change.favorites)
        : await favorites.toggleMany(change.modelIds);
      return toFavoritesResult(result);
    },
  };
}

interface ProbeTarget {
  readonly prefix: string;
  readonly baseUrl: string;
  readonly draftKey: string;
}

type ProbeTargetResult =
  | { readonly ok: true; readonly target: ProbeTarget }
  | { readonly ok: false; readonly result: DiscoveryProbeResult };

function configFailure(message: string): DiscoveryProbeResult {
  return { ok: false, category: "config", statusCode: null, message };
}

function failedTarget(message: string): ProbeTargetResult {
  return { ok: false, result: configFailure(message) };
}

async function committedSources(deps: DesktopModelSourcesDeps, text: string | null): Promise<readonly ModelSource[]> {
  if (text !== null) {
    const loaded = parseSettings(text);
    if (loaded.kind !== "ok") throw new Error("设置文件不可用，无法用已存凭据探测");
    return loaded.settings.model_sources;
  }
  const baseUrl = normalizeSourceBaseUrl(await (deps.defaultTeamGatewayBaseUrl?.() ?? Promise.resolve(DEFAULT_SETTINGS.base_url)));
  return [{ prefix: DEFAULT_SOURCE_PREFIX, base_url: baseUrl, protocol: "openai-compatible", enabled: true }];
}

async function resolveStoredTarget(deps: DesktopModelSourcesDeps, prefix: string): Promise<ProbeTargetResult> {
  let text: string | null;
  try {
    text = await readLocalText(() => deps.local.readSettings());
  } catch (error) {
    return failedTarget(`无法读取模型来源设置：${errorText(error)}`);
  }
  let sources: readonly ModelSource[];
  try {
    sources = await committedSources(deps, text);
  } catch (error) {
    return failedTarget(errorText(error));
  }
  const source = sources.find((item) => item.prefix === prefix);
  if (!source) return failedTarget(`模型来源 ${prefix} 未配置`);
  const facts = await readCredentialFacts(deps.gateway, [prefix]);
  if (!facts[prefix]?.configured) {
    return { ok: false, result: { ok: false, category: "auth", statusCode: null, message: `模型来源 ${prefix} 未配置 API 密钥` } };
  }
  return { ok: true, target: { prefix, baseUrl: normalizeSourceBaseUrl(source.base_url), draftKey: "" } };
}

async function resolveProbeTarget(deps: DesktopModelSourcesDeps, input: DiscoveryProbeInput): Promise<ProbeTargetResult> {
  if (input.kind === "stored-credential") return resolveStoredTarget(deps, input.prefix);
  const draftKey = input.draftApiKey.trim();
  if (!draftKey) return failedTarget("草稿密钥不能为空");
  const invalid = validateSourceBaseUrl(input.baseUrl);
  if (invalid) return failedTarget(invalid);
  return { ok: true, target: { prefix: input.prefix, baseUrl: normalizeSourceBaseUrl(input.baseUrl), draftKey } };
}

function probeResponse(response: DesktopGatewayResponse): FetchResponse {
  return {
    status: response.status,
    headers: { get: (name) => headerValue(response.headers, name) },
    text: async () => response.body,
    arrayBuffer: async () => new TextEncoder().encode(response.body).buffer as ArrayBuffer,
  };
}

function probeFetch(gateway: GatewaySourceBridge, target: ProbeTarget): FetchLike {
  return async (url, init) => {
    const response = await localRun(() => gateway.requestForSource(url, init.method, init.headers, init.body ?? "", target.prefix, target.draftKey));
    return probeResponse(response);
  };
}

async function runProbe(gateway: GatewaySourceBridge, target: ProbeTarget, now: () => Date, log: (fields: Record<string, unknown>) => void): Promise<DiscoveryProbeResult> {
  try {
    const ids = await listModels({ baseUrl: target.baseUrl, apiKey: target.draftKey, fetch: probeFetch(gateway, target), managedCredential: true });
    const fetchedAt = now().toISOString();
    log({ stage: "list_models", ok: true, source: target.prefix, models: ids.length });
    return { ok: true, ids, fetchedAt };
  } catch (error) {
    const gatewayError = error instanceof GatewayError ? error : null;
    const redacted = redactSourceAddress(gatewayError?.message ?? errorText(error), target.baseUrl);
    log({ stage: "list_models", ok: false, source: target.prefix, category: gatewayError?.category ?? "unknown", status_code: gatewayError?.status ?? undefined, message: redacted });
    const message = gatewayError ? `${ERROR_CATEGORY_LABELS[gatewayError.category]}：${redacted}` : redacted;
    return { ok: false, category: gatewayError?.category ?? "unknown", statusCode: gatewayError?.status ?? null, message };
  }
}

export function createDesktopModelSourcesPort(deps: DesktopModelSourcesDeps): ModelSourcesPort {
  const now = deps.now ?? (() => new Date());
  const log = deps.logConnection ?? (() => undefined);
  const vault: ModelSourcesVaultPort = {
    readSettings: () => readLocalText(() => deps.local.readSettings()),
    defaultTeamGatewayBaseUrl: () => deps.defaultTeamGatewayBaseUrl?.() ?? Promise.resolve(DEFAULT_SETTINGS.base_url),
    credentialFacts: (prefixes) => readCredentialFacts(deps.gateway, prefixes),
    commit: (request) => commitSettings(deps.gateway, request),
  };
  const cacheStore: ModelSourcesCachePort = {
    readModelsCache: () => readLocalText(() => deps.local.readModelsCache()),
    writeModelsCache: (text) => writeLocalText(() => deps.local.writeModelsCache(text)),
  };
  return {
    vault,
    cacheStore,
    favoritesStore: desktopFavorites(deps.favorites),
    discoveryProbe: {
      probeModels: async (input) => {
        let resolved: ProbeTargetResult;
        try {
          resolved = await resolveProbeTarget(deps, input);
        } catch (error) {
          return configFailure(`无法解析探测目标：${errorText(error)}`);
        }
        if (!resolved.ok) return resolved.result;
        return runProbe(deps.gateway, resolved.target, now, log);
      },
    },
    now,
    logConnection: log,
  };
}
