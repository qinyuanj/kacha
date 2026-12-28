// 高级设置的 React 接线：多来源载入 / 保存 / 按 prefix 隔离刷新。
// 前端只保存“是否已配置”的布尔态与本次输入草稿；已保存密钥永不回读。
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import {
  isSourceEnabled,
  normalizeSourceBaseUrl,
  probeSourceModels,
  refreshSourceModels,
  saveSettingsForSources,
  serializeModelsCaches,
  withSourceCache,
  type ModelsCacheBook,
  type ModelSource,
  type Settings,
  type SettingsPorts,
  type SourceKeyChange,
  type SourceState,
} from "../core/settings";
import type { ThemeChoice } from "../core/theme";
import { useShell } from "./shell";
import {
  cacheAfterSave,
  connectionResultOf,
  initialSettingsState,
  loadSettingsState,
  mergeSavedSources,
  saveProblemOf,
  setThemeState,
  sourceStatesConfigured,
  type ConnectionResult,
  type SettingsState,
} from "./useSettingsOps";

export type { ConnectionResult, SettingsState } from "./useSettingsOps";

interface RefreshOneResult {
  result: ConnectionResult;
  fresh: boolean;
}

interface SettingsRuntime {
  cacheRef: { current: ModelsCacheBook };
  stateRef: { current: SettingsState };
  setState: Dispatch<SetStateAction<SettingsState>>;
  /** 保存与刷新共用的有序缓存写盘队列尾；每轮写盘时取执行刻的最新 cacheRef。 */
  cacheWriteRef: { current: Promise<void> };
}

// ---- 刷新：版本隔离、合并缓存与状态提交拆成小步骤 ----

function nextRefreshVersion(versions: Map<string, number>, prefix: string): number {
  const version = (versions.get(prefix) ?? 0) + 1;
  versions.set(prefix, version);
  return version;
}

function publishState(runtime: SettingsRuntime, next: SettingsState): void {
  runtime.stateRef.current = next;
  runtime.setState(next);
}

/** 所有 models-cache.json 写入都经同一队列串行执行，避免保存与刷新在途写盘乱序覆盖。 */
function enqueueCacheWrite(runtime: SettingsRuntime, ports: SettingsPorts): Promise<void> {
  const write = runtime.cacheWriteRef.current.catch(() => undefined).then(async () => {
    await ports.writeModelsCache(serializeModelsCaches(runtime.cacheRef.current)).catch(() => undefined);
  });
  runtime.cacheWriteRef.current = write;
  return write;
}

function sameSourceState(state: SourceState, source: ModelSource): boolean {
  return state.source.prefix === source.prefix
    && normalizeSourceBaseUrl(state.source.base_url) === normalizeSourceBaseUrl(source.base_url)
    && state.source.protocol === source.protocol
    && isSourceEnabled(state.source) === isSourceEnabled(source);
}

function mergeRefreshedState(prev: SettingsState, source: ModelSource, discovery: SettingsState["sources"][number]["discovery"], cache: ModelsCacheBook): SettingsState {
  const exists = prev.sources.some((state) => sameSourceState(state, source));
  if (!exists) return prev;
  const sources = prev.sources.map((state) => sameSourceState(state, source) ? { ...state, discovery } : state);
  return { ...prev, sources, cache };
}

function publishRefreshedState(runtime: SettingsRuntime, source: ModelSource, refreshed: Awaited<ReturnType<typeof refreshSourceModels>>): void {
  const prev = runtime.stateRef.current;
  const next = mergeRefreshedState(prev, source, refreshed.discovery, runtime.cacheRef.current);
  if (next !== prev) publishState(runtime, next);
}

async function commitRefreshed(input: SettingsRuntime & {
  refreshed: Awaited<ReturnType<typeof refreshSourceModels>>;
  fresh: boolean;
  source: ModelSource;
  ports: SettingsPorts;
  versions: Map<string, number>;
  version: number;
}): Promise<RefreshOneResult> {
  const { refreshed, fresh, source, ports, versions, version, cacheRef, stateRef } = input;
  const stillCurrent = () => versions.get(source.prefix) === version
    && stateRef.current.sources.some((state) => sameSourceState(state, source));
  if (!fresh || !stillCurrent()) return { result: connectionResultOf(refreshed), fresh: false };
  if (refreshed.ok) {
    cacheRef.current = withSourceCache(cacheRef.current, source, refreshed.cache);
    await enqueueCacheWrite(input, ports);
    // 写盘等待期间可能换了密钥/地址或发了新一轮刷新；失效则只落最新缓存，不发布旧发现态。
    if (!stillCurrent()) return { result: connectionResultOf(refreshed), fresh: false };
  }
  publishRefreshedState(input, source, refreshed);
  return { result: connectionResultOf(refreshed), fresh };
}

