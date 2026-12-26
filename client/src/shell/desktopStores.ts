import {
  PortError, type BoardListing, type BoardStore, type BoardTexts, type BoardWriteOptions,
  type DataRootMoveResult, type DataRootStatus, type DataRootStore, type FileStore,
  type ImageInfo, type MediaStore, type MetaStore, type RecycleEntry, type UpdatePort, type Usage, type UsagePort,
} from "./port";
import { base64Of, base64ToBytes } from "../core/base64";
import { joinPath } from "../core/paths";
import type { DirEntry } from "../core/relocate";
import type { DesktopDataRootBridge, DesktopLocalBridge, DesktopOutcome, DesktopUpdateBridge, DesktopUsageBridge } from "./desktop";
import { emptySnapshot, type UpdatePhase, type UpdateSnapshot } from "../core/update";

const KIND_BY_GO: Record<string, "conflict" | "missing" | "alreadyExists" | "slotsFull" | "archived" | "invalid" | "failed"> = {
  conflict: "conflict", missing: "missing", alreadyExists: "alreadyExists",
  slotsFull: "slotsFull", archived: "archived", invalid: "invalid", moving: "conflict",
};

const MISSING_PREFIX = "missing:";

function toLocalPortError(e: unknown): PortError {
  if (e instanceof PortError) return e;
  const raw = e instanceof Error ? e.message : String(e);
  if (raw.startsWith(MISSING_PREFIX)) {
    return new PortError({
      kind: "missing",
      code: "missing",
      message: raw.slice(MISSING_PREFIX.length).trim() || "文件不存在",
      status: 0,
    });
  }
  return new PortError({ kind: "failed", code: "local", message: raw, status: 0 });
}

export async function localRun<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (e) {
    throw toLocalPortError(e);
  }
}

export function checked(outcome: { ok: boolean; kind: string; message: string }): void {
  if (outcome.ok) return;
  throw new PortError({ kind: KIND_BY_GO[outcome.kind] ?? "failed", code: outcome.kind || "failed", message: outcome.message, status: 0 });
}

export function desktopBoardStore(local: DesktopLocalBridge, userRoot: string): BoardStore {
  return {
    read: (path): Promise<BoardTexts> => localRun(async () => {
      const { main, bak, version } = await local.readBoard(path);
      return { main, bak, version };
    }),
    write: (path, text, options?: BoardWriteOptions) =>
      localRun(async () => checked(await local.writeBoard(path, text, { version: options?.version, create_only: options?.createOnly }))),
    rename: (from, to, version) => localRun(async () => checked(await local.renameBoard(from, to, version))),
    renameText: (from, to, text, version) =>
      localRun(async () => checked(await local.renameBoardText(from, to, version ?? "", text))),
    remove: (path, version) => localRun(async () => checked(await local.deleteBoard(path, version))),
    archive: (from, to, version) => localRun(async () => checked(await local.archiveBoard(from, to, version))),
    unarchive: (from, to) => localRun(async () => checked(await local.unarchiveBoard(from, to))),
    listNames: (dir) => localRun(() => local.listBoardNames(dir)),
    list: (): Promise<BoardListing> => localRun(async () => {
      const listing = await local.listBoards();
      return {
        boards: listing.boards.map((b) => ({ name: b.name, path: joinPath(userRoot, b.path), archived: b.archived, bytes: b.bytes })),
        slots: listing.slots,
        size_lines: listing.size_lines,
      };
    }),
  };
}

export function desktopFileStore(local: DesktopLocalBridge): FileStore {
  return {
    readFile: (absPath) => localRun(async () => base64ToBytes(await local.readFile(absPath))),
    writeNewFile: (absPath, bytes) => localRun(async () => checked(await local.writeNewFileBase64(absPath, base64Of(bytes)))),
    isFile: (absPath) => localRun(() => local.isFile(absPath)),
    listDir: (absDir): Promise<DirEntry[]> => localRun(async () => (await local.listDir(absDir)).map((e) => ({ name: e.name, is_dir: e.is_dir }))),
    sha256: (absPath) => localRun(() => local.fileSha256(absPath)),
    inspectImage: (absPath): Promise<ImageInfo> => localRun(() => local.inspectImage(absPath)),
  };
}

/**
 * 只有文件缺失映射为 null；已存在的零字节文件必须原样返回 ""（由 parseSettings 判为损坏并保留原文件），
 * 其它 I/O 错误继续抛出交给上层呈现为 unreadable。
 */
const readText = (read: () => Promise<string | null>) => localRun(async () => {
  try {
    const text = await read();
    return text === null ? null : text;
  } catch (e) {
    if (toLocalPortError(e).kind === "missing") return null;
    throw e;
  }
});
const writeText = (write: () => Promise<DesktopOutcome>) => localRun(async () => checked(await write()));

