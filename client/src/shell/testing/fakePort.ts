// 内存壳端口替身：与桌面适配器同形，一般失败抛类型化 PortError；contributors 按端口契约静默兑现空数组。
import type { ImportOptions, ImportResult } from "../../core/boardPack";
import type { DownloadToFileLike, DownloadToFileRequest, DownloadToFileResult } from "../../core/run";
import type { VideoPosterExtractor } from "../../core/videoPoster";
import { sha256Hex } from "../../core/sha256";
import { FEEDBACK_FAILURE_MESSAGES } from "../../core/feedback";
import type { ThemeChoice } from "../../core/theme";
import { emptySnapshot, type UpdateSnapshot } from "../../core/update";
import { DEFAULT_SOURCE_PREFIX, isModelSourceProtocol, validateSourceBaseUrl, validateSourcePrefix } from "../../core/modelSources";
import {
  PortError, type BoardListing, type BoardStore, type BoardTexts, type BoardWriteOptions,
  type BrowserOptions, type ClipboardContent, type CorePorts, type DataRootMoveResult,
  type DataRootStatus, type DataRootStore, type DiagnosticsOutcome, type DiagnosticsPackOutcome,
  type FeedbackAuthStart, type FeedbackAuthStatus, type FeedbackListOutcome, type FeedbackOutcome,
  type FeedbackReadSpec, type FeedbackSpec, type FeedbackThreadOutcome,
  type FileStore, type ImageCopyResult, type ImageInfo, type MediaStore, type MetaStore,
  type PackStore, type PickedVideo, type PortFailureKind, type ShellPort, type UiStore, type UpdatePort, type UsagePort,
} from "../port";
import { createUiStateCoordinator } from "../uiStateCoordinator";
import { modelSourcesPortFromSettings } from "./settingsPortsModelSources";

export interface FakeBoard { path: string; main: string | null; bak?: string | null; version: string | null; archived?: boolean; bytes?: number | null }

export type FakeImportOutcome =
  | { kind: "done"; summary: { imported: number; skipped: number; conflicts: string[]; message: string }; written: string[]; writeError?: string | null }
  | { kind: "partial"; message: string; conflicts: string[] }
  | { kind: "failed"; error: string }
  | { kind: "slotsFull"; message: string }
  | { kind: "corrupt"; reason: string }
  | { kind: "newer"; message: string }
  | { kind: "cancelled" };

export interface FakePortOptions {
  userRoot?: string;
  boards?: FakeBoard[];
  clipboard?: ClipboardContent | null;
  copyImage?: ImageCopyResult | ((absPath: string, format?: string) => ImageCopyResult);
  pickImages?: File[][];
  pickVideos?: (PickedVideo | null)[];
  pickPackFiles?: (File | null)[];
  imports?: FakeImportOutcome[];
  writeFailures?: Map<string, PortFailureKind>;
  renameFailures?: Map<string, PortFailureKind>;
  updateDisabled?: boolean;
  feedbackDisabled?: boolean;
  nativeThemeFailure?: true;
  slots?: { used: number; total: number };
  files?: Record<string, Uint8Array>;
  dirs?: string[];
  diagnosticsOutcome?: DiagnosticsOutcome;
  update?: UpdateSnapshot;
  updateInstallFailure?: PortFailureKind;
  pickTargets?: string[];
  moveFailure?: PortFailureKind;
  moveFiles?: number;
  feedbackOutcome?: FeedbackOutcome;
  feedbackAuthStatus?: FeedbackAuthStatus;
  feedbackAuthStart?: FeedbackAuthStart;
  /** 注入底层复位等待或失败：替身原样等待 Promise、原样透传拒绝，调用计数仍按每次调用递增。 */
  feedbackAuthReset?: () => Promise<void> | void;
  feedbackSend?: (spec: FeedbackSpec) => Promise<FeedbackOutcome> | FeedbackOutcome;
  feedbackContributors?: string[] | (() => Promise<string[]> | string[]);
  feedbackList?: FeedbackListOutcome | ((force?: boolean) => Promise<FeedbackListOutcome> | FeedbackListOutcome);
  feedbackThread?: FeedbackThreadOutcome | ((number: number) => Promise<FeedbackThreadOutcome> | FeedbackThreadOutcome);
  feedbackMarkRead?: (spec: FeedbackReadSpec) => Promise<void> | void;
  diagnosticsPackOutcome?: DiagnosticsPackOutcome;
  downloadToFile?: DownloadToFileLike;
  extractVideoPoster?: VideoPosterExtractor;
  /** 已配置密钥的来源前缀（只模拟“是否已配置”，不会读取明文）。 */
  configuredSources?: string[];
}

