// 工作台通往模型来源切片的过渡适配器：把现有桌面/测试 SettingsPorts 暴露为 ModelSourcesPort。
// 这里不缓存任何设置或凭据；每次调用都读取调用刻的端口实现，供设置迁移阶段保持现有界面测试同形。
import { errorText } from "../../core/errors";
import { ERROR_CATEGORY_LABELS, GatewayError, listModels, type FetchLike, type GatewayConfig } from "../../core/gateway";
import { DEFAULT_SOURCE_PREFIX, normalizeSourceBaseUrl, redactSourceAddress, validateSourceBaseUrl, type ModelSource } from "../../core/modelSources";
import { parseSettings, type SettingsPorts } from "../../core/settings";
import type {
  DiscoveryProbeInput, DiscoveryProbeResult, FavoritesChange, FavoritesCommitResult,
  ModelSourceCredentialFact, ModelSourcesFavoritesPort, ModelSourcesPort, SettingsCommitRequest,
  SettingsCommitResult,
} from "../../slices/modelSources";
import type { FavoritesUiStateStore } from "../uiStateCoordinator";

async function credentialFact(ports: SettingsPorts, prefix: string): Promise<ModelSourceCredentialFact> {
  let configured = false;
  try {
    configured = Boolean(ports.hasApiKey && await ports.hasApiKey(prefix));
  } catch {
    configured = false;
  }
  if (!configured) return { configured: false, revision: "" };
  try {
    const revision = ports.credentialRevision ? await ports.credentialRevision(prefix) : "";
    return { configured: true, revision: revision || "" };
  } catch {
    return { configured: true, revision: "" };
  }
}

async function commitSettings(ports: SettingsPorts, request: SettingsCommitRequest): Promise<SettingsCommitResult> {
  if (!ports.applySourceSettings) throw new Error("当前桌面壳不支持原子保存设置与密钥，请更新桌面端后重试");
  const result = await ports.applySourceSettings({
    writeSettings: request.writeSettings,
    settingsText: request.settingsText,
    changes: [...request.changes],
    prefixes: [...request.prefixes],
  });
  return { settingsWritten: result.settingsWritten, configured: result.configured, revisions: result.revisions ?? {} };
}

function coordinatorFavorites(favorites: FavoritesUiStateStore | undefined): ModelSourcesFavoritesPort {
  if (!favorites) {
    return {
      readFavorites: async () => ({ favorites: [], readFailed: false }),
      commitFavorites: async (change: FavoritesChange): Promise<FavoritesCommitResult> =>
        ({ ok: true, favorites: change.kind === "write-list" ? [...change.favorites] : [] }),
    };
  }
  return {
    readFavorites: async () => {
      const result = await favorites.read();
      return { favorites: [...result.favorites], readFailed: result.readFailed };
    },
    commitFavorites: async (change) => {
      const result = change.kind === "write-list"
        ? await favorites.write(change.favorites)
        : await favorites.toggleMany(change.modelIds);
      return result.ok
        ? { ok: true, favorites: [...result.favorites] }
        : { ok: false, reason: result.reason, favorites: [...result.favorites], message: errorText(result.error) };
    },
  };
}

function configFailure(message: string): DiscoveryProbeResult {
  return { ok: false, category: "config", statusCode: null, message };
}

async function storedSource(
  ports: SettingsPorts,
  prefix: string,
  committedSettingsText: () => string | null | undefined,
): Promise<{ source: ModelSource } | { failure: DiscoveryProbeResult }> {
  let text: string | null;
  try {
    const committed = committedSettingsText();
    text = committed === undefined ? await ports.readSettings() : committed;
  } catch (error) {
    return { failure: configFailure(`无法读取模型来源设置：${errorText(error)}`) };
  }
  let sources: readonly ModelSource[];
  if (text === null) {
    const baseUrl = normalizeSourceBaseUrl(await ports.defaultBaseUrl());
    sources = [{ prefix: DEFAULT_SOURCE_PREFIX, base_url: baseUrl, protocol: "openai-compatible", enabled: true }];
  } else {
    const loaded = parseSettings(text);
    if (loaded.kind !== "ok") return { failure: configFailure("设置文件不可用，无法用已存凭据探测") };
    sources = loaded.settings.model_sources;
  }
  const source = sources.find((item) => item.prefix === prefix);
  return source ? { source } : { failure: configFailure(`模型来源 ${prefix} 未配置`) };
}

