// 模型来源切片的内存同形测试适配器：独立于桌面壳替身，在私有闭包内真实保管按来源隔离的密钥与不透明修订。
// 内部完整镜像：两阶段事务失败全量回滚、坏设置文件写保护、收藏初读/写盘故障恢复与探测凭据分支，并支持故障注入。
import { ERROR_CATEGORY_LABELS } from "../../../core/gateway";
import { normalizeFavoriteModels, toggleFavoriteModel } from "../../../core/modelFavorites";
import { normalizeSourceBaseUrl, redactSourceAddress, validateSourceBaseUrl, validateSourcePrefix } from "../../../core/modelSources";
import { parseSettings, parseSettingsForWrite, DEFAULT_SETTINGS, type Settings } from "../../../core/settings";
import { sha256Hex } from "../../../core/sha256";
import { parseUiState, serializeUiState, type UiState } from "../../../core/uiState";
import type {
  DiscoveryProbeInput, DiscoveryProbeResult, FavoritesChange, FavoritesCommitResult, FavoritesSnapshot,
  ModelSourceCredentialChange, ModelSourceCredentialFact, ModelSourcesPort, SettingsCommitRequest, SettingsCommitResult,
} from "..";

export type FakeCommitFault = "credentials-write" | "settings-write";

export type FakeProbeOutcome =
  | { readonly ok: true; readonly ids: readonly string[] }
  | { readonly ok: false; readonly category: string; readonly status: number | null; readonly message: string };

export interface FakeProbeObservation {
  readonly prefix: string;
  readonly baseUrl: string;
  readonly credential: "stored" | "draft";
}

export interface FakeModelSourcesOptions {
  readonly settingsText?: string | null;
  readonly cacheText?: string | null;
  readonly uiStateText?: string | null;
  /** 预置已配置凭据的来源前缀（仅测试初始化；密钥仍只留在闭包内）。 */
  readonly configuredSources?: readonly string[];
  readonly now?: () => Date;
  readonly defaultTeamGatewayBaseUrl?: string;
  readonly logConnection?: (fields: Record<string, unknown>) => void;
}

/** 共享端口契约测试用的测试钩子：故障注入、种子数据与原始落盘文本只对测试可见。 */
export interface ModelSourcesTestHarness {
  readonly port: ModelSourcesPort;
  failNextCommit(fault: FakeCommitFault): void;
  failNextSettingsRead(): void;
  failNextCacheRead(): void;
  failNextCacheWrite(): void;
  failNextUiRead(): void;
  failNextUiWrite(): void;
  seedSettings(text: string | null): void;
  seedCache(text: string | null): void;
  seedUiState(text: string | null): void;
  settingsText(): string | null;
  cacheText(): string | null;
  uiStateText(): string | null;
  queueProbe(outcome: FakeProbeOutcome): void;
  probeLog(): readonly FakeProbeObservation[];
  logEntries(): readonly Record<string, unknown>[];
}