export interface FakeCalls {
  write: { path: string; text: string; options?: BoardWriteOptions }[];
  read: string[];
  rename: { from: string; to: string; version?: string }[];
  renameText: { from: string; to: string; text: string; version?: string }[];
  remove: { path: string; version?: string }[];
  archive: { from: string; to: string; version?: string }[];
  unarchive: { from: string; to: string }[];
  import: { file: File; options: ImportOptions }[];
  updateCheck: number;
  updateInstall: number;
  copyImage: { path: string; format?: string }[];
  copyText: string[];
  pickImages: { multiple: boolean; files: File[] }[];
  pickVideo: (PickedVideo | null)[];
  pickPackFile: (File | null)[];
  saveCopyAs: string[];
  openTaskDir: string[];
  log: { kind: string; fields: Record<string, unknown> }[];
  uploadReference: File[];
  inspectImage: string[];
  list: number;
  uiStateWrites: string[];
  ask?: boolean;
  messages?: string[];
  openExternal?: string[];
  downloadImage?: string[];
  writeNewFile?: { absPath: string; bytes: Uint8Array }[];
  exportDiagnostics: number;
  feedbackAuthStart?: number;
  feedbackAuthReset?: number;
  feedback: FeedbackSpec[];
  feedbackList: { force: boolean }[];
  feedbackThread: number[];
  feedbackMarkRead: FeedbackReadSpec[];
  diagnosticsPack: number;
  moveTargets?: string[];
  dataRootRoot?: string;
  nativeTheme: ThemeChoice[];
  downloadToFile: DownloadToFileRequest[];
  hasApiKey: string[];
  credentialRevision: string[];
  writeApiKeyForSource: { prefix: string; key: string }[];
  deleteApiKeyForSource: string[];
}

export type FakePort = ShellPort & { calls: FakeCalls };

const DEFAULT_FEEDBACK: FeedbackOutcome = { ok: true, kind: "ok", message: "已提交 #17", number: 17, url: "https://gitea.test/kacha-feedback/issues/17" };
const fakeErr = (kind: PortFailureKind, message: string = kind) => new PortError({ kind, code: kind, message, status: kind === "conflict" ? 409 : 0 });
const normPath = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");

// 真实 desktopGateway 经 localRun 把 Go 绑定返回的普通错误折成 failed/local，
// 来源密钥/设置校验失败走同一条 RPC 错误路径。
const sourceFailure = (message: string): PortError => new PortError({ kind: "failed", code: "local", message, status: 0 });
const asSourceFailure = (error: unknown): PortError =>
  error instanceof PortError ? error : sourceFailure(error instanceof Error ? error.message : String(error));

const INVALID_SOURCE_PREFIX = "模型来源前缀无效：只能由小写字母、数字和中划线组成";

function assertSourcePrefix(prefix: string): void {
  if (typeof prefix !== "string" || validateSourcePrefix(prefix) !== null) throw sourceFailure(INVALID_SOURCE_PREFIX);
}

/** 与 Go gateway.parseSourceBaseURL 同判据，并复用客户端共享的 LAN/HTTPS 主机规则；内置 lzxsvn 保留旧 HTTP 例外。 */
function settingsSourceBaseUrlError(raw: string, allowLegacyHttp = false): string | null {
  const text = raw.trim();
  if (!text) return "来源基础地址为空";
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(text);
  if (!schemeMatch) return "来源基础地址格式无效";
  const rawScheme = schemeMatch[1]!;
  const scheme = rawScheme.toLowerCase();
  if (scheme !== "http" && scheme !== "https") return "来源只支持 HTTP 或 HTTPS 地址";
  if (text.slice(rawScheme.length, rawScheme.length + 3) !== "://") return "来源地址缺少主机名";
  if (/[\u0000-\u001f\u007f]/.test(text)) return "来源基础地址格式无效";
  if (text.includes("?") || text.includes("#")) return "来源基础地址不能包含查询参数或片段";
  if (text.includes("\\")) return "来源基础地址路径无效";
  const afterScheme = text.slice(rawScheme.length + 3);
  const slash = afterScheme.indexOf("/");
  const authority = slash === -1 ? afterScheme : afterScheme.slice(0, slash);
  if (!authority) return "来源地址缺少主机名";
  if (slash !== -1) {
    const rawPath = afterScheme.slice(slash);
    if (rawPath.split("/").some((segment) => segment === "." || segment === "..")) return "来源基础地址路径无效";
  }
  const error = validateSourceBaseUrl(text);
  if (error && allowLegacyHttp && error.startsWith("公网来源必须使用 HTTPS")) return null;
  return error;
}

interface FakeSourceEntry { prefix: string; baseUrl: string; protocol: string }

/** 镜像 Go sourceSetting.UnmarshalJSON：逐项解析来源条目，enabled 只认精确小写布尔键。 */
function parseSettingsSourceEntries(rawSources: unknown): FakeSourceEntry[] {
  if (!Array.isArray(rawSources)) throw sourceFailure("设置内容无法解析");
  const parsed: FakeSourceEntry[] = [];
  for (const item of rawSources) {
    if (item === null) {
      parsed.push({ prefix: "", baseUrl: "", protocol: "" });
      continue;
    }
    if (typeof item !== "object" || Array.isArray(item)) throw sourceFailure("设置内容无法解析");
    const object = item as Record<string, unknown>;
    const stringField = (name: string): string => {
      const value = object[name];
      if (value === undefined || value === null) return "";
      if (typeof value !== "string") throw sourceFailure("设置内容无法解析");
      return value;
    };
    if (Object.prototype.hasOwnProperty.call(object, "enabled") && typeof object.enabled !== "boolean") {
      throw sourceFailure("设置内容无法解析");
    }
    parsed.push({ prefix: stringField("prefix"), baseUrl: stringField("base_url"), protocol: stringField("protocol") });
  }
  return parsed;
}

