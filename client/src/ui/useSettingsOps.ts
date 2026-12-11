import {
  DEFAULT_SETTINGS,
  discoveryFromCache,
  loadSettings,
  mayOverwriteSettings,
  normalizeBaseUrl,
  refreshModels as refreshModelsWith,
  saveSettings,
  serializeSettings,
  type Discovery,
  type KeyPersistence,
  type LoadedSettings,
  type ModelsCache,
  type Settings,
  type SettingsPorts,
} from "../core/settings";
import type { ThemeChoice } from "../core/theme";
import { settingsFileProblem } from "./settingsPanelView";

export type ConnectionResult = { ok: true; count: number } | { ok: false; message: string };

export interface SettingsState {
  loaded: boolean;
  file: LoadedSettings["kind"];
  fileProblem: string | null;
  settings: Settings;
  apiKey: string;
  keyPersistence: KeyPersistence;
  discovery: Discovery;
}

export const initialSettingsState = (): SettingsState => ({
  loaded: false,
  file: "ok",
  fileProblem: null,
  settings: DEFAULT_SETTINGS,
  apiKey: "",
  keyPersistence: "persisted",
  discovery: { source: "none" },
});

export function fileProblemOf(loaded: LoadedSettings): string | null {
  if (loaded.kind === "corrupt") return settingsFileProblem("corrupt", undefined, loaded.reason);
  return settingsFileProblem(loaded.kind, loaded.kind === "newer" ? loaded.version : undefined);
}

export async function setThemeState(ports: SettingsPorts, current: SettingsState, choice: ThemeChoice): Promise<SettingsState> {
  const next: Settings = { ...current.settings, theme: choice };
  const state: SettingsState = { ...current, settings: next };
  if (!current.loaded) return state;
  if (!mayOverwriteSettings(current.file)) return state;
  await ports.writeSettings(serializeSettings(next)).catch(() => undefined);
  return state;
}

export function discoveryApplies(currentBaseUrl: string, refreshedBaseUrl: string): boolean {
  return normalizeBaseUrl(currentBaseUrl) === normalizeBaseUrl(refreshedBaseUrl);
}

export function loadedState(file: LoadedSettings, apiKey: string, keyPersistence: KeyPersistence, cache: ModelsCache | null): SettingsState {
  return {
    loaded: true,
    file: file.kind,
    fileProblem: fileProblemOf(file),
    settings: file.settings,
    apiKey,
    keyPersistence,
    discovery: discoveryFromCache(cache, file.settings.base_url),
  };
}

export function connectionResultOf(result: { ok: true; cache: ModelsCache } | { ok: false; message: string | null }): ConnectionResult {
  if (result.ok) return { ok: true, count: result.cache.model_ids.length };
  return { ok: false, message: result.message ?? "连接测试失败" };
}

export function saveProblemOf(result: { ok: true; settingsWritten: boolean; keyPersistence: KeyPersistence } | { ok: false; error: string }): string | null {
  return result.ok ? null : `保存设置失败：${result.error}`;
}

export function keyOnlyState(current: SettingsState, apiKey: string, keyPersistence: KeyPersistence): SettingsState {
  return { ...current, apiKey, keyPersistence };
}

export function savedState(
  current: SettingsState,
  next: Settings,
  apiKey: string,
  keyPersistence: KeyPersistence,
  baseChanged: boolean,
  cache: ModelsCache | null,
): SettingsState {
  return {
    ...current,
    file: "ok",
    fileProblem: null,
    settings: next,
    apiKey,
    keyPersistence,
    discovery: baseChanged ? discoveryFromCache(cache, next.base_url) : current.discovery,
  };
}

export async function loadSettingsState(ports: SettingsPorts): Promise<{ state: SettingsState; cache: ModelsCache | null }> {
  const { file, apiKey, keyPersistence, cache } = await loadSettings(ports);
  return { state: loadedState(file, apiKey, keyPersistence, cache), cache };
}

export async function saveSettingsState(
  ports: SettingsPorts,
  current: SettingsState,
  next: Settings,
  apiKey: string,
): Promise<{ ok: true; state: SettingsState; baseChanged: boolean } | { ok: false; error: string }> {
  const result = await saveSettings(ports, { fileKind: current.file, apiKey: current.apiKey, keyPersistence: current.keyPersistence }, next, apiKey);
  if (!result.ok) return { ok: false, error: result.error };
  const baseChanged = !discoveryApplies(current.settings.base_url, next.base_url);
  const credentialChanged = apiKey !== current.apiKey;
  if (credentialChanged) await ports.writeModelsCache("").catch(() => undefined);
  const noDiscovery: Discovery = { source: "none" };
  if (!result.settingsWritten) {
    const state = keyOnlyState(current, apiKey, result.keyPersistence);
    return { ok: true, state: credentialChanged ? { ...state, discovery: noDiscovery } : state, baseChanged };
  }
  const state = savedState(current, next, apiKey, result.keyPersistence, baseChanged, null);
  return { ok: true, state: credentialChanged ? { ...state, discovery: noDiscovery } : state, baseChanged };
}

export async function refreshModelsState(
  ports: SettingsPorts,
  cache: ModelsCache | null,
  baseUrl: string,
  apiKey: string,
): Promise<{ result: ConnectionResult; cache: ModelsCache | null; discovery: Discovery }> {
  const result = await refreshModelsWith(ports, baseUrl, apiKey, cache);
  return {
    result: connectionResultOf(result),
    cache: result.ok ? result.cache : cache,
    discovery: result.discovery,
  };
}