function probeFetch(ports: SettingsPorts, prefix: string, baseUrl: string, draftApiKey?: string): FetchLike {
  return (url, init) => ports.fetch(url, {
    ...init,
    source: {
      prefix,
      baseUrl,
      ...(draftApiKey ? { draftApiKey } : {}),
    },
  });
}

async function runProbe(ports: SettingsPorts, prefix: string, baseUrl: string, draftApiKey?: string): Promise<DiscoveryProbeResult> {
  try {
    const config: GatewayConfig = {
      baseUrl, apiKey: draftApiKey ?? "", fetch: probeFetch(ports, prefix, baseUrl, draftApiKey), managedCredential: true,
    };
    const ids = await listModels(config);
    ports.log("connection", { stage: "list_models", ok: true, source: prefix, models: ids.length });
    return { ok: true, ids, fetchedAt: ports.now().toISOString() };
  } catch (error) {
    const gateway = error instanceof GatewayError ? error : null;
    const redacted = redactSourceAddress(gateway?.message ?? errorText(error), baseUrl);
    ports.log("connection", {
      stage: "list_models", ok: false, source: prefix, category: gateway?.category ?? "unknown",
      status_code: gateway?.status, message: redacted,
    });
    const message = gateway ? `${ERROR_CATEGORY_LABELS[gateway.category]}：${redacted}` : redacted;
    return { ok: false, category: gateway?.category ?? "unknown", statusCode: gateway?.status ?? null, message: message || "连接测试失败" };
  }
}

async function probeModels(
  ports: SettingsPorts,
  input: DiscoveryProbeInput,
  committedSettingsText: () => string | null | undefined,
): Promise<DiscoveryProbeResult> {
  if (input.kind === "stored-credential") {
    const resolved = await storedSource(ports, input.prefix, committedSettingsText);
    if ("failure" in resolved) return resolved.failure;
    return runProbe(ports, input.prefix, normalizeSourceBaseUrl(resolved.source.base_url));
  }
  const draftKey = input.draftApiKey.trim();
  if (!draftKey) return configFailure("草稿密钥不能为空");
  const invalid = validateSourceBaseUrl(input.baseUrl);
  if (invalid) return configFailure(invalid);
  return runProbe(ports, input.prefix, normalizeSourceBaseUrl(input.baseUrl), draftKey);
}

export function modelSourcesPortFromSettings(ports: SettingsPorts, favorites?: FavoritesUiStateStore): ModelSourcesPort {
  let committedSettingsText: string | null | undefined;
  return {
    vault: {
      readSettings: () => ports.readSettings(),
      defaultTeamGatewayBaseUrl: () => ports.defaultBaseUrl(),
      credentialFacts: async (prefixes) => {
        const facts: Record<string, ModelSourceCredentialFact> = {};
        for (const prefix of new Set(prefixes)) facts[prefix] = await credentialFact(ports, prefix);
        return facts;
      },
      commit: async (request) => {
        const result = await commitSettings(ports, request);
        if (result.settingsWritten) committedSettingsText = request.settingsText;
        return result;
      },
    },
    cacheStore: {
      readModelsCache: () => ports.readModelsCache(),
      writeModelsCache: (text) => ports.writeModelsCache(text),
    },
    favoritesStore: coordinatorFavorites(favorites),
    discoveryProbe: { probeModels: (input) => probeModels(ports, input, () => committedSettingsText) },
    now: () => ports.now(),
    logConnection: (fields) => ports.log("connection", fields),
  };
}