/** 仅刷新已保存来源（不接受草稿密钥），通过版本校验后再合并写盘，杜绝草稿或过期结果污染缓存。 */
async function performSourceRefresh(input: {
  source: ModelSource;
  ports: SettingsPorts;
  versions: Map<string, number>;
  runtime: SettingsRuntime;
}): Promise<RefreshOneResult> {
  const { source, ports, versions, runtime } = input;
  const version = nextRefreshVersion(versions, source.prefix);
  const refreshed = await refreshSourceModels(ports, source, undefined, runtime.cacheRef.current, { persist: false });
  const fresh = versions.get(source.prefix) === version;
  return commitRefreshed({ ...runtime, refreshed, fresh, source, ports, versions, version });
}

async function loadInitialSettings(input: {
  ports: SettingsPorts;
  isAlive(): boolean;
  refreshOne(source: ModelSource): void;
  runtime: SettingsRuntime;
}): Promise<void> {
  const loaded = await loadSettingsState(input.ports);
  if (!input.isAlive()) return;
  input.runtime.cacheRef.current = loaded.cache;
  input.runtime.stateRef.current = loaded.state;
  input.runtime.setState(loaded.state);
  // 启动时对每个已配置密钥的来源静默刷新；各来源互不阻塞。
  const configured = loaded.state.sources.filter((source) => source.keyConfigured && isSourceEnabled(source.source));
  for (const sourceState of configured) input.refreshOne(sourceState.source);
}

// ---- 保存：受影响来源/缓存清理/后续刷新拆成独立步骤 ----

function affectedPrefixes(current: SettingsState, applied: Settings, changes: readonly SourceKeyChange[]): string[] {
  const affected = new Set<string>(changes.map((change) => change.prefix));
  const oldUrls = new Map(current.sources.map((state) => [state.source.prefix, state.source.base_url]));
  for (const source of Array.isArray(applied.model_sources) ? applied.model_sources : []) {
    if (!source || typeof source.base_url !== "string" || typeof source.prefix !== "string") continue;
    const before = oldUrls.get(source.prefix);
    if (before !== undefined && normalizeSourceBaseUrl(before) !== normalizeSourceBaseUrl(source.base_url)) affected.add(source.prefix);
  }
  return [...affected];
}

/** 仅启停变化：需要使在途刷新失效并在重新启用后刷新，但绝不能清发现、缓存、密钥或凭据修订。 */
function enabledChangedPrefixes(current: SettingsState, applied: Settings): string[] {
  const before = new Map(current.sources.map((state) => [state.source.prefix, isSourceEnabled(state.source)]));
  const changed: string[] = [];
  for (const source of Array.isArray(applied.model_sources) ? applied.model_sources : []) {
    if (!source || typeof source.prefix !== "string" || !before.has(source.prefix)) continue;
    if (before.get(source.prefix) !== isSourceEnabled(source)) changed.push(source.prefix);
  }
  return changed;
}

