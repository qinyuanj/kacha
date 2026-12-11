// 高级设置面板视图逻辑与设置文件状态文案。
import { DEFAULT_SETTINGS, isPlainHttp, MAX_CONCURRENCY, mayOverwriteSettings, parseConcurrency, settingsFromForm, validateBaseUrl, type LoadedSettings, type Settings } from "../core/settings";

export interface SettingsPanelView {
  urlError: string | null; plainHttp: boolean; readOnly: boolean; highConcurrency: boolean;
  concurrencyHint: string; canTest: boolean; testLabel: string; canSave: boolean;
}

export function settingsFileProblem(kind: "ok" | "newer" | "corrupt" | "unreadable", _version?: number, reason?: string): string | null {
  if (kind === "ok") return null;
  if (kind === "newer") return "设置文件由更新版本创建，当前版本无法读取，本次使用默认设置且不会覆盖原文件";
  if (kind === "corrupt") return `设置文件已损坏（${reason ?? ""}），本次使用默认设置`;
  return "无法读取设置文件，本次使用默认设置且不会覆盖原文件；请重启后重试";
}

export function settingsPanelView(input: {
  baseUrl: string; concurrencyDraft: string; savedConcurrency: number;
  file: LoadedSettings["kind"]; apiKey: string; testing: boolean; saving: boolean;
}): SettingsPanelView {
  const urlError = validateBaseUrl(input.baseUrl);
  const concurrency = parseConcurrency(input.concurrencyDraft, input.savedConcurrency);
  return {
    urlError,
    plainHttp: !urlError && isPlainHttp(input.baseUrl),
    readOnly: !mayOverwriteSettings(input.file),
    highConcurrency: concurrency > 5,
    concurrencyHint: `1～${MAX_CONCURRENCY}，默认 ${DEFAULT_SETTINGS.concurrency}`,
    canTest: !input.testing && !urlError && !!input.apiKey.trim(),
    testLabel: input.testing ? "测试中…" : "测试连接并刷新模型",
    canSave: !input.saving && !urlError && mayOverwriteSettings(input.file),
  };
}

export const concurrencyOnBlur = (draft: string, savedConcurrency: number): string => String(parseConcurrency(draft, savedConcurrency));
export const connectionText = (result: { ok: true; count: number } | { ok: false; message: string }): string =>
  result.ok ? `连接成功，网关提供 ${result.count} 个模型` : result.message;
export const discoveryText = (discovery: { source: "live" | "cached" | "none"; fetchedAt?: string }): string => {
  const at = discovery.fetchedAt ? new Date(discovery.fetchedAt).toLocaleString() : "";
  if (discovery.source === "live") return `模型列表：已从网关获取（${at}）`;
  if (discovery.source === "cached") return `模型列表：离线，使用缓存（${at}）`;
  return "模型列表：尚未从网关获取，模型不可选；请配置密钥并测试连接";
};
export const settingsToSave = (saved: Settings, baseUrl: string, concurrencyDraft: string): Settings =>
  settingsFromForm(saved, { baseUrl, concurrencyDraft });