/** 镜像 Go gateway.validateSettingsSourceList。 */
function validateSettingsSourceEntries(entries: readonly FakeSourceEntry[]): string[] {
  if (entries.length === 0 || entries[0]!.prefix !== DEFAULT_SOURCE_PREFIX) {
    throw sourceFailure("内置 lzxsvn 来源必须存在且排在首位，不能删除或改名");
  }
  const seen = new Set<string>();
  for (const source of entries) {
    assertSourcePrefix(source.prefix);
    const key = source.prefix.toLowerCase();
    if (seen.has(key)) throw sourceFailure(`模型来源前缀重复：${source.prefix}`);
    seen.add(key);
    if (!isModelSourceProtocol(source.protocol)) throw sourceFailure(`来源 ${source.prefix} 的协议族不受支持`);
    const urlError = settingsSourceBaseUrlError(source.baseUrl, source.prefix === DEFAULT_SOURCE_PREFIX);
    if (urlError) throw sourceFailure(`来源 ${source.prefix}：${urlError}`);
  }
  return entries.map((source) => source.prefix);
}

/** 镜像 Go gateway.validateSettingsTextPayload，校验通过时返回 settings 中声明的来源前缀。 */
function settingsSourcePrefixes(text: string): string[] {
  if (typeof text !== "string" || text.trim() === "") throw sourceFailure("设置内容不能为空");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw sourceFailure("设置内容不是有效的 JSON 对象");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw sourceFailure("设置内容不是有效的 JSON 对象");
  const top = raw as Record<string, unknown>;
  const version = top.format_version;
  if (typeof version !== "number" || !Number.isInteger(version) || version !== 1) throw sourceFailure("设置格式版本不受支持");
  if (top.base_url !== undefined && top.base_url !== null && typeof top.base_url !== "string") throw sourceFailure("设置内容无法解析");
  if (typeof top.base_url === "string" && top.base_url.trim() !== "") {
    const urlError = settingsSourceBaseUrlError(top.base_url, true);
    if (urlError) throw sourceFailure(`旧团队网关基础地址无效：${urlError}`);
  }
  const rawSources = top.model_sources;
  if (rawSources === undefined || rawSources === null) throw sourceFailure("内置 lzxsvn 来源必须存在且排在首位，不能删除或改名");
  return validateSettingsSourceEntries(parseSettingsSourceEntries(rawSources));
}

/** 镜像 Go gateway.validateExistingSettingsPayload：覆盖前先确认现有 settings.json 仍合法。 */
function validateExistingSettingsForFake(text: string): void {
  if (typeof text !== "string" || text.trim() === "") throw sourceFailure("现有设置文件无法解析，已保留原文件");
  let raw: unknown;
  try {
    raw = JSON.parse(text);
  } catch {
    throw sourceFailure("现有设置文件无法解析，已保留原文件");
  }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw sourceFailure("现有设置文件无法解析，已保留原文件");
  const top = raw as Record<string, unknown>;
  const version = top.format_version;
  if (typeof version !== "number" || !Number.isInteger(version) || version < 1) throw sourceFailure("现有设置文件无法解析，已保留原文件");
  if (version > 1) throw sourceFailure(`现有设置由更新版本 ${version} 创建，当前版本不能覆盖`);
  if (top.concurrency !== undefined && top.concurrency !== null) {
    const concurrency = top.concurrency;
    if (typeof concurrency !== "number" || !Number.isInteger(concurrency)) throw sourceFailure("现有设置文件无法解析，已保留原文件");
    if (concurrency < 1 || concurrency > 10) throw sourceFailure("现有设置文件无效，已保留原文件");
  }
  if (top.base_url !== undefined && top.base_url !== null && typeof top.base_url !== "string") {
    throw sourceFailure("现有设置文件无法解析，已保留原文件");
  }
  // 与 Go json.RawMessage 一致：键存在即走来源列表校验（显式 null 是无效来源列表，不回退旧顶层地址）。
  if (Object.prototype.hasOwnProperty.call(top, "model_sources")) {
    let entries: FakeSourceEntry[];
    try {
      entries = parseSettingsSourceEntries(top.model_sources);
    } catch {
      throw sourceFailure("现有设置文件无效，已保留原文件");
    }
    if (entries.length === 0) throw sourceFailure("现有设置文件无效，已保留原文件");
    try {
      validateSettingsSourceEntries(entries);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      throw sourceFailure(`现有设置文件无效，已保留原文件：${message}`);
    }
    return;
  }
  if (top.base_url !== undefined && top.base_url !== null) {
    const urlError = settingsSourceBaseUrlError(top.base_url!, true);
    if (urlError) throw sourceFailure(`现有设置文件的团队网关基础地址无效，已保留原文件：${urlError}`);
  }
}

