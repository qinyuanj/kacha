// 模型来源切片的无头控制器：设置载入与保护、两阶段提交、独立清钥、主题持久化、刷新纪元与串行缓存写盘。
// 工作台只通过这个控制器读取同步已提交快照与待冻结来源目标，不再手工拼装投影、凭据修订或运行字段。
import { errorText } from "../../core/errors";
import { normalizeFavoriteModels, toggleFavoriteModel } from "../../core/modelFavorites";
import {
  canonicalSourceModel,
  DEFAULT_SOURCE_PREFIX,
  isSourceEnabled,
  normalizeSourceBaseUrl,
  ownRecordValue,
  resumeNeedsSourceKey,
  type ModelSource,
  type SourceRouteRemote,
} from "../../core/modelSources";
import {
  DEFAULT_SETTINGS,
  discoveryFromSourceCache,
  emptyModelsCaches,
  mayOverwriteSettings,
  modelsCacheFor,
  parseModelsCaches,
  parseSettings,
  parseSettingsForWrite,
  removeSourceCache,
  serializeModelsCaches,
  serializeSettings,
  validateModelSources,
  withSourceCache,
  type Discovery,
  type LoadedSettings,
  type ModelsCacheBook,
  type Settings,
  type SourceKeyChange,
  type SourceModelsCache,
  type SourceState,
} from "../../core/settings";
import type { ThemeChoice } from "../../core/theme";
import type { DiscoveryProbeInput, DiscoveryProbeResult, FavoritesCommitResult, FavoritesSnapshot, ModelSourceCredentialFact, ModelSourcesPort } from "./index";

export type ConnectionResult =
  | { ok: true; count: number; discoveredIds?: string[] }
  | { ok: false; message: string };

export type FavoritesToggleResult =
  | { ok: true }
  | { ok: false; reason: "read" | "write"; message: string };

export interface ModelSourcesRunTarget {
  baseUrl: string;
  apiKey: string;
  sources: ModelSource[];
  sourceKeys: Record<string, boolean>;
  sourceCredentials: Record<string, string>;
  sourceStates: Record<string, SourceState>;
}

export interface ModelSourcesSnapshot {
  loaded: boolean;
  file: LoadedSettings["kind"];
  fileProblem: string | null;
  settings: Settings;
  sources: SourceState[];
  cache: ModelsCacheBook;
  sourcesByPrefix: Record<string, SourceState>;
  builtinDiscovery: Discovery;
  anyApiKeyConfigured: boolean;
  runTarget: ModelSourcesRunTarget;
  /** 模型收藏的当前乐观状态：已确认收藏折叠上尚未落盘的切换。 */
  favorites: readonly string[];
  /** 界面状态初读失败且尚未在收藏提交中恢复时为 true。 */
  favoritesReadFailed: boolean;
}

export function settingsFileProblem(kind: LoadedSettings["kind"], _version?: number, reason?: string): string | null {
  if (kind === "ok") return null;
  if (kind === "newer") return "设置文件由更新版本创建，当前版本无法读取，本次使用默认设置且不会覆盖原文件";
  if (kind === "corrupt") return `设置文件无法解析（${reason ?? "未知原因"}），已保留原文件且不会覆盖；本次暂用默认设置，请修复或备份原文件后重启`;
  return "无法读取设置文件，已保留原文件且不会覆盖；本次暂用默认设置，请检查文件权限后重启重试";
}

export function fileProblemOf(loaded: LoadedSettings): string | null {
  if (loaded.kind === "corrupt") return settingsFileProblem("corrupt", undefined, loaded.reason);
  return settingsFileProblem(loaded.kind, loaded.kind === "newer" ? loaded.version : undefined);
}

export function connectionResultOf(
  result: { ok: true; cache: SourceModelsCache } | { ok: true; ids: readonly string[] } | { ok: false; message: string | null },
): ConnectionResult {
  if (result.ok) {
    const count = "ids" in result ? result.ids.length : result.cache.model_ids.length;
    return { ok: true, count };
  }
  return { ok: false, message: result.message ?? "连接测试失败" };
}