function invalidateRefreshVersions(versions: Map<string, number>, prefixes: readonly string[]): void {
  for (const prefix of prefixes) nextRefreshVersion(versions, prefix);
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

function afterSaveState(current: SettingsState, applied: Settings, written: boolean, sources: SettingsState["sources"], cache: ModelsCacheBook): SettingsState {
  return {
    ...current,
    file: written ? "ok" : current.file,
    fileProblem: written ? null : current.fileProblem,
    settings: applied,
    sources,
    cache,
  };
}

async function performSettingsSave(input: {
  ports: SettingsPorts;
  next: Settings;
  changes: readonly SourceKeyChange[];
  versions: Map<string, number>;
  runtime: SettingsRuntime;
  refreshOne(source: ModelSource): void;
}): Promise<string | null> {
  const { ports, next, changes, versions, runtime, refreshOne } = input;
  const before = runtime.stateRef.current;
  if (!before.loaded) return "保存设置失败：设置尚未加载完成，请稍后重试";
  const result = await saveSettingsForSources(ports, { fileKind: before.file, configured: sourceStatesConfigured(before.sources) }, next, changes);
  if (!result.ok) return saveProblemOf(result);
  // 只有提交成功才让旧版本的在途刷新失效；保存被拒时来源仍是旧状态，原发现结果仍可安全发布并落缓存。
  // 提交等待期间旧刷新若已完成，下一步 mergeSavedSources/cacheAfterSave 会按已生效的变更清理，不会回退。
  // 提交等待期间其它来源可能已完成刷新/保存：基于最新 stateRef/cacheRef 合并，不能拿提交前的快照重建。
  const latest = runtime.stateRef.current;
  const applied = result.settingsWritten ? next : latest.settings;
  const affected = affectedPrefixes(latest, applied, changes);
  const affectedSet = new Set([...affected, ...enabledChangedPrefixes(latest, applied)]);
  invalidateRefreshVersions(versions, [...affectedSet]);
  // 启停不是资源变更：mergeSavedSources/cacheAfterSave 只接收密钥、地址或删除影响，保留停用来源的发现与缓存。
  const sourceStates = mergeSavedSources(latest.sources, applied, result.configured, affected, result.revisions);
  const cache = cacheAfterSave(runtime.cacheRef.current, applied, affected);
  runtime.cacheRef.current = cache;
  const after = afterSaveState(latest, applied, result.settingsWritten, sourceStates, cache);
  publishState(runtime, after);
  if (result.settingsWritten) await enqueueCacheWrite(runtime, ports);
  for (const source of refreshableSources(applied, sourceStates, affectedSet)) refreshOne(source);
  return null;
}

function normalizedDraftKey(draftApiKey?: string): string | undefined {
  return draftApiKey?.trim() || undefined;
}

function anyKeyConfigured(sources: readonly SourceState[]): boolean {
  return sources.some((source) => source.keyConfigured);
}

export function useSettings() {
  const port = useShell();
  const settingsPorts = port.core.settingsPorts;
  const [state, setState] = useState<SettingsState>(initialSettingsState());
  const stateRef = useRef(state);
  stateRef.current = state;
  const cacheRef = useRef(state.cache);
  const versionsRef = useRef<Map<string, number>>(new Map());
  const cacheWriteRef = useRef<Promise<void>>(Promise.resolve());
  const runtime: SettingsRuntime = { cacheRef, stateRef, setState, cacheWriteRef };

  const refreshOne = useCallback(
    (source: ModelSource) => performSourceRefresh({ source, ports: settingsPorts, versions: versionsRef.current, runtime }),
    [settingsPorts],
  );

  useEffect(() => {
    let alive = true;
    void loadInitialSettings({ ports: settingsPorts, isAlive: () => alive, refreshOne: (source) => void refreshOne(source), runtime });
    return () => { alive = false; };
  }, [refreshOne, settingsPorts]);

  /** 保存完整设置和按来源的密钥变更；返回错误说明，成功为 null。 */
  const save = useCallback(
    (next: Settings, changes: SourceKeyChange[]) => performSettingsSave({ ports: settingsPorts, next, changes, versions: versionsRef.current, runtime, refreshOne: (source) => void refreshOne(source) }),
    [refreshOne, settingsPorts],
  );

  /** 同步读取最新已发布状态；异步提交/探测回来时据此取设置，不等待下一次 React 渲染。 */
  const currentState = useCallback(() => stateRef.current, []);

  /**
   * 单源测试连接/刷新：
   * - 传入草稿密钥、或测试未保存的新来源/已改地址/已改协议草稿时，只做纯探测并把结果留给面板，绝不写正式缓存或修改当前发现态；
   * - 测试已保存来源（无草稿密钥且地址、协议均未变）时，按正式凭据刷新其发现态与缓存。
   */
  const testSource = useCallback(async (source: ModelSource, draftApiKey?: string): Promise<ConnectionResult> => {
    const normalized: ModelSource = { ...source, base_url: normalizeSourceBaseUrl(source.base_url) };
    const draft = normalizedDraftKey(draftApiKey);
    const isSavedSource = !draft && stateRef.current.sources.some((state) => sameSourceState(state, normalized));
    if (!isSavedSource) {
      const probed = await probeSourceModels(settingsPorts, normalized, draft);
      if (probed.ok) return { ok: true, count: probed.ids.length, discoveredIds: probed.ids };
      return connectionResultOf(probed);
    }
    const result = await refreshOne(normalized);
    return result.result;
  }, [refreshOne, settingsPorts]);

  const clearApiKey = useCallback(async (prefix: string): Promise<string | null> => {
    return save(stateRef.current.settings, [{ prefix, action: "delete" }]);
  }, [save]);

  /**
   * 切主题：不走 save——那条路会连带处理密钥与模型发现，切外观不该打网关。
   */
  const setTheme = useCallback(async (choice: ThemeChoice): Promise<void> => {
    const next = await setThemeState(settingsPorts, stateRef.current, choice);
    stateRef.current = next;
    setState(next);
  }, [settingsPorts]);

  return { ...state, anyApiKeyConfigured: anyKeyConfigured(state.sources), currentState, save, testSource, clearApiKey, setTheme };
}
