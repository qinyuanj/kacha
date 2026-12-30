import {
  PortError, portFailureOf, type BrowserOptions, type ClipboardContent, type DiagnosticsOutcome,
  type DiagnosticsPackOutcome, type FeedbackAuthStart, type FeedbackAuthStatus, type FeedbackOutcome,
  type FeedbackListOutcome, type FeedbackReadSpec, type FeedbackSpec, type FeedbackThreadOutcome,
  type ImageCopyFailure, type ImageCopyResult, type ImageInfo, type LogKind,
  type MediaStore, type PickedVideo, type RecycleEntry, type SaveCopyOutcome, type ShellFeatures, type ShellPort,
  type UpdatePort, type UsageCandidate,
} from "./port";
import type { PackEntryFact, PackExportSpec } from "../core/boardPack";
import type { ThemeChoice } from "../core/theme";
import { installPageInputTakeover, isEditableTarget } from "./pageInput";
import { base64Of, base64ToBytes } from "../core/base64";
import { bytesToFile, clipboardContentOf, extensionOf } from "./desktopClipboard";
import { sha256Hex } from "../core/sha256";
import { IMPORTED_REFERENCES_DIR } from "../core/boardPack";
import { sniffImage } from "../core/taskDir";
import { joinPath, toRootRelative } from "../core/paths";
import {
  checked, desktopBoardStore, desktopDataRootStore, desktopFileStore, desktopMediaStore,
  desktopMetaStore, desktopUpdateStore, desktopUsageStore, localRun, unavailableUpdateStore,
} from "./desktopStores";
import { createDesktopPack } from "./desktopPack";
import { imageCodec } from "./imageCodec";
import { composeOverlay } from "./overlay";
import { createDesktopVideoPosterExtractor } from "./videoPoster";
import { createGatewayPorts } from "./desktopGateway";
import { createDesktopModelSourcesPort } from "./desktopModelSources";
import { createUiStateCoordinator } from "./uiStateCoordinator";
import { DEFAULT_SETTINGS } from "../core/settings";
import { FEEDBACK_FAILURE_MESSAGES, FEEDBACK_READ_FAILED } from "../core/feedback";

