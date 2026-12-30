// 桌面生产适配器的测试替身：用内存模拟 Go 端的 settings/凭据存储、界面状态文件与按来源请求。
// 事务部分镜像 Go 的两阶段提交与失败回滚；只用于驱动桌面适配器跑共享端口契约。
import { gatewayEndpoint, MODELS_PATH } from "../../core/gateway";
import { parseSettings, parseSettingsForWrite } from "../../core/settings";
import { normalizeSourceBaseUrl, validateSourcePrefix } from "../../core/modelSources";
import type { DesktopGatewayResponse, DesktopOutcome, DesktopSourceSettingsRequest, DesktopSourceSettingsResult } from "../desktop";
import { createDesktopModelSourcesPort } from "../desktopModelSources";
import { createUiStateCoordinator } from "../uiStateCoordinator";
import type { FakeCommitFault, FakeProbeOutcome, FakeProbeObservation, ModelSourcesTestHarness } from "../../slices/modelSources/testing/fakeModelSourcesPort";

const OK = (): DesktopOutcome => ({ ok: true, kind: "", message: "", version: "" });

export interface DesktopModelSourcesHarness extends ModelSourcesTestHarness {
  failCredentialFact(prefix: string, kind: "exists" | "revision"): void;
  failCredentialFactOnce(prefix: string, kind: "exists" | "revision"): void;
}

