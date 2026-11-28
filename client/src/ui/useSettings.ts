// 高级设置的 React 接线：载入 / 保存 / 模型刷新的规则在 core/settings.ts（#128），这里只映射成 React 状态与提示文案，并在载入后静默刷新一次模型。
// 文件状态的文案在 ui/settingsText.ts，各操作在 ui/useSettingsOps.ts（#137），这里只留接线。
import { useCallback, useEffect, useRef, useState } from "react";
import { type Discovery, type ModelsCache, type Settings } from "../core/settings";
import type { ThemeChoice } from "../core/theme";
import { useShell } from "./shell";
import {
  discoveryApplies,
  initialSettingsState,
  loadSettingsState,
  refreshModelsState,
  saveProblemOf,
  saveSettingsState,
  setThemeState,
  type ConnectionResult,
  type SettingsState,
} from "./useSettingsOps";

export type { ConnectionResult, SettingsState } from "./useSettingsOps";

/** 模型刷新：刷新中的版本号用来丢弃过期的结果。 */
function useModelRefresh(settingsPorts: ReturnType<typeof useShell>["core"]["settingsPorts"]) {
  const cacheRef = useRef<ModelsCache | null>(null);
  const refreshVersion = useRef(0);
  const discoveryRef = useRef<Discovery>({ source: "none" });
  const refreshModels = useCallback(
    async (baseUrl: string, apiKey: string): Promise<{ result: ConnectionResult; fresh: boolean }> => {
      const version = ++refreshVersion.current;
      const refreshed = await refreshModelsState(settingsPorts, cacheRef.current, baseUrl, apiKey);
      const fresh = version === refreshVersion.current;
      if (fresh) {
        if (refreshed.cache) cacheRef.current = refreshed.cache;
        discoveryRef.current = refreshed.discovery;
      }
      return { result: refreshed.result, fresh };
    },
    [settingsPorts],
  );
  return { cacheRef, refreshVersion, discoveryRef, refreshModels };
}

function mergeSavedState(prev: SettingsState, saved: SettingsState): SettingsState {
  return { ...saved, settings: { ...saved.settings, theme: prev.settings.theme } };
}

function applySavedInvalidation(
  models: { cacheRef: { current: ModelsCache | null }; refreshVersion: { current: number } },
  baseChanged: boolean,
  credentialChanged: boolean,
  apiKey: string,
): boolean {
  if (credentialChanged) models.cacheRef.current = null;
  const invalidated = baseChanged || credentialChanged;
  if (invalidated) models.refreshVersion.current++;
  return Boolean(apiKey) && invalidated;
}

export function useSettings() {
  const port = useShell();
  const settingsPorts = port.core.settingsPorts;
  const [state, setState] = useState<SettingsState>(initialSettingsState());
  const stateRef = useRef(state);
  stateRef.current = state;
  const models = useModelRefresh(settingsPorts);

  const refreshModels = useCallback(
    async (baseUrl: string, apiKey: string): Promise<ConnectionResult> => {
      const { result, fresh } = await models.refreshModels(baseUrl, apiKey);
      if (fresh) setState((s) => (discoveryApplies(s.settings.base_url, baseUrl) ? { ...s, discovery: models.discoveryRef.current } : s));
      return result;
    },
    [models.refreshModels],
  );

  useEffect(() => {
    void (async () => {
      const loaded = await loadSettingsState(settingsPorts);
      models.cacheRef.current = loaded.cache;
      setState(loaded.state);
      // 启动时静默刷新一次；失败保持缓存。
      if (loaded.state.apiKey) void refreshModels(loaded.state.settings.base_url, loaded.state.apiKey);
    })();
  }, [refreshModels]);

  /** 保存设置与密钥；返回错误说明，成功为 null。 */
  const save = useCallback(
    async (next: Settings, apiKey: string): Promise<string | null> => {
      const current = stateRef.current;
      const result = await saveSettingsState(settingsPorts, current, next, apiKey);
      if (!result.ok) return saveProblemOf(result);
      setState((prev) => mergeSavedState(prev, result.state));
      if (applySavedInvalidation(models, result.baseChanged, apiKey !== current.apiKey, apiKey)) {
        void refreshModels(next.base_url, apiKey);
      }
      return null;
    },
    [refreshModels],
  );

  /**
   * 切主题（#221）：不走 save——那条路会连带处理密钥与模型发现，切个外观不该打网关。
   * 写不写盘由 setThemeState 按 mayOverwriteSettings 判定。
   */
  const setTheme = useCallback(
    async (choice: ThemeChoice): Promise<void> => {
      await setThemeState(settingsPorts, stateRef.current, choice);
      setState((prev) => {
        const next: SettingsState = { ...prev, settings: { ...prev.settings, theme: choice } };
        stateRef.current = next;
        return next;
      });
    },
    [settingsPorts],
  );

  return { ...state, save, testConnection: refreshModels, setTheme };
}