// 主题文案与 React 接线。
import { useCallback, useEffect, useRef, useState } from "react";
import { applyTheme, mirrorTheme, readMirroredTheme, themeStorage, type EffectiveTheme, type ThemeChoice } from "../core/theme";

export const THEME_LABELS: Record<ThemeChoice, string> = { dark: "暗色", light: "浅色" };

export interface ThemeControl { choice: ThemeChoice; effective: EffectiveTheme; choose(next: ThemeChoice): void }

export interface AppThemeInput {
  settings: { readonly loaded: boolean; readonly settings: { readonly theme: ThemeChoice }; setTheme(choice: ThemeChoice): void };
  ui: { setNativeTheme(choice: ThemeChoice): Promise<void> };
}

export function useTheme(input: { saved: ThemeChoice | null; syncNative(choice: ThemeChoice): Promise<void>; persist(choice: ThemeChoice): void }): ThemeControl {
  const [choice, setChoice] = useState<ThemeChoice>(() => input.saved ?? readMirroredTheme(themeStorage()));
  const chosenHere = useRef(false);
  const latest = useRef(input);
  latest.current = input;
  const saved = input.saved;

  useEffect(() => { if (saved !== null && !chosenHere.current) setChoice(saved); }, [saved]);
  useEffect(() => { applyTheme(document.documentElement, choice); }, [choice]);
  useEffect(() => { if (saved !== null || chosenHere.current) mirrorTheme(themeStorage(), choice); }, [choice, saved]);
  useEffect(() => { if (chosenHere.current && saved !== null && choice !== saved) latest.current.persist(choice); }, [choice, saved]);
  useEffect(() => { if (saved !== null) void latest.current.syncNative(choice).catch(() => undefined); }, [choice, saved]);

  const choose = useCallback((next: ThemeChoice) => { chosenHere.current = true; setChoice(next); }, []);
  return { choice, effective: choice, choose };
}

export function useAppTheme({ settings, ui }: AppThemeInput): ThemeControl {
  return useTheme({
    saved: settings.loaded ? settings.settings.theme : null,
    syncNative: (choice) => ui.setNativeTheme(choice),
    persist: (choice) => void settings.setTheme(choice),
  });
}