export interface DesktopOutcome { ok: boolean; kind: string; message: string; version: string }
export interface DesktopBoardListing {
  boards: { name: string; path: string; archived: boolean; bytes: number | null }[];
  slots: { used: number; total: number };
  size_lines: { warn: number; alert: number };
}
export interface DesktopInfo {
  version: string; user_data_root: string; board_root: string;
  features: { update?: boolean; feedback?: boolean };
}
export interface DesktopPickedImage { name: string; data: string }
export interface DesktopPickedVideoOutcome extends DesktopOutcome { path: string; name: string; sha256: string }
export interface DesktopLocalBridge {
  readBoard(path: string): Promise<{ main: string | null; bak: string | null; version: string | null }>;
  writeBoard(path: string, text: string, options: { version?: string; create_only?: boolean }): Promise<DesktopOutcome>;
  listBoardNames(dir: string): Promise<string[]>;
  listBoards(): Promise<DesktopBoardListing>;
  renameBoard(from: string, to: string, version?: string): Promise<DesktopOutcome>;
  renameBoardText(from: string, to: string, version: string, text: string): Promise<DesktopOutcome>;
  deleteBoard(path: string, version?: string): Promise<DesktopOutcome>;
  archiveBoard(from: string, to: string, version?: string): Promise<DesktopOutcome>;
  unarchiveBoard(from: string, to: string): Promise<DesktopOutcome>;
  readFile(path: string): Promise<string>;
  pickImages(multiple: boolean): Promise<DesktopPickedImage[]>;
  pickVideo(): Promise<DesktopPickedVideoOutcome>;
  writeNewFileBase64(path: string, data: string): Promise<DesktopOutcome>;
  saveCopyAs(path: string): Promise<DesktopOutcome>;
  saveResult(path: string): Promise<DesktopOutcome>;
  openTaskDir(path: string): Promise<DesktopOutcome>;
  isFile(path: string): Promise<boolean>;
  listDir(path: string): Promise<{ name: string; is_dir: boolean }[]>;
  fileSha256(path: string): Promise<string>;
  inspectImage(path: string): Promise<ImageInfo>;
  /** 缺失返回 null；存在但零字节返回 ""；其它读取错误拒绝。 */
  readSettings(): Promise<string | null>;
  writeSettings(text: string): Promise<DesktopOutcome>;
  readUiState(): Promise<string | null>;
  writeUiState(text: string): Promise<DesktopOutcome>;
  readModelsCache(): Promise<string | null>;
  writeModelsCache(text: string): Promise<DesktopOutcome>;
  readCapabilityOverride(): Promise<string | null>;
}
export interface DesktopClipboardSnapshot { kind: string; text: string; images: string[]; reason: string; formats: string[] }
export interface DesktopImageCopy { ok: boolean; kind: string; message: string; container?: string; bytes: number }
export interface DesktopTextCopy { ok: boolean; kind: string; message: string }
export interface DesktopClipboardBridge {
  read(): Promise<DesktopClipboardSnapshot>;
  copyImage(path: string, format: string): Promise<DesktopImageCopy>;
  writeText(text: string): Promise<DesktopTextCopy>;
}
export interface DesktopPackProgress { step: string; done: number; total: number; detail: string; bytes_done: number; bytes_total: number }
export interface DesktopPackOutcome {
  ok: boolean; kind: string; step: string; message: string;
  report?: { outcomes: { path: string; outcome: string }[]; bytes: number; boards: string[]; imported: number; skipped: number; conflicts: string[]; missing: string[]; message: string } | null;
}
export interface DesktopPackSnapshot { running: boolean; progress: DesktopPackProgress; outcome: DesktopPackOutcome | null }
export interface DesktopExportOutcome { ok: boolean; kind: string; step: string; message: string; result?: { task_dirs: number; bytes: number } | null }
export interface DesktopExportSnapshot { running: boolean; progress: DesktopPackProgress; outcome: DesktopExportOutcome | null }
export interface DesktopExportTarget { path: string; overwrite: boolean }
export interface DesktopPackBridge {
  pick(): Promise<string>;
  start(path: string): Promise<DesktopPackOutcome>;
  snapshot(): Promise<DesktopPackSnapshot>;
  cancel(): Promise<void>;
  pickExport(name: string): Promise<DesktopExportTarget>;
  facts(spec: Pick<PackExportSpec, "task_dirs" | "files">): Promise<PackEntryFact[]>;
  exportPack(target: string, spec: PackExportSpec, overwrite: boolean): Promise<DesktopExportOutcome>;
  exportSnapshot(): Promise<DesktopExportSnapshot>;
  cancelExport(): Promise<void>;
}
export interface DesktopUsage {
  total_bytes: number; boards_bytes: number; meta_bytes: number; last_access: number;
  by_date: { date: string; bytes: number }[];
  unreferenced: UsageCandidate[] | null; unreadable_board: string | null;
  limit_bytes: number | null; limit_level: "" | "warn" | "alert" | null;
}
export interface DesktopUsageOutcome { ok: boolean; kind: string; message: string }
export interface DesktopCleanupResult extends DesktopUsageOutcome { moved: UsageCandidate[]; skipped: string[]; failed: string[] }
export interface DesktopUsageBridge {
  usage(): Promise<DesktopUsage>;
  cleanup(dirs: string[]): Promise<DesktopCleanupResult>;
  setLimit(bytes: number): Promise<DesktopUsageOutcome>;
  recycle(): Promise<RecycleEntry[]>;
  restore(id: string): Promise<DesktopUsageOutcome>;
  purgeExpired(): Promise<DesktopUsageOutcome>;
}
export interface DesktopGatewayResponse { status: number; headers: Record<string, string>; body: string; body_base64?: string }
export interface DesktopDownloadRequest {
  url: string;
  headers?: Record<string, string>;
  target_path: string;
  max_bytes?: number;
  download_id?: string;
  /** 目标模型来源前缀；非空时由 Go 按已保存来源凭据注入鉴权头。 */
  source_prefix?: string;
  /** 提交/续查入队时冻结的来源基础地址；Go 精确比对当前配置。 */
  expected_base_url?: string;
  /** 提交/续查入队时冻结的不透明凭据修订；Go 精确比对当前密钥修订。 */
  expected_credential_revision?: string;
}
export interface DesktopDownloadOutcome {
  ok: boolean;
  kind: string;
  message: string;
  status?: number;
  bytes?: number;
  format?: string;
}
export interface DesktopSourceKeyChange {
  prefix: string;
  action: "replace" | "delete";
  key?: string;
}
export interface DesktopSourceSettingsRequest {
  write_settings: boolean;
  settings_text: string;
  changes: DesktopSourceKeyChange[];
  prefixes: string[];
}
export interface DesktopSourceSettingsResult {
  settings_written: boolean;
  configured: Record<string, boolean>;
  revisions?: Record<string, string>;
}
export interface DesktopGatewayBridge {
  request(url: string, method: string, headers: Record<string, string>, body?: string): Promise<DesktopGatewayResponse>;
  /** 带来源请求：draftApiKey 非空只允许该次测连使用；为空时由 Go 按已保存来源注入 Bearer。 */
  requestForSource(url: string, method: string, headers: Record<string, string>, body: string, sourcePrefix: string, draftApiKey: string): Promise<DesktopGatewayResponse>;
  /** 已保存来源的冻结快照请求：Go 校验当前地址与不透明凭据修订均匹配预期，再注入鉴权。 */
  requestForFrozenSource(url: string, method: string, headers: Record<string, string>, body: string, sourcePrefix: string, expectedBaseUrl: string, expectedCredentialRevision: string): Promise<DesktopGatewayResponse>;
  downloadToFile(req: DesktopDownloadRequest): Promise<DesktopDownloadOutcome>;
  cancelDownload(downloadId: string): Promise<boolean>;
  hasApiKey(sourcePrefix: string): Promise<boolean>;
  /** 返回已保存来源密钥的不透明修订标识（不暴露明文）；无密钥为空串。 */
  sourceCredentialRevision(sourcePrefix: string): Promise<string>;
  writeApiKeyForSource(sourcePrefix: string, key: string): Promise<void>;
  deleteApiKeyForSource(sourcePrefix: string): Promise<void>;
  /** 事务性提交 settings.json 与多来源 DPAPI 密钥变更，任一失败均回滚。 */
  applySourceSettings(req: DesktopSourceSettingsRequest): Promise<DesktopSourceSettingsResult>;
}
export interface DesktopDiagnosticsOutcome { ok: boolean; kind: string; message: string; bytes: number }
export interface DesktopDiagnosticsBundle { ok: boolean; kind: string; message?: string; name: string; data: string; bytes: number }
export interface DesktopDiagnosticsBridge {
  log(kind: string, fields: Record<string, string>): void;
  export(): Promise<DesktopDiagnosticsOutcome>;
  pack(): Promise<DesktopDiagnosticsBundle>;
}
export interface DesktopUpdateStatus {
  phase: string; current: string; version: string; notes: string; page_url: string;
  downloaded: number; total: number; verified: boolean; installable: boolean; error: string; checked_at: string;
}
export interface DesktopUpdateBridge {
  status(): Promise<DesktopUpdateStatus>;
  check(): Promise<void>;
  install(): Promise<void>;
}
export interface DesktopDataRootStatus { root: string; moving: boolean; done: number; total: number }
export interface DesktopDataRootOutcome { ok: boolean; kind: string; message: string; root: string; files: number; bytes: number }
export interface DesktopDataRootBridge {
  status(): Promise<DesktopDataRootStatus>;
  pick(): Promise<string>;
  move(target: string): Promise<DesktopDataRootOutcome>;
}
export interface DesktopFeedbackBridge {
  send(spec: FeedbackSpec): Promise<FeedbackOutcome>;
  authStatus(): Promise<FeedbackAuthStatus>;
  authStart(): Promise<FeedbackAuthStart>;
  authReset(): Promise<void>;
  contributors(): Promise<string[]>;
  listMine(force: boolean): Promise<FeedbackListOutcome>;
  thread(number: number): Promise<FeedbackThreadOutcome>;
  markRead(spec: FeedbackReadSpec): Promise<void>;
}
export interface DesktopBridge {
  info(): Promise<DesktopInfo>;
  setTheme?(choice: ThemeChoice): Promise<void>;
  local: DesktopLocalBridge;
  clipboard: DesktopClipboardBridge;
  pack: DesktopPackBridge;
  gateway: DesktopGatewayBridge;
  diagnostics: DesktopDiagnosticsBridge;
  usage: DesktopUsageBridge;
  update?: DesktopUpdateBridge;
  dataRoot: DesktopDataRootBridge;
  feedback: DesktopFeedbackBridge;
}
export interface DesktopShell { readonly port: ShellPort; readonly info: DesktopInfo }