interface CredentialEntry {
  readonly key: string;
  readonly revision: string;
  readonly seq: number;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function withFavorites(state: UiState, favorites: readonly string[]): UiState {
  const next: UiState = { ...state };
  if (favorites.length > 0) next.favorite_models = [...favorites];
  else delete next.favorite_models;
  return next;
}

export function createFakeModelSourcesPort(options: FakeModelSourcesOptions = {}): ModelSourcesTestHarness {
  let settingsText = options.settingsText ?? null;
  let cacheText = options.cacheText ?? null;
  let uiStateText = options.uiStateText ?? null;
  const credentials = new Map<string, CredentialEntry>();
  let revisionSeq = 0;

  let faultCommit: FakeCommitFault | null = null;
  let faultSettingsRead = false;
  let faultCacheRead = false;
  let faultCacheWrite = false;
  let faultUiRead = false;
  let faultUiWrite = false;
  let commitTail: Promise<void> = Promise.resolve();

  const now = options.now ?? (() => new Date());
  const probeQueue: FakeProbeOutcome[] = [];
  const observations: FakeProbeObservation[] = [];
  const logs: Record<string, unknown>[] = [];
  const record = (fields: Record<string, unknown>): void => {
    logs.push(fields);
    options.logConnection?.(fields);
  };

  // ---- 收藏：与桌面 UiStateCoordinator 同一状态机（未装载时先重读磁盘，写失败保留乐观值） ----
  let uiState: UiState = parseUiState(null);
  let uiLoaded = false;
  let uiLastError = "读取界面偏好失败";

  function currentFavorites(): string[] {
    return normalizeFavoriteModels(uiState.favorite_models);
  }

  async function ensureUiLoaded(): Promise<boolean> {
    if (uiLoaded) return true;
    if (faultUiRead) {
      faultUiRead = false;
      uiLastError = "读取界面偏好失败（注入）";
      return false;
    }
    uiState = parseUiState(uiStateText);
    uiLoaded = true;
    return true;
  }

  async function persistUiState(): Promise<void> {
    if (faultUiWrite) {
      faultUiWrite = false;
      throw new Error("写入界面偏好失败（注入）");
    }
    uiStateText = serializeUiState(uiState);
  }

  async function commitFavoriteList(next: readonly string[]): Promise<FavoritesCommitResult> {
    uiState = withFavorites(uiState, normalizeFavoriteModels(next));
    try {
      await persistUiState();
    } catch (error) {
      return { ok: false, reason: "write", favorites: currentFavorites(), message: errorMessage(error) };
    }
    return { ok: true, favorites: currentFavorites() };
  }

  function favoritesReadFailure(): FavoritesCommitResult {
    return { ok: false, reason: "read", favorites: currentFavorites(), message: uiLastError };
  }

  async function readFavorites(): Promise<FavoritesSnapshot> {
    const ok = await ensureUiLoaded();
    return { favorites: currentFavorites(), readFailed: !ok };
  }

  async function commitFavorites(change: FavoritesChange): Promise<FavoritesCommitResult> {
    if (!(await ensureUiLoaded())) return favoritesReadFailure();
    if (change.kind === "write-list") return commitFavoriteList(change.favorites);
    let next = currentFavorites();
    for (const modelId of change.modelIds) next = toggleFavoriteModel(next, modelId);
    return commitFavoriteList(next);
  }

  // ---- 设置与凭据事务：私密密钥只在闭包内，对外只有配置态与修订 ----
  async function readSettings(): Promise<string | null> {
    if (faultSettingsRead) {
      faultSettingsRead = false;
      throw new Error("读取设置失败（注入）");
    }
    return settingsText;
  }

  function credentialFact(prefix: string): ModelSourceCredentialFact {
    const entry = credentials.get(prefix);
    return entry && entry.key ? { configured: true, revision: entry.revision } : { configured: false, revision: "" };
  }

  async function credentialFacts(prefixes: readonly string[]): Promise<Record<string, ModelSourceCredentialFact>> {
    await seedTail;
    const facts: Record<string, ModelSourceCredentialFact> = {};
    for (const prefix of new Set(prefixes)) facts[prefix] = credentialFact(prefix);
    return facts;
  }

  function normalizeChanges(changes: readonly ModelSourceCredentialChange[]): ModelSourceCredentialChange[] {
    const order: string[] = [];
    const byPrefix = new Map<string, ModelSourceCredentialChange>();
    for (const change of changes) {
      const prefixError = validateSourcePrefix(change.prefix);
      if (prefixError) throw new Error(prefixError);
      const action: string = change.action;
      if (change.action === "replace") {
        if (!change.key.trim()) continue;
      } else if (action !== "delete") {
        throw new Error(`未知的来源密钥操作：${action}`);
      }
      if (!byPrefix.has(change.prefix)) order.push(change.prefix);
      byPrefix.set(change.prefix, change);
    }
    return order.map((prefix) => byPrefix.get(prefix) as ModelSourceCredentialChange);
  }

  function validateIncomingSettings(text: string): Settings {
    const parsed = parseSettingsForWrite(text);
    if (parsed.kind === "ok") return parsed.settings;
    if (parsed.kind === "corrupt") throw new Error(`设置内容无效：${parsed.reason}`);
    if (parsed.kind === "newer") throw new Error(`设置版本 ${parsed.version} 不受支持`);
    throw new Error("设置内容无法读取");
  }

  function assertWritableExistingSettings(): void {
    if (settingsText === null) return;
    const existing = parseSettings(settingsText);
    if (existing.kind === "ok") return;
    if (existing.kind === "newer") throw new Error(`现有设置由更新版本 ${existing.version} 创建，当前版本不能覆盖`);
    throw new Error("现有设置文件无效，已保留原文件");
  }

  function requestedPrefixes(explicit: readonly string[], settings: Settings | null): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const prefix of explicit) {
      const error = validateSourcePrefix(prefix);
      if (error) throw new Error(error);
      if (!seen.has(prefix)) {
        seen.add(prefix);
        out.push(prefix);
      }
    }
    if (settings) {
      for (const source of settings.model_sources) {
        if (seen.has(source.prefix)) continue;
        seen.add(source.prefix);
        out.push(source.prefix);
      }
    }
    return out;
  }

  async function applyCredentialChange(change: ModelSourceCredentialChange): Promise<void> {
    if (change.action === "delete") {
      credentials.delete(change.prefix);
      return;
    }
    const seq = ++revisionSeq;
    const revision = await sha256Hex(new TextEncoder().encode(`${change.prefix}\u0000${change.key}\u0000${seq}`));
    credentials.set(change.prefix, { key: change.key, revision, seq });
  }

  async function commitUnlocked(request: SettingsCommitRequest): Promise<SettingsCommitResult> {
    const changes = normalizeChanges(request.changes);
    let nextSettings: string | null = null;
    let committed: Settings | null = null;
    if (request.writeSettings) {
      committed = validateIncomingSettings(request.settingsText);
      assertWritableExistingSettings();
      nextSettings = request.settingsText;
    }
    const prefixes = requestedPrefixes(request.prefixes, committed);
    const fault = faultCommit;
    faultCommit = null;
    const beforeCredentials = new Map(credentials);
    const beforeSettings = settingsText;
    try {
      if (fault === "credentials-write") throw new Error("注入故障：保存来源凭据失败");
      for (const change of changes) await applyCredentialChange(change);
      if (nextSettings !== null) {
        if (fault === "settings-write") throw new Error("注入故障：保存设置文件失败");
        settingsText = nextSettings;
      }
    } catch (error) {
      credentials.clear();
      for (const [prefix, entry] of beforeCredentials) credentials.set(prefix, entry);
      settingsText = beforeSettings;
      throw error;
    }
    const configured: Record<string, boolean> = {};
    const revisions: Record<string, string> = {};
    for (const prefix of prefixes) {
      const fact = credentialFact(prefix);
      configured[prefix] = fact.configured;
      revisions[prefix] = fact.revision;
    }
    return { settingsWritten: request.writeSettings, configured, revisions };
  }

  function commit(request: SettingsCommitRequest): Promise<SettingsCommitResult> {
    const previous = commitTail;
    const run = seedTail.then(() => previous).then(() => commitUnlocked(request));
    commitTail = run.then(() => undefined, () => undefined);
    return run;
  }

  // ---- 缓存读写：只搬运原文，分桶隔离由核心纯函数负责 ----
  async function readModelsCache(): Promise<string | null> {
    if (faultCacheRead) {
      faultCacheRead = false;
      throw new Error("读取模型缓存失败（注入）");
    }
    return cacheText;
  }

  async function writeModelsCache(text: string): Promise<void> {
    if (faultCacheWrite) {
      faultCacheWrite = false;
      throw new Error("写入模型缓存失败（注入）");
    }
    cacheText = text;
  }

  // ---- 发现探测：内部核验密钥与修订，草稿密钥只用于当次模拟请求 ----
  function probeFailure(category: string, statusCode: number | null, message: string, baseUrl: string): Extract<DiscoveryProbeResult, { readonly ok: false }> {
    const redacted = redactSourceAddress(message, baseUrl);
    const label = (ERROR_CATEGORY_LABELS as Record<string, string>)[category];
    return { ok: false, category, statusCode, message: label ? `${label}：${redacted}` : redacted };
  }

  async function verifiedStoredCredential(prefix: string): Promise<CredentialEntry | null> {
    await seedTail;
    const entry = credentials.get(prefix);
    if (!entry || !entry.key) return null;
    const expected = await sha256Hex(new TextEncoder().encode(`${prefix}\u0000${entry.key}\u0000${entry.seq}`));
    return expected === entry.revision ? entry : null;
  }

  async function storedProbeTarget(prefix: string): Promise<{ target: { prefix: string; baseUrl: string } } | { failure: DiscoveryProbeResult }> {
    let text: string | null;
    try {
      text = await readSettings();
    } catch (error) {
      return { failure: probeFailure("config", null, `无法读取模型来源设置：${errorMessage(error)}`, "") };
    }
    const loaded = parseSettings(text);
    if (loaded.kind !== "ok") return { failure: probeFailure("config", null, "设置文件不可用，无法用已存凭据探测", "") };
    const source = loaded.settings.model_sources.find((item) => item.prefix === prefix);
    if (!source) return { failure: probeFailure("config", null, `模型来源 ${prefix} 未配置`, "") };
    if (!(await verifiedStoredCredential(prefix))) {
      return { failure: probeFailure("auth", null, `模型来源 ${prefix} 未配置可用的 API 密钥`, "") };
    }
    return { target: { prefix, baseUrl: normalizeSourceBaseUrl(source.base_url) } };
  }

  async function probeModels(input: DiscoveryProbeInput): Promise<DiscoveryProbeResult> {
    let prefix: string;
    let baseUrl: string;
    let credential: "stored" | "draft";
    if (input.kind === "draft-key") {
      if (!input.draftApiKey.trim()) return { ok: false, category: "config", statusCode: null, message: "草稿密钥不能为空" };
      const invalid = validateSourceBaseUrl(input.baseUrl);
      if (invalid) return { ok: false, category: "config", statusCode: null, message: invalid };
      prefix = input.prefix;
      baseUrl = normalizeSourceBaseUrl(input.baseUrl);
      credential = "draft";
    } else {
      const resolved = await storedProbeTarget(input.prefix);
      if ("failure" in resolved) return resolved.failure;
      prefix = resolved.target.prefix;
      baseUrl = resolved.target.baseUrl;
      credential = "stored";
    }
    observations.push({ prefix, baseUrl, credential });
    const outcome = probeQueue.shift() ?? { ok: true, ids: [] as string[] };
    if (!outcome.ok) {
      const failure = probeFailure(outcome.category, outcome.status, outcome.message, baseUrl);
      record({ stage: "list_models", ok: false, source: prefix, category: outcome.category, status_code: outcome.status ?? undefined, message: failure.message });
      return failure;
    }
    const ids = [...outcome.ids];
    record({ stage: "list_models", ok: true, source: prefix, models: ids.length });
    return { ok: true, ids, fetchedAt: now().toISOString() };
  }

  // 预置已配置来源在初始化微任务里写入闭包凭据；读取凭据事实、提交与探测前均等待它落定。
  const seedTail: Promise<void> = (async () => {
    for (const prefix of options.configuredSources ?? []) {
      await applyCredentialChange({ prefix, action: "replace", key: `sk-${prefix}` });
    }
  })();

  const port: ModelSourcesPort = {
    vault: {
      readSettings,
      defaultTeamGatewayBaseUrl: () => Promise.resolve(options.defaultTeamGatewayBaseUrl ?? DEFAULT_SETTINGS.base_url),
      credentialFacts,
      commit,
    },
    cacheStore: { readModelsCache, writeModelsCache },
    favoritesStore: { readFavorites, commitFavorites },
    discoveryProbe: { probeModels },
    now,
    logConnection: record,
  };

  return {
    port,
    failNextCommit: (fault) => { faultCommit = fault; },
    failNextSettingsRead: () => { faultSettingsRead = true; },
    failNextCacheRead: () => { faultCacheRead = true; },
    failNextCacheWrite: () => { faultCacheWrite = true; },
    failNextUiRead: () => { faultUiRead = true; },
    failNextUiWrite: () => { faultUiWrite = true; },
    seedSettings: (text) => { settingsText = text; },
    seedCache: (text) => { cacheText = text; },
    seedUiState: (text) => { uiStateText = text; },
    settingsText: () => settingsText,
    cacheText: () => cacheText,
    uiStateText: () => uiStateText,
    queueProbe: (outcome) => { probeQueue.push(outcome); },
    probeLog: () => observations,
    logEntries: () => logs,
  };
}