/** 保存成功后只更新受影响来源的状态；其它来源的 discovery / keyConfigured 保持不变。 */
export function mergeSavedSources(
  current: readonly SourceState[],
  next: Settings,
  configured: Readonly<Record<string, boolean>>,
  clearedPrefixes: readonly string[],
  revisions?: Readonly<Record<string, string>>,
): SourceState[] {
  const old = new Map(current.map((state) => [state.source.prefix, state]));
  const cleared = new Set(clearedPrefixes);
  return next.model_sources.map((source) => {
    const previous = old.get(source.prefix);
    const sameUrl = previous !== undefined && normalizeSourceBaseUrl(previous.source.base_url) === normalizeSourceBaseUrl(source.base_url);
    const keyConfigured = ownRecordValue(configured, source.prefix) ?? previous?.keyConfigured ?? false;
    const reset = !previous || !sameUrl || cleared.has(source.prefix) || previous.keyConfigured !== keyConfigured;
    const savedRevision = revisions === undefined ? undefined : ownRecordValue(revisions, source.prefix);
    const credentialRevision = savedRevision
      ?? (previous && !cleared.has(source.prefix) && keyConfigured ? previous.credentialRevision ?? "" : "");
    return { source, keyConfigured, credentialRevision, discovery: reset ? { source: "none" } : previous.discovery };
  });
}

/** 删除来源时只清其缓存桶；修改地址或密钥的来源桶也清掉，不触碰其它来源。 */
export function cacheAfterSave(current: ModelsCacheBook, next: Settings, clearedPrefixes: readonly string[]): ModelsCacheBook {
  let cache = current;
  const prefixes = new Set(next.model_sources.map((source) => source.prefix));
  for (const prefix of Object.keys(cache.sources)) {
    if (!prefixes.has(prefix) || clearedPrefixes.includes(prefix)) cache = removeSourceCache(cache, prefix);
  }
  for (const source of next.model_sources) {
    const old = ownRecordValue(cache.sources, source.prefix);
    if (old && normalizeSourceBaseUrl(old.base_url) !== normalizeSourceBaseUrl(source.base_url)) cache = removeSourceCache(cache, source.prefix);
  }
  return cache;
}

function cloneSourceState(state: SourceState): SourceState {
  return {
    source: { ...state.source },
    keyConfigured: state.keyConfigured,
    ...(state.credentialRevision !== undefined ? { credentialRevision: state.credentialRevision } : {}),
    discovery: state.discovery.source === "none" ? { ...state.discovery } : { ...state.discovery, ids: [...state.discovery.ids] },
  };
}

function recoveredCredentialRevision(state: SourceState, facts: Readonly<Record<string, ModelSourceCredentialFact>>): string {
  if (!state.keyConfigured || state.credentialRevision) return "";
  const fact = ownRecordValue(facts, state.source.prefix);
  return fact?.configured && fact.revision ? fact.revision : "";
}

function buildRunTarget(settings: Settings, sources: readonly SourceState[]): ModelSourcesRunTarget {
  return {
    baseUrl: settings.base_url,
    apiKey: "",
    sources: settings.model_sources.map((source) => ({ ...source })),
    sourceKeys: Object.fromEntries(sources.map((state) => [state.source.prefix, state.keyConfigured])),
    sourceCredentials: Object.fromEntries(sources.map((state) => [state.source.prefix, state.credentialRevision ?? ""])),
    sourceStates: Object.fromEntries(sources.map((state) => [state.source.prefix, cloneSourceState(state)])),
  };
}

function buildSnapshot(
  loaded: boolean,
  file: LoadedSettings["kind"],
  fileProblem: string | null,
  settings: Settings,
  sources: SourceState[],
  cache: ModelsCacheBook,
  favorites: readonly string[],
  favoritesReadFailed: boolean,
): ModelSourcesSnapshot {
  return {
    loaded,
    file,
    fileProblem,
    settings,
    sources,
    cache,
    sourcesByPrefix: Object.fromEntries(sources.map((state) => [state.source.prefix, state])),
    builtinDiscovery: sources.find((state) => state.source.prefix === DEFAULT_SOURCE_PREFIX)?.discovery ?? { source: "none" },
    anyApiKeyConfigured: sources.some((state) => state.keyConfigured),
    runTarget: buildRunTarget(settings, sources),
    favorites: [...favorites],
    favoritesReadFailed,
  };
}