const COPY_FAILURE_BY_GO: Record<string, ImageCopyFailure> = { unsupported: "unsupported", invalid: "invalid", busy: "busy", failed: "failed" };

async function uploadReference(local: DesktopLocalBridge, userRoot: string, file: File) {
  const bytes = new Uint8Array(await file.arrayBuffer());
  const sha = await sha256Hex(bytes);
  const abs = joinPath(joinPath(userRoot, IMPORTED_REFERENCES_DIR), sha + "." + (sniffImage(bytes)?.ext ?? extensionOf(file)));
  try {
    checked(await local.writeNewFileBase64(abs, base64Of(bytes)));
  } catch (e) {
    if (portFailureOf(e).kind !== "alreadyExists") throw e;
  }
  return { path: toRootRelative(userRoot, abs), sha256: sha };
}

async function pickLocalImages(local: DesktopLocalBridge, multiple: boolean): Promise<File[]> {
  return (await localRun(() => local.pickImages(multiple))).map((image) => {
    const bytes = base64ToBytes(image.data);
    return bytesToFile(bytes, image.name, sniffImage(bytes)?.mediaType ?? "");
  });
}

async function pickLocalVideo(local: DesktopLocalBridge): Promise<PickedVideo | null> {
  const outcome = await localRun(() => local.pickVideo());
  if (outcome.kind === "cancelled") return null;
  if (!outcome.ok) checked(outcome);
  return { path: outcome.path, name: outcome.name, sha256: outcome.sha256 };
}

