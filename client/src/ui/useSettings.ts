// 高级设置的 React 接线：多来源载入 / 保存 / 按 prefix 隔离刷新。
// 前端只保存“是否已配置”的布尔态与本次输入草稿；已保存密钥永不回读。
import { useCallback, useEffect, useRef, useState, type Dispatch, type SetStateAction } from "react";
import {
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
}

// ---- 刷新：版本隔离、合并缓存与状态提交拆成小步骤 ----

function nextRefreshVersion(versions: Record<string, number>, prefix: string): number {
  const version = (versions[prefix] ?? 0) + 1;
  versions[prefix] = version;
  return version;
}

function sameSourceState(state: SourceState, source: ModelSource): boolean {
  return state.source.prefix === source.prefix && normalizeSourceBaseUrl(state.source.base_url) === normalizeSourceBaseUrl(source.base_url);
}

function mergeRefreshedState(prev: SettingsState, source: ModelSource, discovery: SettingsState["sources"][number]["discovery"], cache: ModelsCacheBook): SettingsState {
  const exists = prev.sources.some((state) => sameSourceState(state, source));
  if (!exists) return prev;
  const sources = prev.sources.map((state) => sameSourceState(state, source) ? { ...state, discovery } : state);
  return { ...prev, sources, cache };
}

function applyRefreshedState(runtime: SettingsRuntime, source: ModelSource, refreshed: Awaited<ReturnType<typeof refreshSourceModels>>): void {
  runtime.setState((prev) => {
    const next = mergeRefreshedState(prev, source, refreshed.discovery, runtime.cacheRef.current);
    if (next !== prev) runtime.stateRef.current = next;
    return next;
  });
}

async function commitRefreshed(input: SettingsRuntime & {
  refreshed: Awaited<ReturnType<typeof refreshSourceModels>>;
  fresh: boolean;
  source: ModelSource;
  ports: SettingsPorts;
}): Promise<RefreshOneResult> {
  const { refreshed, fresh, source, ports, cacheRef, stateRef } = input;
  if (!fresh) return { result: connectionResultOf(refreshed), fresh };
  const stillPresent = stateRef.current.sources.some((state) => sameSourceState(state, source));
  if (!stillPresent) return { result: connectionResultOf(refreshed), fresh: false };
  if (refreshed.ok) {
    cacheRef.current = withSourceCache(cacheRef.current, source, refreshed.cache);
    await ports.writeModelsCache(serializeModelsCaches(cacheRef.current)).catch(() => undefined);
  }
  applyRefreshedState(input, source, refreshed);
  return { result: connectionResultOf(refreshed), fresh };
}

/** 仅刷新已保存来源（不接受草稿密钥），通过版本校验后再合并写盘，杜绝草稿或过期结果污染缓存。 */
async function performSourceRefresh(input: {
  source: ModelSource;
  ports: SettingsPorts;
  versions: Record<string, number>;
  runtime: SettingsRuntime;
}): Promise<RefreshOneResult> {
  const { source, ports, versions, runtime } = input;
  const version = nextRefreshVersion(versions, source.prefix);
  const refreshed = await refreshSourceModels(ports, source, undefined, runtime.cacheRef.current, { persist: false });
  const fresh = versions[source.prefix] === version;
  return commitRefreshed({ ...runtime, refreshed, fresh, source, ports });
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
  const configured = loaded.state.sources.filter((source) => source.keyConfigured);
  for (const sourceState of configured) input.refreshOne(sourceState.source);
}

// ---- 保存：受影响来源/缓存清理/后续刷新拆成独立步骤 ----

function affectedPrefixes(current: SettingsState, applied: Settings, changes: readonly SourceKeyChange[]): string[] {
  const affected = new Set<string>(changes.map((change) => change.prefix));
  const oldUrls = new Map(current.sources.map((state) => [state.source.prefix, state.source.base_url]));
  for (const source of applied.model_sources) {
    const before = oldUrls.get(source.prefix);
    if (before !== undefined && normalizeSourceBaseUrl(before) !== normalizeSourceBaseUrl(source.base_url)) affected.add(source.prefix);
  }
  return [...affected];
}

function invalidateRefreshVersions(versions: Record<string, number>, prefixes: readonly string[]): void {
  for (const prefix of prefixes) nextRefreshVersion(versions, prefix);
}

function refreshableSources(applied: Settings, sourceStates: readonly SourceState[], affected: ReadonlySet<string>): ModelSource[] {
  const out: ModelSource[] = [];
  for (const source of applied.model_sources) {
    if (!affected.has(source.prefix)) continue;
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

async function persistSavedCache(ports: SettingsPorts, written: boolean, cache: ModelsCacheBook): Promise<void> {
  if (!written) return;
  await ports.writeModelsCache(serializeModelsCaches(cache)).catch(() => undefined);
}

async function performSettingsSave(input: {
  ports: SettingsPorts;
  next: Settings;
  changes: readonly SourceKeyChange[];
  versions: Record<string, number>;
  runtime: SettingsRuntime;
  refreshOne(source: ModelSource): void;
}): Promise<string | null> {
  const { ports, next, changes, versions, runtime, refreshOne } = input;
  const current = runtime.stateRef.current;
  const result = await saveSettingsForSources(ports, { fileKind: current.file, configured: sourceStatesConfigured(current.sources) }, next, changes);
  if (!result.ok) return saveProblemOf(result);
  const applied = result.settingsWritten ? next : current.settings;
  const affected = affectedPrefixes(current, applied, changes);
  // 使这些来源在保存前发出的在途刷新全部失效，避免旧地址/旧密钥的结果晚到后污染新配置。
  invalidateRefreshVersions(versions, affected);
  const sourceStates = mergeSavedSources(current.sources, applied, result.configured, affected);
  const cache = cacheAfterSave(current.cache, applied, affected);
  runtime.cacheRef.current = cache;
  const after = afterSaveState(current, applied, result.settingsWritten, sourceStates, cache);
  runtime.stateRef.current = after;
  runtime.setState(after);
  await persistSavedCache(ports, result.settingsWritten, cache);
  for (const source of refreshableSources(applied, sourceStates, new Set(affected))) refreshOne(source);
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
  const versionsRef = useRef<Record<string, number>>({});
  const runtime: SettingsRuntime = { cacheRef, stateRef, setState };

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

  /**
   * 单源测试连接/刷新：
   * - 传入草稿密钥、或测试未保存的新来源/已改地址草稿时，只做纯探测并把结果留给面板，绝不写正式缓存或修改当前发现态；
   * - 测试已保存来源（无草稿密钥且地址未变）时，按正式凭据刷新其发现态与缓存。
   */
  const testSource = useCallback(async (source: ModelSource, draftApiKey?: string): Promise<ConnectionResult> => {
    const normalized: ModelSource = { ...source, base_url: normalizeSourceBaseUrl(source.base_url) };
    const draft = normalizedDraftKey(draftApiKey);
    const isSavedSource = !draft && stateRef.current.sources.some((state) => sameSourceState(state, normalized));
    if (!isSavedSource) {
      return connectionResultOf(await probeSourceModels(settingsPorts, normalized, draft));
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

  return { ...state, anyApiKeyConfigured: anyKeyConfigured(state.sources), save, testSource, clearApiKey, setTheme };
}