export function initialModelSourcesSnapshot(): ModelSourcesSnapshot {
  const sources: SourceState[] = DEFAULT_SETTINGS.model_sources.map((source) => ({
    source, keyConfigured: false, credentialRevision: "", discovery: { source: "none" },
  }));
  return buildSnapshot(false, "ok", null, DEFAULT_SETTINGS, sources, emptyModelsCaches(), [], false);
}

function sameFavoriteModels(a: readonly string[], b: readonly string[]): boolean {
  return a === b || (a.length === b.length && a.every((id, index) => id === b[index]));
}

function sameSourceState(stateSource: ModelSource, source: ModelSource): boolean {
  return stateSource.prefix === source.prefix
    && normalizeSourceBaseUrl(stateSource.base_url) === normalizeSourceBaseUrl(source.base_url)
    && stateSource.protocol === source.protocol
    && isSourceEnabled(stateSource) === isSourceEnabled(source);
}

function affectedPrefixes(current: ModelSourcesSnapshot, applied: Settings, changes: readonly SourceKeyChange[]): string[] {
  const affected = new Set<string>(changes.map((change) => change.prefix));
  const oldUrls = new Map(current.sources.map((state) => [state.source.prefix, state.source.base_url]));
  for (const source of applied.model_sources) {
    const before = oldUrls.get(source.prefix);
    if (before !== undefined && normalizeSourceBaseUrl(before) !== normalizeSourceBaseUrl(source.base_url)) affected.add(source.prefix);
  }
  return [...affected];
}

function changedFlagPrefixes(current: ModelSourcesSnapshot, applied: Settings, pick: (source: ModelSource) => boolean | string): string[] {
  const before = new Map(current.sources.map((state) => [state.source.prefix, state.source]));
  const changed: string[] = [];
  for (const source of applied.model_sources) {
    const previous = before.get(source.prefix);
    if (previous && pick(previous) !== pick(source)) changed.push(source.prefix);
  }
  return changed;
}

function refreshableSources(applied: Settings, sourceStates: readonly SourceState[], affected: ReadonlySet<string>): ModelSource[] {
  const out: ModelSource[] = [];
  for (const source of applied.model_sources) {
    if (!affected.has(source.prefix) || !isSourceEnabled(source)) continue;
    const configured = sourceStates.find((state) => state.source.prefix === source.prefix)?.keyConfigured;
    if (configured) out.push(source);
  }
  return out;
}

export class ModelSourcesController {
  private state: ModelSourcesSnapshot = initialModelSourcesSnapshot();
  private currentCache: ModelsCacheBook = emptyModelsCaches();
  private readonly epochs = new Map<string, number>();
  private readonly listeners = new Set<() => void>();
  private cacheWriteChain: Promise<void> = Promise.resolve();
  private favoritesConfirmed: string[] = [];
  private pendingFavoriteToggles: string[] = [];
  private favoritesLoaded = false;
  private favoritesReadFailed = false;
  private favoriteChain: Promise<unknown> = Promise.resolve();
  private favoritesReload: Promise<void> | null = null;
  private loadPromise: Promise<void> | null = null;
  private loadedOnce = false;
  private credentialReload: Promise<void> | null = null;

  constructor(private readonly port: ModelSourcesPort) {}

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  getSnapshot = (): ModelSourcesSnapshot => this.state;

  currentState = (): ModelSourcesSnapshot => this.state;

  start = (): Promise<void> => {
    if (this.loadPromise) return this.loadPromise;
    if (this.loadedOnce) return Promise.resolve();
    this.loadPromise = this.loadInitial().finally(() => {
      this.loadedOnce = true;
      this.loadPromise = null;
    });
    return this.loadPromise;
  };

  private publish(next: ModelSourcesSnapshot): void {
    // 收藏内容未变时复用原数组身份：每次发布都换新数组会让模型选择器误判重排并滚动走已聚焦的星标。
    this.state = sameFavoriteModels(next.favorites, this.state.favorites)
      ? { ...next, favorites: this.state.favorites }
      : next;
    for (const listener of [...this.listeners]) listener();
  }