async function saveThroughLocal(fn: () => Promise<DesktopOutcome>): Promise<SaveCopyOutcome> {
  const outcome = await localRun(fn);
  if (outcome.kind === "cancelled") return { kind: "cancelled" };
  if (!outcome.ok) checked(outcome);
  return { kind: "saved" };
}

async function copyImage(clipboard: DesktopClipboardBridge, absPath: string, format: string): Promise<ImageCopyResult> {
  const outcome = await localRun(() => clipboard.copyImage(absPath, format));
  if (outcome.ok) return { ok: true };
  const reason = COPY_FAILURE_BY_GO[outcome.kind] ?? "failed";
  return outcome.container ? { ok: false, reason, detail: outcome.container } : { ok: false, reason };
}

async function copyText(clipboard: DesktopClipboardBridge, text: string): Promise<void> {
  const outcome = await localRun(() => clipboard.writeText(text));
  if (!outcome.ok) {
    throw new PortError({ kind: "failed", code: outcome.kind || "failed", message: outcome.message || "复制文本失败：系统剪贴板没有写进去", status: 0 });
  }
}

function logFields(fields: Record<string, unknown>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(fields)) {
    out[k] = typeof v === "string" ? v : v == null ? "" : typeof v === "object" ? JSON.stringify(v) : String(v);
  }
  return out;
}

function diagnosticsOutcomeOf(o: DesktopDiagnosticsOutcome): DiagnosticsOutcome {
  if (o.ok) return { kind: "saved", bytes: o.bytes };
  if (o.kind === "cancelled") return { kind: "cancelled" };
  return { kind: "failed", message: o.message || "导出诊断包失败" };
}

function degradedFeedbackList(): FeedbackListOutcome {
  return {
    ok: false, kind: "unreachable", message: FEEDBACK_READ_FAILED, identity_ready: false,
    from_cache: false, degraded: true, items: [], unread_count: 0, needs_info_count: 0,
  };
}