interface NormalizedSourceKeyChange {
  prefix: string;
  action: "replace" | "delete";
  key: string;
}

/** 镜像 Go gateway.normalizeSourceKeyChanges：校验全部输入、跳过空白 replace、同前缀后者生效且保留首次出现顺序。 */
function normalizeSourceKeyChangesForFake(changes: readonly unknown[]): NormalizedSourceKeyChange[] {
  const order: string[] = [];
  const byPrefix = new Map<string, NormalizedSourceKeyChange>();
  for (const item of changes) {
    if (typeof item !== "object" || item === null) throw sourceFailure("设置内容无法解析");
    const change = item as { prefix?: unknown; action?: unknown; key?: unknown };
    const prefix = typeof change.prefix === "string" ? change.prefix : "";
    assertSourcePrefix(prefix);
    const action = change.action;
    if (action === "replace") {
      const key = typeof change.key === "string" ? change.key : "";
      if (key.trim() === "") continue;
      if (!byPrefix.has(prefix)) order.push(prefix);
      byPrefix.set(prefix, { prefix, action: "replace", key });
    } else if (action === "delete") {
      if (!byPrefix.has(prefix)) order.push(prefix);
      byPrefix.set(prefix, { prefix, action: "delete", key: "" });
    } else {
      throw sourceFailure(`未知的来源密钥操作：${JSON.stringify(action)}`);
    }
  }
  return order.map((prefix) => byPrefix.get(prefix)!);
}

/** 镜像 Go gateway.collectRequestedPrefixes：先显式 prefixes，再补 settings 声明的来源，去重保序。 */
function collectRequestedPrefixes(explicit: readonly string[], settingsPrefixes: readonly string[] | null): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const prefix of explicit) {
    assertSourcePrefix(prefix);
    if (!seen.has(prefix)) {
      seen.add(prefix);
      out.push(prefix);
    }
  }
  if (settingsPrefixes) {
    for (const prefix of settingsPrefixes) {
      if (!seen.has(prefix)) {
        seen.add(prefix);
        out.push(prefix);
      }
    }
  }
  return out;
}

function toImportResult(o: FakeImportOutcome): ImportResult {
  if (o.kind === "done") return { kind: "done", summary: { ...o.summary }, written: o.written, writeError: o.writeError ?? null };
  if (o.kind === "partial") return { kind: "done", summary: { imported: 1, skipped: 1, conflicts: o.conflicts, message: o.message }, written: [], writeError: null };
  if (o.kind === "failed") return { kind: "commitFailed", error: o.error };
  return o;
}