  /**
   * 重新读取已配置来源缺失的凭据修订：凭据接口恢复后补齐空修订并发布，
   * 由现有续查签名触发重扫。只补缺失修订，不回退已确认的配置态或已发布修订，无变化不发布。
   */
  reloadMissingCredentialRevisions = (): Promise<void> => {
    if (this.credentialReload) return this.credentialReload;
    const reload = this.readMissingCredentialRevisions().finally(() => {
      if (this.credentialReload === reload) this.credentialReload = null;
    });
    this.credentialReload = reload;
    return reload;
  };

  private async readMissingCredentialRevisions(): Promise<void> {
    const missing = this.state.sources
      .filter((state) => state.keyConfigured && !state.credentialRevision)
      .map((state) => state.source.prefix);
    if (missing.length === 0) return;
    try {
      this.publishRecoveredCredentialRevisions(await this.port.vault.credentialFacts(missing));
    } catch {
      // 凭据接口仍不可用时保持缺失修订，等下一次续查扫描或显式刷新再重试。
    }
  }

  /** 只补齐当前仍缺修订的已配置来源；并发保存/清钥后的快照优先，不复活旧修订。 */
  private publishRecoveredCredentialRevisions(facts: Readonly<Record<string, ModelSourceCredentialFact>>): void {
    const current = this.state;
    let changed = false;
    const sources = current.sources.map((state) => {
      const credentialRevision = recoveredCredentialRevision(state, facts);
      if (!credentialRevision) return state;
      changed = true;
      return { ...state, credentialRevision };
    });
    if (!changed) return;
    this.publish(buildSnapshot(current.loaded, current.file, current.fileProblem, current.settings, sources, current.cache, this.favoritesDisplay(), this.favoritesReadFailed));
  }

  // 模型收藏由切片独占：已确认收藏 + 未落盘切换构成当前乐观列表，切换先改内存再经窄端口落盘。
  private favoritesDisplay(): string[] {
    return this.pendingFavoriteToggles.reduce((current, id) => toggleFavoriteModel(current, id), this.favoritesConfirmed);
  }

  private publishFavorites(): void {
    const current = this.state;
    const favorites = this.favoritesDisplay();
    if (current.favoritesReadFailed === this.favoritesReadFailed && sameFavoriteModels(current.favorites, favorites)) return;
    this.publish(buildSnapshot(
      current.loaded, current.file, current.fileProblem, current.settings, current.sources, current.cache,
      favorites, this.favoritesReadFailed,
    ));
  }

  private async readFavorites(): Promise<void> {
    try {
      const snapshot = await this.port.favoritesStore.readFavorites();
      this.favoritesConfirmed = normalizeFavoriteModels(snapshot.favorites);
      this.pendingFavoriteToggles = [];
      this.favoritesLoaded = !snapshot.readFailed;
      this.favoritesReadFailed = snapshot.readFailed;
    } catch {
      this.favoritesLoaded = false;
      this.favoritesReadFailed = true;
    }
  }

  /**
   * 共享界面状态协调器被其它面（如工作台恢复）成功装载后，重新读取磁盘收藏并校准已确认快照。
   * 只同步已确认收藏，不清空未落盘的排队切换；成功且仍有待落盘切换时继续按完整列表落盘。
   * 初读正常时为空操作，避免重复读取覆盖正在进行的写入。
   */
  reloadFavorites = (): Promise<void> => {
    if (!this.favoritesReadFailed) return Promise.resolve();
    if (this.favoritesReload) return this.favoritesReload;
    const run = this.reloadFavoritesOnce().finally(() => {
      if (this.favoritesReload === run) this.favoritesReload = null;
    });
    this.favoritesReload = run;
    return run;
  };