function unavailableFeedbackList(): FeedbackListOutcome {
  return {
    ok: false, kind: "unavailable", message: FEEDBACK_FAILURE_MESSAGES.unavailable, identity_ready: false,
    from_cache: false, degraded: true, items: [], unread_count: 0, needs_info_count: 0,
  };
}

function unavailableFeedbackThread(number: number): FeedbackThreadOutcome {
  return {
    ok: false, kind: "unavailable", message: FEEDBACK_FAILURE_MESSAGES.unavailable, number, title: "", body: "",
    html_url: "", status: "queued", status_label: "", created_at: "", updated_at: "", comments: [],
  };
}

function degradedFeedbackThread(number: number): FeedbackThreadOutcome {
  return {
    ok: false, kind: "unreachable", message: FEEDBACK_READ_FAILED, number, title: "", body: "",
    html_url: "", status: "queued", status_label: "", created_at: "", updated_at: "", comments: [],
  };
}

function normalizeMineOutcome(result: FeedbackListOutcome | null | undefined): FeedbackListOutcome {
  if (!result || typeof result !== "object") return degradedFeedbackList();
  return { ...degradedFeedbackList(), ...result, items: Array.isArray(result.items) ? result.items : [] };
}

function normalizeThreadOutcome(number: number, result: FeedbackThreadOutcome | null | undefined): FeedbackThreadOutcome {
  if (!result || typeof result !== "object") return degradedFeedbackThread(number);
  return { ...degradedFeedbackThread(number), ...result, comments: Array.isArray(result.comments) ? result.comments : [] };
}

async function readFeedbackList(bridge: DesktopFeedbackBridge, force: boolean): Promise<FeedbackListOutcome> {
  try { return normalizeMineOutcome(await bridge.listMine(force)); } catch { return degradedFeedbackList(); }
}

async function readFeedbackThread(bridge: DesktopFeedbackBridge, number: number): Promise<FeedbackThreadOutcome> {
  try { return normalizeThreadOutcome(number, await bridge.thread(number)); } catch { return degradedFeedbackThread(number); }
}

async function readContributors(bridge: DesktopFeedbackBridge): Promise<string[]> {
  try {
    const names = await bridge.contributors();
    return Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [];
  } catch {
    return [];
  }
}

function desktopFeedback(bridge: DesktopFeedbackBridge, enabled: boolean): ShellPort["feedback"] {
  if (!enabled) {
    return {
      send: async () => ({ ok: false, kind: "unavailable", message: FEEDBACK_FAILURE_MESSAGES.unavailable }),
      authStatus: () => bridge.authStatus(),
      authStart: () => bridge.authStart(),
      authReset: () => bridge.authReset(),
      contributors: async () => [],
      listMine: async () => unavailableFeedbackList(),
      thread: async (number) => unavailableFeedbackThread(number),
      markRead: async () => undefined,
    };
  }
  return {
    send: (spec) => bridge.send(spec),
    authStatus: () => bridge.authStatus(),
    authStart: () => bridge.authStart(),
    authReset: () => bridge.authReset(),
    contributors: () => readContributors(bridge),
    listMine: (options) => readFeedbackList(bridge, options?.force === true),
    thread: (number) => readFeedbackThread(bridge, number),
    markRead: (spec) => bridge.markRead(spec),
  };
}

function desktopUi(bridge: DesktopBridge, info: DesktopInfo, desktopPack: ReturnType<typeof createDesktopPack>): ShellPort["ui"] {
  return {
    ask: (message, _options?: BrowserOptions) => Promise.resolve(window.confirm(message)),
    message: (text, _options?: BrowserOptions) => { window.alert(text); return Promise.resolve(); },
    onPackProgress: async (handler) => desktopPack.onProgress(handler),
    openExternal: (url) => { window.open(url, "_blank", "noopener"); },
    version: () => Promise.resolve(info.version),
    log: (kind: LogKind, fields) => bridge.diagnostics.log(kind, logFields(fields)),
    exportDiagnostics: () => bridge.diagnostics.export().then(diagnosticsOutcomeOf),
    diagnosticsPack: async (): Promise<DiagnosticsPackOutcome> => {
      const r = await bridge.diagnostics.pack();
      if (!r.ok || r.kind !== "saved" || !r.data) return { kind: "failed", message: r.message || "诊断包生成失败，请重试" };
      return { kind: "saved", name: r.name || "diagnostics.zip", contentType: "application/zip", data: r.data };
    },
    isEditableTarget,
    installInputTakeover: installPageInputTakeover,
    setNativeTheme: async (choice: ThemeChoice) => { await bridge.setTheme?.(choice); },
  };
}