export function createFakePort(options: FakePortOptions = {}): FakePort {
  const boards = new Map<string, FakeBoard>((options.boards ?? []).map((b) => [b.path, { ...b }]));
  const filesMap = new Map<string, Uint8Array>(Object.entries(options.files ?? {}));
  const extraDirs = new Set(options.dirs ?? []);
  const pickImages = [...(options.pickImages ?? [])];
  const pickVideos = [...(options.pickVideos ?? [])];
  const pickPacks = [...(options.pickPackFiles ?? [])];
  const imports = [...(options.imports ?? [])];
  const calls: FakeCalls = {
    write: [], read: [], rename: [], renameText: [], remove: [], archive: [], unarchive: [], import: [],
    updateCheck: 0, updateInstall: 0, copyImage: [], copyText: [], pickImages: [], pickVideo: [], pickPackFile: [],
    saveCopyAs: [], openTaskDir: [], log: [], uploadReference: [], inspectImage: [], list: 0, uiStateWrites: [],
    exportDiagnostics: 0, feedback: [], feedbackList: [], feedbackThread: [], feedbackMarkRead: [], diagnosticsPack: 0, nativeTheme: [], downloadToFile: [],
    hasApiKey: [], credentialRevision: [], writeApiKeyForSource: [], deleteApiKeyForSource: [],
  };
  const configuredKeys = new Set(options.configuredSources ?? []);
  const revisionCounters = new Map<string, number>();
  const revisions = new Map<string, string>();
  for (const prefix of configuredKeys) {
    revisionCounters.set(prefix, 0);
    revisions.set(prefix, `fake-rev:${prefix}:0`);
  }
  const revisionOf = (prefix: string): string =>
    configuredKeys.has(prefix) ? revisions.get(prefix) ?? `fake-rev:${prefix}:0` : "";
  const bumpRevision = (prefix: string, configured: boolean): void => {
    const next = (revisionCounters.get(prefix) ?? 0) + 1;
    revisionCounters.set(prefix, next);
    if (configured) revisions.set(prefix, `fake-rev:${prefix}:${next}`);
    else revisions.delete(prefix);
  };
  const slots = options.slots ?? { used: 0, total: 20 };

  const sameBoardPath = (a: string, b: string) => normPath(a).toLowerCase() === normPath(b).toLowerCase();
  const requireVersionMatch = (found: FakeBoard | undefined, version: string | undefined): FakeBoard => {
    if (!found) throw fakeErr("missing", "画板不存在");
    if (version && found.version !== version) throw fakeErr("conflict", "画板已在别处修改");
    return found;
  };
  const moveBoard = async (from: string, to: string, archived: boolean, version?: string) => {
    const found = requireVersionMatch(boards.get(from), version);
    boards.delete(from);
    boards.set(to, { ...found, path: to, archived });
  };
  const renameBoardText = async (from: string, to: string, text: string, version?: string) => {
    const failure = options.renameFailures?.get(from) ?? options.writeFailures?.get(to);
    if (failure) throw fakeErr(failure, failure === "conflict" ? "画板已在别处修改" : "写入失败");
    const found = requireVersionMatch(boards.get(from), version);
    if (found.archived) throw fakeErr("archived", "归档画板只读，不能改名");
    const same = sameBoardPath(from, to);
    if (!same && boards.has(to)) throw fakeErr("alreadyExists", "目标已存在");
    const nextVersion = await sha256Hex(new TextEncoder().encode(text));
    if (same) {
      boards.set(to, { ...found, path: to, main: text, bak: found.bak ?? found.main, version: nextVersion });
      return;
    }
    boards.delete(from);
    boards.set(to, { ...found, path: to, main: text, bak: found.bak ?? null, archived: false, version: nextVersion });
  };

  const board: BoardStore = {
    read: async (path): Promise<BoardTexts> => {
      calls.read.push(path);
      const b = boards.get(path);
      return b ? { main: b.main, bak: b.bak ?? null, version: b.version } : { main: null, bak: null, version: null };
    },
    write: async (path, text, opts) => {
      calls.write.push({ path, text, options: opts });
      const existing = boards.get(path);
      const failure = options.writeFailures?.get(path);
      if (failure) throw fakeErr(failure, failure === "conflict" ? "画板已在别处修改" : "写入失败");
      if (opts?.createOnly && existing) throw fakeErr("alreadyExists", "目标已存在，只新建不覆盖");
      if (opts?.version && !existing) throw fakeErr("missing", "画板不存在，可能已在别处改名或删除");
      if (opts?.version && existing && existing.version !== opts.version) throw fakeErr("conflict", "画板已在别处修改");
      boards.set(path, { path, main: text, bak: existing?.bak ?? existing?.main ?? null, version: await sha256Hex(new TextEncoder().encode(text)) });
    },
    rename: async (from, to, version) => { calls.rename.push({ from, to, version }); await moveBoard(from, to, false, version); },
    renameText: async (from, to, text, version) => { calls.renameText.push({ from, to, text, version }); await renameBoardText(from, to, text, version); },
    remove: async (path, version) => { calls.remove.push({ path, version }); if (!boards.delete(path)) throw fakeErr("missing", "画板不存在"); },
    archive: async (from, to, version) => { calls.archive.push({ from, to, version }); await moveBoard(from, to, true); },
    unarchive: async (from, to) => { calls.unarchive.push({ from, to }); await moveBoard(from, to, false); },
    listNames: async (dir) => [...boards.keys()].filter((p) => p.startsWith(dir)).map((p) => p.slice(p.lastIndexOf("/") + 1)),
    list: async (): Promise<BoardListing> => {
      calls.list += 1;
      return {
        boards: [...boards.values()].map((b) => ({ name: b.path.slice(b.path.lastIndexOf("/") + 1), path: b.path, archived: b.archived ?? false, bytes: b.bytes ?? null })),
        slots, size_lines: { warn: 500 * 1024 * 1024, alert: 1024 * 1024 * 1024 },
      };
    },
  };

  const bytesOf = (absPath: string) => {
    const b = boards.get(absPath);
    return b ? new TextEncoder().encode(b.main ?? "") : filesMap.get(absPath);
  };
  const allPaths = () => [...boards.keys(), ...filesMap.keys()];

  const files: FileStore = {
    readFile: async (absPath) => { const b = bytesOf(absPath); if (!b) throw fakeErr("missing", "文件不存在：" + absPath); return b; },
    writeNewFile: async (absPath, bytes) => {
      if (bytesOf(absPath)) throw fakeErr("alreadyExists", "目标已存在，只新建不覆盖");
      calls.writeNewFile = [...(calls.writeNewFile ?? []), { absPath, bytes }];
      filesMap.set(absPath, bytes);
    },
    isFile: async (absPath) => bytesOf(absPath) !== undefined,
    listDir: async (absDir) => {
      const paths = allPaths();
      const dir = normPath(absDir) + "/";
      if (!extraDirs.has(absDir) && !extraDirs.has(normPath(absDir)) && !paths.some((p) => normPath(p).startsWith(dir))) {
        throw fakeErr("missing", "目录不存在：" + absDir);
      }
      const entries = new Map<string, boolean>();
      for (const p of paths) {
        const np = normPath(p);
        if (!np.startsWith(dir)) continue;
        const rest = np.slice(dir.length);
        const slash = rest.indexOf("/");
        entries.set(slash === -1 ? rest : rest.slice(0, slash), slash !== -1);
      }
      return [...entries].map(([name, is_dir]) => ({ name, is_dir }));
    },
    sha256: async (absPath) => { if (!bytesOf(absPath)) throw fakeErr("missing", "文件不存在：" + absPath); return `sha-${absPath}`; },
    inspectImage: async (absPath): Promise<ImageInfo> => {
      if (!bytesOf(absPath)) throw fakeErr("missing", "文件不存在：" + absPath);
      calls.inspectImage.push(absPath);
      return { sha256: `sha-${absPath}`, bytes: 10, width: 64, height: 48, format: "png", has_alpha: false };
    },
  };

  const meta: MetaStore = {
    readSettings: async () => null, writeSettings: async () => undefined,
    readUiState: async () => null, writeUiState: async (t) => { calls.uiStateWrites.push(t); },
    readModelsCache: async () => null, writeModelsCache: async () => undefined,
    readCapabilityOverride: async () => null,
  };
  const uiState = createUiStateCoordinator({
    readUiState: () => meta.readUiState(),
    writeUiState: (text) => meta.writeUiState(text),
  });

  const media: MediaStore = {
    imageUrl: (p) => `fake://file${p}`, thumbUrl: (p) => `fake://thumb${p}`,
    pickImages: async (multiple) => { const next = pickImages.shift() ?? []; calls.pickImages.push({ multiple, files: next }); return next; },
    pickVideo: async () => { const next = pickVideos.shift() ?? null; calls.pickVideo.push(next); return next; },
    pickPackFile: async () => { const next = pickPacks.shift() ?? null; calls.pickPackFile.push(next); return next; },
    uploadReference: async (file) => { calls.uploadReference.push(file); return { path: `导入参考图/${file.name}`, sha256: `sha-${file.name}` }; },
    copyText: async (text) => { calls.copyText.push(text); },
    copyImage: async (absPath, format) => {
      calls.copyImage.push({ path: absPath, format });
      return (typeof options.copyImage === "function" ? options.copyImage(absPath, format) : options.copyImage) ?? { ok: true };
    },
    readClipboard: async () => options.clipboard ?? null,
    saveCopyAs: async (absPath) => { calls.saveCopyAs.push(absPath); return { kind: "saved" }; },
    downloadImage: async (path) => { calls.downloadImage = [...(calls.downloadImage ?? []), path]; return { kind: "saved" }; },
    openTaskDir: async (absPath) => { calls.openTaskDir.push(absPath); },
  };

  const pack: PackStore = {
    io: { cancel: async () => undefined },
    import: async (file, importOptions: ImportOptions) => {
      calls.import.push({ file, options: importOptions });
      const outcome = imports.shift() ?? { kind: "done", summary: { imported: 0, skipped: 0, conflicts: [], message: "已导入" }, written: [] };
      const result = toImportResult(outcome);
      if (result.kind !== "done") return result;
      try {
        for (const p of outcome.kind === "done" ? outcome.written : []) await importOptions.openBoard(p);
        return result;
      } catch (e) {
        return { ...result, writeError: e instanceof Error ? e.message : String(e) };
      }
    },
    facts: async () => [],
    exportPack: async () => ({ task_dirs: 0, bytes: 0 }),
  };

  const ui: UiStore = {
    ask: async (_m: string, _o?: BrowserOptions) => calls.ask !== false,
    message: async (text) => { calls.messages = [...(calls.messages ?? []), text]; },
    onPackProgress: async () => () => undefined,
    openExternal: (url) => { calls.openExternal = [...(calls.openExternal ?? []), url]; },
    version: async () => "9.9.9",
    log: (kind, fields) => { calls.log.push({ kind, fields }); },
    exportDiagnostics: async () => { calls.exportDiagnostics += 1; return options.diagnosticsOutcome ?? { kind: "saved", bytes: 0 }; },
    diagnosticsPack: async () => { calls.diagnosticsPack += 1; return options.diagnosticsPackOutcome ?? { kind: "saved", name: "diagnostics.zip", contentType: "application/zip", data: "UEsDBA==" }; },
    isEditableTarget: (target) => target instanceof Element && target.closest("input, textarea, select, [contenteditable='true']") !== null,
    installInputTakeover: () => () => undefined,
    setNativeTheme: async (choice: ThemeChoice) => { calls.nativeTheme.push(choice); if (options.nativeThemeFailure) throw new Error("原生主题同步失败"); },
  };

  const snapshot: UpdateSnapshot = options.update ?? emptySnapshot();
  const update: UpdatePort = {
    status: async () => { if (options.updateDisabled) throw fakeErr("unavailable", "桌面版没有自动更新"); return snapshot; },
    check: async () => { if (options.updateDisabled) throw fakeErr("unavailable", "桌面版没有自动更新"); calls.updateCheck++; },
    install: async () => {
      if (options.updateDisabled) throw fakeErr("unavailable", "桌面版没有自动更新");
      calls.updateInstall++;
      if (options.updateInstallFailure) throw fakeErr(options.updateInstallFailure, "安装失败");
    },
  };

  const usage: UsagePort = {
    usage: async () => ({ total_bytes: 0, boards_bytes: 0, meta_bytes: 0, last_access: 0, by_date: [], unreferenced: null, unreadable_board: null, limit_bytes: null, limit_level: null }),
    setLimit: async () => undefined, recycle: async () => [], restore: async () => undefined, purgeExpired: async () => undefined,
    cleanupUnreferenced: async () => ({ ok: true, kind: "", message: "", moved: [], skipped: [], failed: [] }),
  };

  const dataRoot: DataRootStore = {
    status: async (): Promise<DataRootStatus> => ({ root: calls.dataRootRoot ?? options.userRoot ?? "/~", moving: false, done: 0, total: 0 }),
    pick: async () => options.pickTargets?.shift() ?? "",
    move: async (target): Promise<DataRootMoveResult> => {
      calls.moveTargets = [...(calls.moveTargets ?? []), target];
      if (options.moveFailure) throw fakeErr(options.moveFailure, "迁移失败：" + options.moveFailure);
      calls.dataRootRoot = target;
      return { root: target, files: options.moveFiles ?? 0, bytes: 0 };
    },
  };

  const FAKE_MP4 = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d, 0x00, 0x00, 0x02, 0x00, 0x69, 0x73, 0x6f, 0x6d, 0x6d, 0x70, 0x34, 0x31]);
  const downloadToFile: DownloadToFileLike = async (req: DownloadToFileRequest): Promise<DownloadToFileResult> => {
    calls.downloadToFile.push(req);
    if (req.signal?.aborted) throw fakeErr("cancelled", "已取消下载");
    if (options.downloadToFile) return options.downloadToFile(req);
    if (bytesOf(req.targetPath)) throw fakeErr("alreadyExists", "目标已存在，只新建不覆盖");
    if (req.maxBytes !== undefined && req.maxBytes > 0 && FAKE_MP4.length > req.maxBytes) throw fakeErr("tooLarge", "视频体积超过上限");
    filesMap.set(req.targetPath, FAKE_MP4);
    return { bytes: FAKE_MP4.length, format: "mp4", status: 200 };
  };

  let core!: CorePorts;
  const coreBase: Omit<CorePorts, "modelSources"> = {
    taskFs: { readFile: files.readFile, writeNewFile: files.writeNewFile },
    runDeps: {
      readFile: files.readFile, writeNewFile: files.writeNewFile, fetch: async () => new Response(null, { status: 500 }), downloadToFile,
      ...(options.extractVideoPoster ? { extractVideoPoster: options.extractVideoPoster } : {}),
      now: () => new Date(0), schedule: (ms, fn) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    },
    relocateFs: { listDir: files.listDir, isFile: files.isFile, sha256: files.sha256 },
    packFs: { isFile: files.isFile, sha256: files.sha256 },
    imageProbe: { inspectImage: files.inspectImage },
    settingsPorts: {
      readSettings: meta.readSettings, defaultBaseUrl: async () => "http://lzxsvn:3001", writeSettings: meta.writeSettings,
      readModelsCache: meta.readModelsCache, writeModelsCache: meta.writeModelsCache,
      hasApiKey: async (prefix) => {
        assertSourcePrefix(prefix);
        calls.hasApiKey.push(prefix);
        return configuredKeys.has(prefix);
      },
      credentialRevision: async (prefix) => {
        assertSourcePrefix(prefix);
        calls.credentialRevision.push(prefix);
        return revisionOf(prefix);
      },
      writeApiKeyForSource: async (prefix, key) => {
        assertSourcePrefix(prefix);
        calls.writeApiKeyForSource.push({ prefix, key });
        if (key === "") {
          configuredKeys.delete(prefix);
          bumpRevision(prefix, false);
        } else {
          configuredKeys.add(prefix);
          bumpRevision(prefix, true);
        }
      },
      deleteApiKeyForSource: async (prefix) => {
        assertSourcePrefix(prefix);
        calls.deleteApiKeyForSource.push(prefix);
        configuredKeys.delete(prefix);
        bumpRevision(prefix, false);
      },
      applySourceSettings: async (request) => {
        // 与 Go ApplySourceSettings 相同的顺序：先把变更与设置全部验证完，再进入可回滚的提交阶段。
        const changes = normalizeSourceKeyChangesForFake(request.changes ?? []);
        const writeSettings = request.writeSettings === true;
        const declaredPrefixes = writeSettings ? settingsSourcePrefixes(request.settingsText) : null;
        const prefixes = collectRequestedPrefixes(request.prefixes ?? [], declaredPrefixes);
        const snapshotKeys = new Set(configuredKeys);
        const snapshotRevisions = new Map(revisions);
        const snapshotCounters = new Map(revisionCounters);
        const snapshotWriteCount = calls.writeApiKeyForSource.length;
        const snapshotDeleteCount = calls.deleteApiKeyForSource.length;
        try {
          if (writeSettings) {
            const existing = await core.settingsPorts.readSettings();
            if (existing !== null) validateExistingSettingsForFake(existing);
          }
          for (const change of changes) {
            if (change.action === "replace") {
              await core.settingsPorts.writeApiKeyForSource!(change.prefix, change.key);
            } else {
              await core.settingsPorts.deleteApiKeyForSource!(change.prefix);
            }
          }
          if (writeSettings) await core.settingsPorts.writeSettings(request.settingsText);
          const configured = Object.fromEntries(prefixes.map((prefix) => [prefix, configuredKeys.has(prefix)]));
          const nextRevisions = Object.fromEntries(prefixes.map((prefix) => [prefix, revisionOf(prefix)]));
          return { settingsWritten: writeSettings, configured, revisions: nextRevisions };
        } catch (e) {
          configuredKeys.clear();
          for (const k of snapshotKeys) configuredKeys.add(k);
          revisions.clear();
          for (const [k, v] of snapshotRevisions) revisions.set(k, v);
          revisionCounters.clear();
          for (const [k, v] of snapshotCounters) revisionCounters.set(k, v);
          calls.writeApiKeyForSource.length = snapshotWriteCount;
          calls.deleteApiKeyForSource.length = snapshotDeleteCount;
          throw asSourceFailure(e);
        }
      },
      fetch: async () => new Response(null, { status: 500 }), now: () => new Date(0), log: () => undefined,
    },
  };
  core = { ...coreBase, modelSources: modelSourcesPortFromSettings(coreBase.settingsPorts, uiState.favorites) };

  return {
    userRoot: options.userRoot ?? "/~",
    features: { update: !options.updateDisabled, feedback: options.feedbackDisabled !== true },
    board, files, meta, media, pack, ui, usage, update, dataRoot, core, uiState, calls,
    feedback: {
      send: async (spec) => { calls.feedback.push(spec); return options.feedbackSend ? options.feedbackSend(spec) : (options.feedbackOutcome ?? DEFAULT_FEEDBACK); },
      authStatus: async () => options.feedbackAuthStatus ?? { authorized: true, pending: false, message: "已授权" },
      authStart: async () => { calls.feedbackAuthStart = (calls.feedbackAuthStart ?? 0) + 1; return options.feedbackAuthStart ?? { ok: true, url: "", message: "已开始授权" }; },
      authReset: async () => {
        calls.feedbackAuthReset = (calls.feedbackAuthReset ?? 0) + 1;
        await options.feedbackAuthReset?.();
      },
      contributors: async () => {
        try {
          const source = options.feedbackContributors;
          const names = typeof source === "function" ? await source() : source ?? [];
          return Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [];
        } catch {
          return [];
        }
      },
      listMine: async (opts) => {
        const force = opts?.force === true;
        if (options.feedbackDisabled === true) {
          return { ok: false, kind: "unavailable", message: FEEDBACK_FAILURE_MESSAGES.unavailable, identity_ready: false, from_cache: false, degraded: true, items: [], unread_count: 0, needs_info_count: 0 };
        }
        calls.feedbackList.push({ force });
        try {
          const source = options.feedbackList;
          if (typeof source === "function") return await source(force);
          return source ?? { ok: true, kind: "ok", message: "", identity_ready: true, from_cache: false, degraded: false, items: [], unread_count: 0, needs_info_count: 0 };
        } catch {
          return { ok: false, kind: "unreachable", message: "反馈回执暂时无法加载，请稍后重试", identity_ready: true, from_cache: false, degraded: true, items: [], unread_count: 0, needs_info_count: 0 };
        }
      },
      thread: async (number) => {
        if (options.feedbackDisabled === true) {
          return { ok: false, kind: "unavailable", message: FEEDBACK_FAILURE_MESSAGES.unavailable, number, title: "", body: "", html_url: "", status: "queued", status_label: "", created_at: "", updated_at: "", comments: [] };
        }
        calls.feedbackThread.push(number);
        try {
          const source = options.feedbackThread;
          if (typeof source === "function") return await source(number);
          return source ?? { ok: true, kind: "ok", message: "", number, title: "", body: "", html_url: "", status: "queued", status_label: "排队处理中", created_at: "", updated_at: "", comments: [] };
        } catch {
          return { ok: false, kind: "unreachable", message: "反馈回执暂时无法加载，请稍后重试", number, title: "", body: "", html_url: "", status: "queued", status_label: "", created_at: "", updated_at: "", comments: [] };
        }
      },
      markRead: async (spec) => {
        calls.feedbackMarkRead.push(spec);
        await options.feedbackMarkRead?.(spec);
      },
    },
  };
}
