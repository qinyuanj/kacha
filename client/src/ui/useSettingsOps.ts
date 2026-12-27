import {
  DEFAULT_SETTINGS,
  emptyModelsCaches,
  loadSettings,
  mayOverwriteSettings,
  normalizeSourceBaseUrl,
  removeSourceCache,
  serializeSettings,
  type LoadedSettings,
  type ModelsCacheBook,
  type Settings,
  type SettingsPorts,
  type SourceState,
  type SourceModelsCache,
} from "../core/settings";
import { ownRecordValue } from "../core/modelSources";
import type { ThemeChoice } from "../core/theme";
import { settingsFileProblem } from "./settingsPanelView";

export type ConnectionResult = { ok: true; count: number; discoveredIds?: string[] } | { ok: false; message: string };

export interface SettingsState {
  loaded: boolean;
  file: LoadedSettings["kind"];
  fileProblem: string | null;
  settings: Settings;
  /** 每来源的 keyConfigured 布尔状态与 discovery，永不包含明文密钥。 */
  sources: SourceState[];
  cache: ModelsCacheBook;
}

export const initialSettingsState = (): SettingsState => ({
  loaded: false,
  file: "ok",
  fileProblem: null,
  settings: DEFAULT_SETTINGS,
  sources: DEFAULT_SETTINGS.model_sources.map((source) => ({ source, keyConfigured: false, credentialRevision: "", discovery: { source: "none" } })),
  cache: emptyModelsCaches(),
});

export function fileProblemOf(loaded: LoadedSettings): string | null {
  if (loaded.kind === "corrupt") return settingsFileProblem("corrupt", undefined, loaded.reason);
  return settingsFileProblem(loaded.kind, loaded.kind === "newer" ? loaded.version : undefined);
}

export function loadedState(file: LoadedSettings, sources: SourceState[], cache: ModelsCacheBook): SettingsState {
  return { loaded: true, file: file.kind, fileProblem: fileProblemOf(file), settings: file.settings, sources, cache };
}

export async function loadSettingsState(ports: SettingsPorts): Promise<{ state: SettingsState; cache: ModelsCacheBook }> {
  const { file, sources, cache } = await loadSettings(ports);
  return { state: loadedState(file, sources, cache), cache };
}

export function connectionResultOf(
  result: { ok: true; cache: SourceModelsCache } | { ok: true; ids: string[] } | { ok: false; message: string | null },
): ConnectionResult {
  if (result.ok) {
    const count = "ids" in result ? result.ids.length : result.cache.model_ids.length;
    return { ok: true, count };
  }
  return { ok: false, message: result.message ?? "连接测试失败" };
}

export function saveProblemOf(result: { ok: true } | { ok: false; error: string }): string | null {
  return result.ok ? null : `保存设置失败：${result.error}`;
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

export async function setThemeState(ports: SettingsPorts, current: SettingsState, choice: ThemeChoice): Promise<SettingsState> {
  const next: Settings = { ...current.settings, theme: choice };
  const state: SettingsState = { ...current, settings: next };
  if (!current.loaded) return state;
  if (!mayOverwriteSettings(current.file)) return state;
  await ports.writeSettings(serializeSettings(next)).catch(() => undefined);
  return state;
}

export function sourceStatesConfigured(states: readonly SourceState[]): Record<string, boolean> {
  return Object.fromEntries(states.map((state) => [state.source.prefix, state.keyConfigured]));
}