  private async reloadFavoritesOnce(): Promise<void> {
    let snapshot: FavoritesSnapshot;
    try {
      snapshot = await this.port.favoritesStore.readFavorites();
    } catch {
      this.favoritesReadFailed = true;
      this.publishFavorites();
      return;
    }
    if (snapshot.readFailed) {
      this.favoritesReadFailed = true;
      this.publishFavorites();
      return;
    }
    this.favoritesConfirmed = normalizeFavoriteModels(snapshot.favorites);
    this.favoritesLoaded = true;
    this.favoritesReadFailed = false;
    this.publishFavorites();
    if (this.pendingFavoriteToggles.length > 0) await this.enqueueFavoriteFlush();
  }

  toggleFavorite = (modelId: string): Promise<FavoritesToggleResult> => {
    let id: string;
    try {
      id = canonicalSourceModel(modelId);
    } catch {
      return Promise.resolve({ ok: true });
    }
    this.pendingFavoriteToggles.push(id);
    this.publishFavorites();
    return this.enqueueFavoriteFlush();
  };

  private enqueueFavoriteFlush(): Promise<FavoritesToggleResult> {
    const run = this.favoriteChain.then(() => this.flushFavorites(), () => this.flushFavorites());
    this.favoriteChain = run.then(() => undefined, () => undefined);
    return run;
  }

  private async flushFavorites(): Promise<FavoritesToggleResult> {
    if (this.pendingFavoriteToggles.length === 0) return { ok: true };
    const pending = [...this.pendingFavoriteToggles];
    let result: FavoritesCommitResult;
    try {
      result = await this.port.favoritesStore.commitFavorites(
        this.favoritesLoaded
          ? { kind: "write-list", favorites: this.favoritesDisplay() }
          : { kind: "toggle-merge", modelIds: pending },
      );
    } catch (error) {
      this.publishFavorites();
      return { ok: false, reason: this.favoritesLoaded ? "write" : "read", message: errorText(error) };
    }
    if (!result.ok && result.reason === "read") {
      // 初读失败期间不写盘：保留乐观列表与排队切换，下一次切换或重试再增量合并。
      this.favoritesReadFailed = true;
      this.publishFavorites();
      return { ok: false, reason: "read", message: result.message };
    }
    this.favoritesLoaded = true;
    this.favoritesReadFailed = false;
    this.favoritesConfirmed = normalizeFavoriteModels(result.favorites);
    this.pendingFavoriteToggles = this.pendingFavoriteToggles.slice(pending.length);
    this.publishFavorites();
    if (!result.ok) return { ok: false, reason: "write", message: result.message };
    return { ok: true };
  }

  private nextEpoch(prefix: string): number {
    const next = (this.epochs.get(prefix) ?? 0) + 1;
    this.epochs.set(prefix, next);
    return next;
  }

  private invalidateEpochs(prefixes: readonly string[]): void {
    for (const prefix of prefixes) this.nextEpoch(prefix);
  }

  private isRefreshCurrent(source: ModelSource, epoch: number): boolean {
    return this.epochs.get(source.prefix) === epoch
      && this.state.sources.some((state) => sameSourceState(state.source, source));
  }

  private async readLoadedSettings(): Promise<LoadedSettings> {
    try {
      const text = await this.port.vault.readSettings();
      const loaded = parseSettings(text);
      if (text !== null) return loaded;
      const baseUrl = normalizeSourceBaseUrl(await this.port.vault.defaultTeamGatewayBaseUrl());
      return {
        ...loaded,
        settings: {
          ...loaded.settings,
          base_url: baseUrl,
          model_sources: [{ prefix: DEFAULT_SOURCE_PREFIX, base_url: baseUrl, protocol: "openai-compatible", enabled: true }],
        },
      };
    } catch {
      return { kind: "unreadable", settings: DEFAULT_SETTINGS };
    }
  }