export async function createDesktopPort(bridge: DesktopBridge): Promise<DesktopShell> {
  const info = await bridge.info();
  const { local, clipboard } = bridge;
  const features: ShellFeatures = {
    update: bridge.update !== undefined && (info.features.update ?? false),
    feedback: bridge.feedback !== undefined && (info.features.feedback ?? false),
  };
  const files = desktopFileStore(local);
  const meta = desktopMetaStore(local);
  const desktopPack = createDesktopPack(bridge);
  const gatewayPorts = createGatewayPorts(bridge);
  const uiState = createUiStateCoordinator({
    readUiState: () => meta.readUiState(),
    writeUiState: (text) => meta.writeUiState(text),
  });
  const modelSources = createDesktopModelSourcesPort({
    local,
    gateway: bridge.gateway,
    favorites: uiState.favorites,
    now: () => new Date(),
    logConnection: (fields) => bridge.diagnostics.log("connection", logFields(fields)),
  });
  const update: UpdatePort = features.update && bridge.update ? desktopUpdateStore(bridge.update) : unavailableUpdateStore();

  const media: MediaStore = {
    ...desktopMediaStore(info.user_data_root),
    pickPackFile: () => desktopPack.pickPackFile(),
    pickImages: (multiple) => pickLocalImages(local, multiple),
    pickVideo: () => pickLocalVideo(local),
    uploadReference: (file) => uploadReference(local, info.user_data_root, file),
    readClipboard: async (): Promise<ClipboardContent | null> => clipboardContentOf(await localRun(() => clipboard.read())),
    copyText: (text) => copyText(clipboard, text),
    copyImage: (absPath, format = "") => copyImage(clipboard, absPath, format),
    saveCopyAs: (absPath) => saveThroughLocal(() => local.saveCopyAs(absPath)),
    downloadImage: (absPath) => saveThroughLocal(() => local.saveResult(absPath)),
    openTaskDir: async (absPath) => { checked(await localRun(() => local.openTaskDir(absPath))); },
  };

  const port: ShellPort = {
    userRoot: info.user_data_root,
    features,
    board: desktopBoardStore(local, info.user_data_root),
    files,
    meta,
    media,
    pack: desktopPack.store,
    ui: desktopUi(bridge, info, desktopPack),
    usage: desktopUsageStore(bridge.usage),
    update,
    dataRoot: desktopDataRootStore(bridge.dataRoot),
    feedback: desktopFeedback(bridge.feedback, features.feedback),
    uiState,
    core: {
      taskFs: { writeNewFile: files.writeNewFile, readFile: files.readFile },
      runDeps: {
        imageCodec, composeOverlay, writeNewFile: files.writeNewFile, readFile: files.readFile, isFile: files.isFile,
        fetch: gatewayPorts.fetch, downloadToFile: gatewayPorts.downloadToFile,
        extractVideoPoster: createDesktopVideoPosterExtractor(info.user_data_root),
        now: () => new Date(),
        schedule: (ms, fn) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
      },
      relocateFs: { listDir: files.listDir, isFile: files.isFile, sha256: files.sha256 },
      packFs: { isFile: files.isFile, sha256: files.sha256 },
      imageProbe: { inspectImage: files.inspectImage },
      modelSources,
      settingsPorts: {
        ...gatewayPorts,
        readSettings: meta.readSettings,
        defaultBaseUrl: () => Promise.resolve(DEFAULT_SETTINGS.base_url),
        writeSettings: meta.writeSettings,
        readModelsCache: meta.readModelsCache,
        writeModelsCache: meta.writeModelsCache,
        now: () => new Date(),
        log: (kind, fields) => bridge.diagnostics.log(kind, logFields(fields)),
      },
    },
  };

  return { port, info };
}