export function desktopMetaStore(local: DesktopLocalBridge): MetaStore {
  return {
    readSettings: () => readText(() => local.readSettings()),
    writeSettings: (text) => writeText(() => local.writeSettings(text)),
    readUiState: () => readText(() => local.readUiState()),
    writeUiState: (text) => writeText(() => local.writeUiState(text)),
    readModelsCache: () => readText(() => local.readModelsCache()),
    writeModelsCache: (text) => writeText(() => local.writeModelsCache(text)),
    readCapabilityOverride: () => readText(() => local.readCapabilityOverride()),
  };
}

const ASSET_ORIGIN = "http://kacha.localhost/";

function rootRelative(root: string, absPath: string): string | null {
  const base = root.replace(/\\/g, "/").replace(/\/+$/, "");
  const abs = absPath.replace(/\\/g, "/");
  if (abs.toLowerCase() === base.toLowerCase()) return "";
  return abs.toLowerCase().startsWith(base.toLowerCase() + "/") ? abs.slice(base.length + 1) : null;
}

export function servedFileUrl(root: string, absPath: string): string {
  const rel = rootRelative(root, absPath);
  if (rel === null) return "file:///" + absPath.replace(/\\/g, "/").replace(/^\/+/, "");
  return ASSET_ORIGIN + rel.split("/").map(encodeURIComponent).join("/");
}

export function desktopMediaStore(root: string): Pick<MediaStore, "imageUrl" | "thumbUrl"> {
  const url = (absPath: string) => servedFileUrl(root, absPath);
  return { imageUrl: url, thumbUrl: url };
}

const UPDATE_PHASES = new Set<UpdatePhase>(["disabled", "idle", "checking", "up_to_date", "available", "downloading", "ready", "installing", "error"]);

export function updateSnapshotOf(raw: Awaited<ReturnType<DesktopUpdateBridge["status"]>>): UpdateSnapshot {
  return {
    ...emptySnapshot(),
    phase: UPDATE_PHASES.has(raw.phase as UpdatePhase) ? (raw.phase as UpdatePhase) : "error",
    current: raw.current ?? "", version: raw.version ?? "", notes: raw.notes ?? "", page_url: raw.page_url ?? "",
    downloaded: raw.downloaded ?? 0, total: raw.total ?? 0,
    verified: raw.verified === true, installable: raw.installable === true,
    error: raw.error ?? "", checked_at: raw.checked_at ?? "",
  };
}

export function unavailableUpdateStore(): UpdatePort {
  const reject = async (): Promise<never> => {
    throw new PortError({ kind: "unavailable", code: "unavailable", message: "桌面客户端：自动更新尚不可用", status: 0 });
  };
  return { status: reject, check: reject, install: reject };
}

export function desktopUpdateStore(update: DesktopUpdateBridge): UpdatePort {
  return {
    status: () => localRun(async () => updateSnapshotOf(await update.status())),
    check: () => localRun(() => update.check()),
    install: () => localRun(() => update.install()),
  };
}

const USAGE_LEVELS = new Set(["warn", "alert"]);

export function desktopUsageStore(usage: DesktopUsageBridge): UsagePort {
  return {
    usage: (): Promise<Usage> => localRun(async () => {
      const raw = await usage.usage();
      return { ...raw, limit_level: USAGE_LEVELS.has(raw.limit_level ?? "") ? (raw.limit_level as Usage["limit_level"]) : null };
    }),
    cleanupUnreferenced: (dirs) => localRun(async () => { const r = await usage.cleanup(dirs); checked(r); return r; }),
    setLimit: (bytes) => localRun(async () => checked(await usage.setLimit(bytes))),
    recycle: (): Promise<RecycleEntry[]> => localRun(() => usage.recycle()),
    restore: (id) => localRun(async () => checked(await usage.restore(id))),
    purgeExpired: () => localRun(async () => checked(await usage.purgeExpired())),
  };
}

const DATA_ROOT_KINDS: Record<string, "conflict" | "invalid" | "cancelled" | "failed"> = {
  notEmpty: "conflict", sameRoot: "invalid", nested: "invalid", invalid: "invalid",
  busy: "conflict", moving: "conflict", cancelled: "cancelled",
};

export function desktopDataRootStore(bridge: DesktopDataRootBridge): DataRootStore {
  return {
    status: (): Promise<DataRootStatus> => localRun(async () => {
      const { root, moving, done, total } = await bridge.status();
      return { root, moving, done, total };
    }),
    pick: () => localRun(() => bridge.pick()),
    move: (target): Promise<DataRootMoveResult> => localRun(async () => {
      const o = await bridge.move(target);
      if (!o.ok) throw new PortError({ kind: DATA_ROOT_KINDS[o.kind] ?? "failed", code: o.kind || "failed", message: o.message, status: 0 });
      return { root: o.root, files: o.files, bytes: o.bytes };
    }),
  };
}