export function createDesktopModelSourcesHarness(): DesktopModelSourcesHarness {
  let settings: string | null = null;
  let cache: string | null = null;
  let uiText: string | null = null;
  const keys = new Map<string, { key: string; revision: string; seq: number }>();
  let revisionSeq = 0;
  let faultCommit: FakeCommitFault | null = null;
  let faultSettingsRead = false;
  let faultCacheRead = false;
  let faultCacheWrite = false;
  let faultUiRead = false;
  let faultUiWrite = false;
  const faultCredentialFacts = new Map<string, "exists" | "revision">();
  const faultCredentialFactOnce = new Map<string, "exists" | "revision">();
  const probeQueue: FakeProbeOutcome[] = [];
  const observations: FakeProbeObservation[] = [];
  const logs: Record<string, unknown>[] = [];

  const local = {
    readSettings: async (): Promise<string | null> => {
      if (faultSettingsRead) {
        faultSettingsRead = false;
        throw new Error("读取设置失败（注入）");
      }
      if (settings === null) throw new Error("missing: settings.json");
      return settings;
    },
    writeSettings: async (): Promise<DesktopOutcome> => OK(),
    readModelsCache: async (): Promise<string | null> => {
      if (faultCacheRead) {
        faultCacheRead = false;
        throw new Error("读取模型缓存失败（注入）");
      }
      return cache;
    },
    writeModelsCache: async (text: string): Promise<DesktopOutcome> => {
      if (faultCacheWrite) {
        faultCacheWrite = false;
        return { ok: false, kind: "failed", message: "写入模型缓存失败（注入）", version: "" };
      }
      cache = text;
      return OK();
    },
    readUiState: async (): Promise<string | null> => {
      if (faultUiRead) {
        faultUiRead = false;
        throw new Error("读取界面偏好失败（注入）");
      }
      return uiText;
    },
    writeUiState: async (text: string): Promise<DesktopOutcome> => {
      if (faultUiWrite) {
        faultUiWrite = false;
        throw new Error("写入界面偏好失败（注入）");
      }
      uiText = text;
      return OK();
    },
  };

  function normalizeChanges(changes: DesktopSourceSettingsRequest["changes"]): DesktopSourceSettingsRequest["changes"] {
    const order: string[] = [];
    const byPrefix = new Map<string, DesktopSourceSettingsRequest["changes"][number]>();
    for (const change of changes) {
      const prefixError = validateSourcePrefix(change.prefix);
      if (prefixError) throw new Error(prefixError);
      if (change.action === "replace") {
        if (!String(change.key ?? "").trim()) continue;
      } else if (change.action !== "delete") {
        throw new Error(`未知的来源密钥操作：${String(change.action)}`);
      }
      if (!byPrefix.has(change.prefix)) order.push(change.prefix);
      byPrefix.set(change.prefix, change);
    }
    return order.map((prefix) => byPrefix.get(prefix) as DesktopSourceSettingsRequest["changes"][number]);
  }

  async function applySourceSettings(req: DesktopSourceSettingsRequest): Promise<DesktopSourceSettingsResult> {
    const changes = normalizeChanges(req.changes);
    for (const prefix of req.prefixes) {
      const error = validateSourcePrefix(prefix);
      if (error) throw new Error(error);
    }
    if (req.write_settings) {
      if (parseSettingsForWrite(req.settings_text).kind !== "ok") throw new Error("设置内容无效");
      if (settings !== null && parseSettings(settings).kind !== "ok") throw new Error("现有设置文件不可覆盖，已保留原文件");
    }
    const fault = faultCommit;
    faultCommit = null;
    const beforeKeys = new Map([...keys].map(([prefix, entry]) => [prefix, { ...entry }] as const));
    const beforeSettings = settings;
    try {
      if (fault === "credentials-write") throw new Error("注入故障：保存来源凭据失败");
      for (const change of changes) {
        if (change.action === "delete") {
          keys.delete(change.prefix);
          continue;
        }
        const seq = ++revisionSeq;
        keys.set(change.prefix, { key: change.key ?? "", revision: `rev-${change.prefix}-${seq}`, seq });
      }
      if (req.write_settings) {
        if (fault === "settings-write") throw new Error("注入故障：保存设置文件失败");
        settings = req.settings_text;
      }
    } catch (error) {
      keys.clear();
      for (const [prefix, entry] of beforeKeys) keys.set(prefix, entry);
      settings = beforeSettings;
      throw error;
    }
    const configured: Record<string, boolean> = {};
    const revisions: Record<string, string> = {};
    for (const prefix of req.prefixes) {
      const entry = keys.get(prefix);
      configured[prefix] = Boolean(entry && entry.key);
      revisions[prefix] = entry && entry.key ? entry.revision : "";
    }
    return { settings_written: req.write_settings, configured, revisions };
  }

  function committedBaseUrl(prefix: string): string | null {
    const parsed = parseSettings(settings);
    if (parsed.kind !== "ok") return null;
    const source = parsed.settings.model_sources.find((item) => item.prefix === prefix);
    return source ? normalizeSourceBaseUrl(source.base_url) : null;
  }

  async function requestForSource(url: string, method: string, _headers: Record<string, string>, _body: string, prefix: string, draftApiKey: string): Promise<DesktopGatewayResponse> {
    const isDraft = draftApiKey.trim().length > 0;
    const suffix = "/v1/models";
    let observedBase: string;
    if (isDraft) {
      if (method !== "GET" || !url.endsWith("/models")) throw new Error("草稿探测只允许 GET 模型列表");
      const baseFromUrl = url.endsWith(suffix) ? url.slice(0, -suffix.length) : url;
      observedBase = normalizeSourceBaseUrl(baseFromUrl);
    } else {
      const base = committedBaseUrl(prefix);
      if (base === null) throw new Error(`来源 "${prefix}" 未配置`);
      if (url !== gatewayEndpoint(base, MODELS_PATH)) throw new Error("请求地址与已提交来源地址不匹配");
      const entry = keys.get(prefix);
      if (!entry || !entry.key) throw new Error(`来源 "${prefix}" 未配置 API 密钥`);
      observedBase = base;
    }
    observations.push({ prefix, baseUrl: observedBase, credential: isDraft ? "draft" : "stored" });
    const outcome = probeQueue.shift() ?? { ok: true, ids: [] as string[] };
    if (!outcome.ok) {
      if (outcome.category === "network") throw new Error(outcome.message);
      return { status: outcome.status ?? 500, headers: { "content-type": "application/json" }, body: JSON.stringify({ error: { message: outcome.message } }) };
    }
    return { status: 200, headers: { "content-type": "application/json" }, body: JSON.stringify({ data: outcome.ids.map((id) => ({ id })) }) };
  }

  const coordinator = createUiStateCoordinator({ readUiState: local.readUiState, writeUiState: async (text) => { await local.writeUiState(text); } });
  const port = createDesktopModelSourcesPort({
    local,
    gateway: {
      hasApiKey: async (prefix) => {
        if (faultCredentialFactOnce.get(prefix) === "exists") {
          faultCredentialFactOnce.delete(prefix);
          throw new Error("读取来源凭据状态失败（注入）");
        }
        if (faultCredentialFacts.get(prefix) === "exists") throw new Error("读取来源凭据状态失败（注入）");
        return Boolean(keys.get(prefix)?.key);
      },
      sourceCredentialRevision: async (prefix) => {
        if (faultCredentialFactOnce.get(prefix) === "revision") {
          faultCredentialFactOnce.delete(prefix);
          throw new Error("读取来源凭据修订失败（注入）");
        }
        if (faultCredentialFacts.get(prefix) === "revision") throw new Error("读取来源凭据修订失败（注入）");
        return keys.get(prefix)?.key ? (keys.get(prefix) as { revision: string }).revision : "";
      },
      applySourceSettings,
      requestForSource,
    },
    favorites: coordinator.favorites,
    now: () => new Date("2026-12-30T12:00:00.000Z"),
    logConnection: (fields) => { logs.push(fields); },
  });

  return {
    port,
    failNextCommit: (fault) => { faultCommit = fault; },
    failNextSettingsRead: () => { faultSettingsRead = true; },
    failNextCacheRead: () => { faultCacheRead = true; },
    failNextCacheWrite: () => { faultCacheWrite = true; },
    failNextUiRead: () => { faultUiRead = true; },
    failNextUiWrite: () => { faultUiWrite = true; },
    failCredentialFact: (prefix, kind) => { faultCredentialFacts.set(prefix, kind); },
    failCredentialFactOnce: (prefix, kind) => { faultCredentialFactOnce.set(prefix, kind); },
    seedSettings: (text) => { settings = text; },
    seedCache: (text) => { cache = text; },
    seedUiState: (text) => { uiText = text; },
    settingsText: () => settings,
    cacheText: () => cache,
    uiStateText: () => uiText,
    queueProbe: (outcome) => { probeQueue.push(outcome); },
    probeLog: () => observations,
    logEntries: () => logs,
  };
}