  private async loadInitial(): Promise<void> {
    const file = await this.readLoadedSettings();
    const cache = parseModelsCaches(await this.port.cacheStore.readModelsCache().catch(() => null));
    let facts: Readonly<Record<string, ModelSourceCredentialFact>> = {};
    try {
      facts = await this.port.vault.credentialFacts(file.settings.model_sources.map((source) => source.prefix));
    } catch {
      facts = {};
    }
    const sources: SourceState[] = file.settings.model_sources.map((source) => {
      const fact = ownRecordValue(facts, source.prefix) ?? { configured: false, revision: "" };
      return {
        source,
        keyConfigured: fact.configured,
        credentialRevision: fact.configured ? fact.revision : "",
        discovery: discoveryFromSourceCache(modelsCacheFor(cache, source), source),
      };
    });
    this.currentCache = cache;
    await this.readFavorites();
    this.publish(buildSnapshot(true, file.kind, fileProblemOf(file), file.settings, sources, cache, this.favoritesDisplay(), this.favoritesReadFailed));
    for (const state of sources) {
      if (state.keyConfigured && isSourceEnabled(state.source)) void this.refreshFormal(state.source);
    }
  }

  private publishRefreshed(source: ModelSource, discovery: SourceState["discovery"]): void {
    if (!this.state.sources.some((state) => sameSourceState(state.source, source))) return;
    const sources = this.state.sources.map((state) => sameSourceState(state.source, source) ? { ...state, discovery } : state);
    this.publish(buildSnapshot(this.state.loaded, this.state.file, this.state.fileProblem, this.state.settings, sources, this.currentCache, this.favoritesDisplay(), this.favoritesReadFailed));
  }

  private fallbackDiscovery(source: ModelSource): SourceState["discovery"] {
    const exists = this.state.sources.some((state) => sameSourceState(state.source, source));
    if (!exists) return { source: "none", failed: true };
    const cached = discoveryFromSourceCache(modelsCacheFor(this.currentCache, source), source);
    return cached.source === "none" ? { source: "none", failed: true } : cached;
  }

  private enqueueCacheWrite(): Promise<void> {
    const write = this.cacheWriteChain.catch(() => undefined).then(async () => {
      await this.port.cacheStore.writeModelsCache(serializeModelsCaches(this.currentCache)).catch(() => undefined);
    });
    this.cacheWriteChain = write;
    return write;
  }

  private async refreshFormal(sourceInput: ModelSource): Promise<ConnectionResult> {
    const source: ModelSource = { ...sourceInput, base_url: normalizeSourceBaseUrl(sourceInput.base_url) };
    const epoch = this.nextEpoch(source.prefix);
    let probe: DiscoveryProbeResult;
    try {
      probe = await this.port.discoveryProbe.probeModels({ kind: "stored-credential", prefix: source.prefix });
    } catch (error) {
      probe = { ok: false, category: "unknown", statusCode: null, message: errorText(error) };
    }
    if (!this.isRefreshCurrent(source, epoch)) return connectionResultOf(probe);
    if (!probe.ok) {
      this.publishRefreshed(source, this.fallbackDiscovery(source));
      return connectionResultOf({ ok: false, message: probe.message || "连接测试失败" });
    }
    const cache: SourceModelsCache = {
      prefix: source.prefix,
      base_url: source.base_url,
      fetched_at: probe.fetchedAt,
      model_ids: [...probe.ids],
    };
    this.currentCache = withSourceCache(this.currentCache, source, cache);
    await this.enqueueCacheWrite();
    if (!this.isRefreshCurrent(source, epoch)) return connectionResultOf(probe);
    this.publishRefreshed(source, { source: "live", ids: [...probe.ids], fetchedAt: probe.fetchedAt });
    return connectionResultOf(probe);
  }

  refreshSource = async (source: ModelSource): Promise<ConnectionResult> => {
    await this.reloadMissingCredentialRevisions();
    return this.refreshFormal(source);
  };

  private async probePreview(input: DiscoveryProbeInput): Promise<ConnectionResult> {
    let probe: DiscoveryProbeResult;
    try {
      probe = await this.port.discoveryProbe.probeModels(input);
    } catch (error) {
      return { ok: false, message: errorText(error) };
    }
    if (probe.ok) return { ok: true, count: probe.ids.length, discoveredIds: [...probe.ids] };
    return { ok: false, message: probe.message || "连接测试失败" };
  }

