// 内存壳端口替身：与桌面适配器同形，失败一律抛类型化 PortError。
import type { ImportOptions, ImportResult } from "../../core/boardPack";
import type { DownloadToFileLike, DownloadToFileRequest, DownloadToFileResult } from "../../core/run";
import type { VideoPosterExtractor } from "../../core/videoPoster";
import { sha256Hex } from "../../core/sha256";
import type { ThemeChoice } from "../../core/theme";
import { emptySnapshot, type UpdateSnapshot } from "../../core/update";
import {
  PortError, type BoardListing, type BoardStore, type BoardTexts, type BoardWriteOptions,
  type BrowserOptions, type ClipboardContent, type CorePorts, type DataRootMoveResult,
  type DataRootStatus, type DataRootStore, type DiagnosticsOutcome, type DiagnosticsPackOutcome,
  type FeedbackAuthStart, type FeedbackAuthStatus, type FeedbackOutcome, type FeedbackSpec,
  type FileStore, type ImageCopyResult, type ImageInfo, type MediaStore, type MetaStore,
  type PackStore, type PickedVideo, type PortFailureKind, type ShellPort, type UiStore, type UpdatePort, type UsagePort,
} from "../port";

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
  feedbackSend?: (spec: FeedbackSpec) => Promise<FeedbackOutcome> | FeedbackOutcome;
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
  diagnosticsPack: number;
  moveTargets?: string[];
  dataRootRoot?: string;
  nativeTheme: ThemeChoice[];
  downloadToFile: DownloadToFileRequest[];
  hasApiKey: string[];
  writeApiKeyForSource: { prefix: string; key: string }[];
  deleteApiKeyForSource: string[];
}

export type FakePort = ShellPort & { calls: FakeCalls };

const DEFAULT_FEEDBACK: FeedbackOutcome = { ok: true, kind: "ok", message: "已提交 #17", number: 17, url: "https://gitea.test/kacha-feedback/issues/17" };
const fakeErr = (kind: PortFailureKind, message: string = kind) => new PortError({ kind, code: kind, message, status: kind === "conflict" ? 409 : 0 });
const normPath = (p: string) => p.replace(/\\/g, "/").replace(/\/+$/, "");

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
    exportDiagnostics: 0, feedback: [], diagnosticsPack: 0, nativeTheme: [], downloadToFile: [],
    hasApiKey: [], writeApiKeyForSource: [], deleteApiKeyForSource: [],
  };
  const configuredKeys = new Set(options.configuredSources ?? []);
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

  const core: CorePorts = {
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
      hasApiKey: async (prefix) => { calls.hasApiKey.push(prefix); return configuredKeys.has(prefix); },
      writeApiKeyForSource: async (prefix, key) => { calls.writeApiKeyForSource.push({ prefix, key }); configuredKeys.add(prefix); },
      deleteApiKeyForSource: async (prefix) => { calls.deleteApiKeyForSource.push(prefix); configuredKeys.delete(prefix); },
      applySourceSettings: async (request) => {
        const snapshotKeys = new Set(configuredKeys);
        const snapshotWriteCount = calls.writeApiKeyForSource.length;
        const snapshotDeleteCount = calls.deleteApiKeyForSource.length;
        try {
          for (const change of request.changes) {
            if (change.action === "replace") {
              if (!change.key.trim()) continue;
              await core.settingsPorts.writeApiKeyForSource!(change.prefix, change.key);
            } else {
              await core.settingsPorts.deleteApiKeyForSource!(change.prefix);
            }
          }
          if (request.writeSettings) await core.settingsPorts.writeSettings(request.settingsText);
          const configured = Object.fromEntries(request.prefixes.map((prefix) => [prefix, configuredKeys.has(prefix)]));
          return { settingsWritten: request.writeSettings, configured };
        } catch (e) {
          configuredKeys.clear();
          for (const k of snapshotKeys) configuredKeys.add(k);
          calls.writeApiKeyForSource.length = snapshotWriteCount;
          calls.deleteApiKeyForSource.length = snapshotDeleteCount;
          throw e;
        }
      },
      fetch: async () => new Response(null, { status: 500 }), now: () => new Date(0), log: () => undefined,
    },
  };

  return {
    userRoot: options.userRoot ?? "/~",
    features: { update: !options.updateDisabled },
    board, files, meta, media, pack, ui, usage, update, dataRoot, core, calls,
    feedback: {
      send: async (spec) => { calls.feedback.push(spec); return options.feedbackSend ? options.feedbackSend(spec) : (options.feedbackOutcome ?? DEFAULT_FEEDBACK); },
      authStatus: async () => options.feedbackAuthStatus ?? { authorized: true, pending: false, message: "已授权" },
      authStart: async () => { calls.feedbackAuthStart = (calls.feedbackAuthStart ?? 0) + 1; return options.feedbackAuthStart ?? { ok: true, url: "", message: "已开始授权" }; },
      authReset: async () => { calls.feedbackAuthReset = (calls.feedbackAuthReset ?? 0) + 1; },
    },
  };
}