  testSource = async (sourceInput: ModelSource, draftApiKey?: string): Promise<ConnectionResult> => {
    const source: ModelSource = { ...sourceInput, base_url: normalizeSourceBaseUrl(sourceInput.base_url) };
    const draft = draftApiKey?.trim() || undefined;
    if (draft) {
      return this.probePreview({ kind: "draft-key", prefix: source.prefix, baseUrl: source.base_url, draftApiKey: draft });
    }
    const existing = this.state.sources.find((state) => state.source.prefix === source.prefix);
    if (!existing) return { ok: false, message: "请先填写 API 密钥" };
    if (normalizeSourceBaseUrl(existing.source.base_url) !== source.base_url) {
      return { ok: false, message: "修改基础地址后请先保存，或填写密钥后再测试连接" };
    }
    if (sameSourceState(existing.source, source)) return this.refreshSource(source);
    return this.probePreview({ kind: "stored-credential", prefix: source.prefix });
  };

  save = async (next: Settings, changes: readonly SourceKeyChange[]): Promise<string | null> => {
    const before = this.state;
    if (!before.loaded) return "保存设置失败：设置尚未加载完成，请稍后重试";
    const validation = validateModelSources(next.model_sources);
    if (validation) return `保存设置失败：${validation}`;
    const writeSettings = mayOverwriteSettings(before.file);
    const settingsText = writeSettings ? serializeSettings(next) : "";
    if (writeSettings) {
      const writeable = parseSettingsForWrite(settingsText);
      if (writeable.kind !== "ok") {
        return `保存设置失败：${writeable.kind === "corrupt" ? `设置内容无效：${writeable.reason}` : "设置内容无效"}`;
      }
    }
    const effectiveChanges = changes.filter((change) => change.action === "delete" || change.key.trim().length > 0);
    let result;
    try {
      result = await this.port.vault.commit({
        writeSettings,
        settingsText,
        changes: effectiveChanges,
        prefixes: next.model_sources.map((source) => source.prefix),
      });
    } catch (error) {
      return `保存设置失败：${errorText(error)}`;
    }
    const latest = this.state;
    const applied = result.settingsWritten ? next : latest.settings;
    const affected = affectedPrefixes(latest, applied, effectiveChanges);
    const enabledChanged = changedFlagPrefixes(latest, applied, (source) => isSourceEnabled(source));
    const protocolChanged = changedFlagPrefixes(latest, applied, (source) => source.protocol);
    const invalidated = new Set([...affected, ...enabledChanged, ...protocolChanged]);
    this.invalidateEpochs([...invalidated]);
    const sourceStates = mergeSavedSources(latest.sources, applied, result.configured, affected, result.revisions);
    const cache = cacheAfterSave(this.currentCache, applied, affected);
    this.currentCache = cache;
    this.publish(buildSnapshot(
      true,
      result.settingsWritten ? "ok" : latest.file,
      result.settingsWritten ? null : latest.fileProblem,
      applied,
      sourceStates,
      cache,
      this.favoritesDisplay(),
      this.favoritesReadFailed,
    ));
    if (result.settingsWritten) await this.enqueueCacheWrite();
    for (const source of refreshableSources(applied, sourceStates, invalidated)) void this.refreshFormal(source);
    return null;
  };

  clearApiKey = (prefix: string): Promise<string | null> => this.save(this.state.settings, [{ prefix, action: "delete" }]);

  setTheme = async (choice: ThemeChoice): Promise<void> => {
    const next: Settings = { ...this.state.settings, theme: choice };
    const current = this.state;
    this.publish(buildSnapshot(current.loaded, current.file, current.fileProblem, next, current.sources, current.cache, this.favoritesDisplay(), this.favoritesReadFailed));
    if (!current.loaded || !mayOverwriteSettings(current.file)) return;
    try {
      await this.port.vault.commit({
        writeSettings: true,
        settingsText: serializeSettings(next),
        changes: [],
        prefixes: next.model_sources.map((source) => source.prefix),
      });
    } catch {
      // 外观切换只在内存立即生效；写盘失败不回退用户当前主题，也不触发网关刷新。
    }
  };

  needsSourceKeyForResume = (modelId: string, remote: SourceRouteRemote): boolean =>
    resumeNeedsSourceKey(this.state.runTarget, modelId, remote, this.state.anyApiKeyConfigured);
}
