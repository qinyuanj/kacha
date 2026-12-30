// 多画板会话的各个操作（#137）：从 ui/useBoardSessions.ts 拆出的模块级函数。
// crapper 按函数各自计复杂度：操作都放这里，hook 里就只剩接线。
import { archiveDir } from "../core/archive";
import { BOARD_EXTENSION, DEFAULT_BOARD_TITLE, newBoard, openBoard, serializeBoard, uniqueBoardFileName, type Board, type OpenedBoard } from "../core/board";
import { editBoard, type BoardChange, type EditEnv, type EditResult } from "../core/edit";
import { newId } from "../core/ids";
import { emptyHistory, recordChange, type History } from "../core/history";
import { basename, boardsDir, dirname, joinPath } from "../core/paths";
import { restoreResultLayers } from "../core/taskDir";
import { ARCHIVE_TEXT, slotsRefusal } from "./boardText";
import { sha256Hex } from "../core/sha256";
import { errorText } from "../core/errors";
import { deleteBlockedText, archiveBlockedText, deleteFailureState, isSlotsFull, samePath } from "./boardSessions";
import type { Session, OkSession } from "./useBoardSessions";

/** 端口里用到的那些（这里只列用到的，好让各个操作自己接）。 */
export interface SessionPorts {
  board: {
    read(path: string): Promise<{ main: string | null; bak: string | null; version: string | null }>;
    write(path: string, text: string, options?: { version?: string; createOnly?: boolean }): Promise<void>;
    rename(from: string, to: string, version?: string): Promise<void>;
    renameText(from: string, to: string, text: string, version?: string): Promise<void>;
    remove(path: string, version?: string): Promise<void>;
    archive(from: string, to: string, version?: string): Promise<void>;
    unarchive(from: string, to: string): Promise<void>;
    listNames(dir: string): Promise<string[]>;
    list(): Promise<{ slots: { used: number; total: number } }>;
  };
  files: { readFile(path: string): Promise<Uint8Array>; sha256(path: string): Promise<string> };
  ui: { log(kind: string, fields: Record<string, unknown>): void };
}

/** 会话状态的读写。 */
export interface SessionStore {
  sessionsRef: { current: Session[] };
  setSessions(next: Session[]): void;
  patch(key: string, fn: (s: OkSession) => OkSession): void;
  sessionOf(key: string): Session | undefined;
}

type SessionOutcome = { ok: true } | { ok: false; error: string };
type BlockedState = { missing: boolean; conflicted: boolean; saveError: string };
type OpenFailure = Exclude<OpenedBoard, { kind: "ok" }>;

/** 是否为可编辑的 ok 会话。 */
function isOkSession(session: Session | undefined): session is OkSession {
  return session?.status === "ok";
}

/** 标题为空（或全空白）时落回默认标题。 */
const normalizedTitle = (rawTitle: string) => rawTitle.trim() || DEFAULT_BOARD_TITLE;

/** 画板格式版本高于本应用的统一说明。 */
const newerVersionText = (version: number) => `画板格式版本 ${version} 高于本应用`;

/** 打开失败（更新版本 / 损坏）的说明。 */
function openFailureText(opened: OpenFailure): string {
  return opened.kind === "newer" ? newerVersionText(opened.version) : opened.reason;
}

/** 给会话贴一条提示。 */
function noticePatch(store: SessionStore, key: string, notice: string): void {
  store.patch(key, (x) => ({ ...x, notice }));
}

/** 已打开的 ok 会话才带版本；其余状态不带。 */
function versionOf(session: Session | undefined): string | undefined {
  return isOkSession(session) ? (session.version ?? undefined) : undefined;
}

/** 删除 / 归档前的保存阻断文案；未打开或没有保存失败时为 null。 */
function saveBlockedText(session: Session | undefined, text: (state: BlockedState) => string): string | null {
  if (session?.status !== "ok" || !session.saveError) return null;
  return text({ missing: session.missing, conflicted: session.conflicted, saveError: session.saveError });
}

/** 询问画板位是否还放得下 1 块；读不到列表时不拦。 */
async function slotsRefusalOf(ports: SessionPorts): Promise<string | null> {
  const slots = await ports.board.list().then((l) => l.slots, () => null);
  return slots ? slotsRefusal(slots, 1) : null;
}

/** 带画板位拒绝的端口调用：位满时返回统一文案，其余错误照抛。 */
async function withSlotsRefusal(op: () => Promise<void>): Promise<string | null> {
  try {
    await op();
    return null;
  } catch (e) {
    if (isSlotsFull(e)) return errorText(e);
    throw e;
  }
}

/** 目录里磁盘上的画板文件名；读不到时当作空。 */
async function namesOnDisk(ports: SessionPorts, dir: string): Promise<string[]> {
  return ports.board.listNames(dir).catch(() => [] as string[]);
}

/** 本页已打开的、位于该目录的画板文件名（可排除某个会话自身）。 */
function openNamesIn(store: SessionStore, dir: string, skipKey?: string): string[] {
  return store.sessionsRef.current.filter((x) => x.key !== skipKey && samePath(dirname(x.path), dir)).map((x) => basename(x.path));
}

/** 本页已打开该路径的会话 key；没打开为 undefined。 */
function sessionKeyAt(store: SessionStore, path: string): string | undefined {
  return store.sessionsRef.current.find((x) => samePath(x.path, path))?.key;
}

/** 会话是否可编辑（ok 状态且不在归档目录、也没在搬动中）。 */
export function editable(session: Session | undefined, readOnlyPath: (path: string) => boolean, moving: ReadonlySet<string>): boolean {
  if (!session || session.status !== "ok") return false;
  if (readOnlyPath(session.path)) return false;
  return !moving.has(session.key);
}

/** 画板写入的唯一入口：算出新画板，落撤销步，排程去抖保存。会话不可编辑时为 null。 */
export function applyChange(
  store: SessionStore,
  env: EditEnv,
  scheduleSave: (key: string) => void,
  readOnlyPath: (path: string) => boolean,
  moving: ReadonlySet<string>,
  key: string,
  change: BoardChange,
): EditResult | null {
  const session = store.sessionOf(key);
  if (!editable(session, readOnlyPath, moving)) return null;
  const current = session as OkSession;
  const result = editBoard(current.board, change, env);
  if (result.board === current.board) return result;
  store.patch(key, (x) => ({ ...x, board: result.board, history: result.step ? recordChange(x.history, current.board, result.step, Date.now()) : x.history }));
  scheduleSave(key);
  return result;
}

/** 按当前画板试算一次变更，不写入；会话不可编辑时为 null。 */
export function checkChange(store: SessionStore, env: EditEnv, key: string, change: BoardChange): EditResult | null {
  const session = store.sessionOf(key);
  return session?.status === "ok" ? editBoard(session.board, change, env) : null;
}

/** 撤销 / 重做一步。 */
export function travelHistory(
  store: SessionStore,
  direction: (history: History, board: Board, locked: ReadonlySet<string>) => { board: Board; history: History } | null,
  locked: ReadonlySet<string>,
  scheduleSave: (key: string) => void,
  readOnlyPath: (path: string) => boolean,
  moving: ReadonlySet<string>,
  key: string,
): void {
  const session = store.sessionOf(key);
  if (!editable(session, readOnlyPath, moving)) return;
  const current = session as OkSession;
  const result = direction(current.history, current.board, locked);
  if (!result) return;
  store.patch(key, (x) => ({ ...x, board: result.board, history: result.history }));
  scheduleSave(key);
}

function activateExisting(store: SessionStore, path: string, activate: boolean, setActiveKey: (key: string) => void): boolean {
  const existing = store.sessionsRef.current.find((s) => samePath(s.path, path));
  if (!existing) return false;
  if (activate) setActiveKey(existing.key);
  return true;
}

/** 打开画板文件：已打开则切过去。主文件与 .bak 都不存在时返回 false。 */
export async function openBoardPath(
  store: SessionStore,
  ports: SessionPorts,
  userRoot: string | null,
  activate: boolean,
  setActiveKey: (key: string) => void,
  path: string,
): Promise<boolean> {
  if (activateExisting(store, path, activate, setActiveKey)) return true;
  const texts = await ports.board.read(path);
  if (texts.main === null && texts.bak === null) return false;
  const opened = openBoard(texts.main, texts.bak);
  const board = await restoreLayers(ports, userRoot, opened);
  if (activateExisting(store, path, activate, setActiveKey)) return true;
  const key = newId();
  const session = sessionOf(texts, opened, key, path, board);
  store.setSessions([...store.sessionsRef.current, session]);
  if (activate) setActiveKey(key);
  return true;
}

/** 任务目录是真源：Flash 结果的图层身份 / 定位按 layers.json 还原（画板只冗余展示）。 */
async function restoreLayers(ports: SessionPorts, userRoot: string | null, opened: ReturnType<typeof openBoard>): Promise<Board> {
  if (opened.kind !== "ok" || !userRoot) return opened.kind === "ok" ? opened.board : ({} as Board);
  try {
    opened.board = await restoreResultLayers({ readFile: ports.files.readFile }, userRoot, opened.board);
  } catch (e) {
    throw new Error(`打开画板失败：${errorText(e)}`);
  }
  return opened.board;
}

/** 打开后的会话。 */
function sessionOf(
  texts: { main: string | null; bak: string | null; version: string | null },
  opened: ReturnType<typeof openBoard>,
  key: string,
  path: string,
  board: Board,
): Session {
  if (opened.kind === "newer") return { key, path, status: "newer", version: opened.version };
  if (opened.kind === "corrupt") return { key, path, status: "corrupt", reason: opened.reason };
  return {
    key,
    path,
    status: "ok",
    board,
    history: emptyHistory(),
    notice: opened.recoveredFromBak ? "画板主文件已损坏，已从备份 .bak 恢复；下次保存会写回主文件。" : null,
    saveError: null,
    version: texts.version ?? null,
    conflicted: false,
    missing: false,
  };
}

/** 新建画板并立即落盘占住文件名。画板位满时返回统一文案（#89）。 */
export async function createBoardSession(
  store: SessionStore,
  ports: SessionPorts,
  userRoot: string | null,
  flush: (key: string) => Promise<void>,
  setActiveKey: (key: string) => void,
  onCreated?: (key: string) => void,
): Promise<string | null> {
  if (!userRoot) return null;
  // 读不到列表时不拦：本机存储仍会检查。
  const refusal = await slotsRefusalOf(ports);
  if (refusal) return refusal;
  const dir = boardsDir(userRoot);
  const onDisk = await namesOnDisk(ports, dir);
  const openHere = openNamesIn(store, dir);
  const path = joinPath(dir, uniqueBoardFileName(DEFAULT_BOARD_TITLE, [...onDisk, ...openHere]));
  const board = newBoard();
  const text = serializeBoard(board);
  let version: string | null = null;
  try {
    await ports.board.write(path, text, { createOnly: true });
    version = await sha256Hex(new TextEncoder().encode(text));
  } catch (e) {
    if (isSlotsFull(e)) return errorText(e);
    // 其余失败照旧：标签页留着，由保存流程报错并重试。
  }
  const key = newId();
  store.setSessions([...store.sessionsRef.current, { key, path, status: "ok", board, history: emptyHistory(), notice: null, saveError: null, version, conflicted: false, missing: false }]);
  onCreated?.(key);
  setActiveKey(key);
  if (version === null) await flush(key);
  return null;
}

/** 目标目录里不与磁盘上、本页已开的画板重名的路径：文件名沿用原名，重名加 (2)。 */
export async function freePathIn(store: SessionStore, ports: SessionPorts, dir: string, path: string, title?: string): Promise<string> {
  const onDisk = await ports.board.listNames(dir);
  const openHere = openNamesIn(store, dir);
  const stem = title ?? basename(path).slice(0, -BOARD_EXTENSION.length);
  return joinPath(dir, uniqueBoardFileName(stem, [...onDisk, ...openHere]));
}

/** 删除失败的会话标记：已不存在标 missing，冲突标 conflicted，其余不动。 */
function applyDeleteFailure(store: SessionStore, key: string, e: unknown): void {
  const state = deleteFailureState(e);
  if (state.saveError) store.patch(key, (x) => ({ ...x, ...state }));
}

/** 删除本页已打开的画板：先保存未保存的改动，再带最新版本删除。 */
export async function deleteBoardSession(
  store: SessionStore,
  ports: SessionPorts,
  flush: (key: string) => Promise<void>,
  dropSession: (key: string) => void,
  key: string,
): Promise<void> {
  await flush(key);
  const session = store.sessionOf(key);
  if (!session) return;
  const blocked = saveBlockedText(session, deleteBlockedText);
  if (blocked) throw new Error(blocked);
  try {
    await ports.board.remove(session.path, versionOf(session));
  } catch (e) {
    // 已不存在：与保存时同样处理（导出画板包或关闭）；内容已变：等用户重新载入。标签页都不关。
    applyDeleteFailure(store, key, e);
    throw e;
  }
  dropSession(key);
}

/**
 * 归档：先保存再带版本搬，标签页留着、变为只读。
 * 调用方负责先停掉该画板上的任务（结果写不进只读画板）。
 */
export async function archiveBoardSession(
  store: SessionStore,
  ports: SessionPorts,
  userRoot: string | null,
  flush: (key: string) => Promise<void>,
  moving: Set<string>,
  movedTo: (from: string, to: string) => void,
  path: string,
): Promise<void> {
  if (!userRoot) return;
  const key = sessionKeyAt(store, path);
  if (!key) {
    await archiveMove(store, ports, userRoot, movedTo, path, undefined);
    return;
  }
  if (moving.has(key)) return;
  moving.add(key);
  try {
    await flush(key);
    await archiveMove(store, ports, userRoot, movedTo, path, key);
  } finally {
    moving.delete(key);
  }
}

/** 归档的搬移那一步：查目标名、搬文件、通知调用方。 */
async function archiveMove(
  store: SessionStore,
  ports: SessionPorts,
  userRoot: string,
  movedTo: (from: string, to: string) => void,
  path: string,
  key: string | undefined,
): Promise<void> {
  const session = key ? store.sessionOf(key) : undefined;
  const blocked = saveBlockedText(session, archiveBlockedText);
  if (blocked) throw new Error(blocked);
  const to = await freePathIn(store, ports, archiveDir(userRoot), path);
  await ports.board.archive(path, to, versionOf(session));
  movedTo(path, to);
}

/** 取消归档：画板位满时返回统一文案（先按列表判定，抢位时由本机存储 409 拒绝）；成功为 null。 */
export async function unarchiveBoardSession(
  store: SessionStore,
  ports: SessionPorts,
  userRoot: string | null,
  movedTo: (from: string, to: string) => void,
  path: string,
): Promise<string | null> {
  if (!userRoot) return null;
  const refusal = await slotsRefusalOf(ports);
  if (refusal) return refusal;
  const to = await freePathIn(store, ports, boardsDir(userRoot), path);
  const opError = await withSlotsRefusal(() => ports.board.unarchive(path, to));
  if (opError) return opError;
  movedTo(path, to);
  return null;
}

/** 复制为新画板：归档画板内容只新建写进画板目录并打开，原画板不动。 */
export async function copyAsNewBoardSession(
  store: SessionStore,
  ports: SessionPorts,
  userRoot: string | null,
  openPath: (path: string, activate: boolean) => Promise<boolean>,
  path: string,
): Promise<string | null> {
  if (!userRoot) return null;
  const board = await boardForCopy(store, ports, path);
  const refusal = await slotsRefusalOf(ports);
  if (refusal) return refusal;
  const to = await freePathIn(store, ports, boardsDir(userRoot), path, board.title);
  const opError = await withSlotsRefusal(() => ports.board.write(to, serializeBoard(board), { createOnly: true }));
  if (opError) return opError;
  await openPath(to, true);
  return null;
}

/** 要复制的画板内容：本页开着就用内存里的，否则读文件。 */
async function boardForCopy(store: SessionStore, ports: SessionPorts, path: string): Promise<Board> {
  const open = store.sessionsRef.current.find((x) => samePath(x.path, path));
  if (open?.status === "ok") return open.board;
  const texts = await ports.board.read(path);
  const opened = openBoard(texts.main, texts.bak);
  if (opened.kind !== "ok") throw new Error(opened.kind === "newer" ? newerVersionText(opened.version) : opened.reason);
  return opened.board;
}

async function performRename(
  store: SessionStore,
  ports: SessionPorts,
  flush: (key: string) => Promise<void>,
  movedTo: (from: string, to: string) => void,
  key: string,
  title: string,
): Promise<SessionOutcome> {
  await flush(key);
  const latest = store.sessionOf(key);
  if (!isOkSession(latest)) return { ok: false, error: "画板无法打开，不能重命名" };
  if (latest.saveError) return { ok: false, error: latest.saveError };
  const nextPath = await renamedPath(store, ports, latest.path, title, key);
  const error = await renameFile(store, ports, key, latest.path, nextPath, latest.version);
  if (error) return { ok: false, error };
  movedTo(latest.path, nextPath);
  return { ok: true };
}

/** 落盘改名；失败时写入会话提示并返回原因，成功为 null。 */
async function renameFile(store: SessionStore, ports: SessionPorts, key: string, from: string, to: string, version: string | null): Promise<string | null> {
  try {
    if (from !== to) await ports.board.rename(from, to, version ?? undefined);
    return null;
  } catch (e) {
    const reason = `重命名失败：${errorText(e)}`;
    noticePatch(store, key, reason);
    return reason;
  }
}

/** 只读画板的改名拒绝：会话上留下提示并返回同一文案。 */
function refuseReadOnlyRename(store: SessionStore, key: string): string {
  store.patch(key, (x) => ({ ...x, notice: ARCHIVE_TEXT.readOnly }));
  return ARCHIVE_TEXT.readOnly;
}

/** 最终落盘后的错误结果：会话存在保存异常时回传给调用方（如画板列表）。 */
function renameFlushError(store: SessionStore, key: string): string | null {
  const latest = store.sessionOf(key);
  return isOkSession(latest) && latest.saveError ? latest.saveError : null;
}

/** 占住 moving 标记后改名落盘，改完应用标题并再保存一次。 */
async function renameLocked(
  store: SessionStore,
  ports: SessionPorts,
  flush: (key: string) => Promise<void>,
  apply: (key: string, change: BoardChange) => EditResult | null,
  movedTo: (from: string, to: string) => void,
  moving: Set<string>,
  key: string,
  title: string,
): Promise<string | null> {
  moving.add(key);
  let outcome: SessionOutcome = { ok: false, error: "重命名失败" };
  try {
    outcome = await performRename(store, ports, flush, movedTo, key, title);
  } finally {
    moving.delete(key);
  }
  if (!outcome.ok) return outcome.error;
  const applied = apply(key, { kind: "title", title });
  if (!applied) return "画板当前不可编辑，未能保存新标题";
  await flush(key);
  return renameFlushError(store, key);
}

/** 改标题：文件名由标题派生，重名加 (2)，连同 .bak 一起改名。 */
export async function renameBoardSession(
  store: SessionStore,
  ports: SessionPorts,
  flush: (key: string) => Promise<void>,
  apply: (key: string, change: BoardChange) => EditResult | null,
  movedTo: (from: string, to: string) => void,
  readOnlyPath: (path: string) => boolean,
  moving: Set<string>,
  key: string,
  rawTitle: string,
): Promise<string | null> {
  const session = store.sessionOf(key);
  if (!isOkSession(session)) return "画板无法打开，不能重命名";
  if (moving.has(key)) return null;
  const title = normalizedTitle(rawTitle);
  if (title === session.board.title) return null;
  if (readOnlyPath(session.path)) return refuseReadOnlyRename(store, key);
  return renameLocked(store, ports, flush, apply, movedTo, moving, key, title);
}

/** 未打开画板（更新版本 / 损坏）不能改名的说明。 */
function renameOpenError(opened: OpenFailure): string {
  return opened.kind === "newer" ? `${newerVersionText(opened.version)}，不能重命名` : `画板文件已损坏，不能重命名：${opened.reason}`;
}

/** 未打开画板改名：安全读盘，用同一版本单次原子提交标题与路径。 */
async function renameClosedBoard(store: SessionStore, ports: SessionPorts, path: string, title: string): Promise<string | null> {
  const texts = await ports.board.read(path);
  const opened = openBoard(texts.main, texts.bak);
  if (opened.kind !== "ok") return renameOpenError(opened);
  if (opened.board.title === title) return null;
  const nextPath = await renamedPath(store, ports, path, title, "");
  await ports.board.renameText(path, nextPath, serializeBoard({ ...opened.board, title }), texts.version ?? undefined);
  return null;
}

/** 按路径重命名画板（画板列表用）：已打开走会话改名流，未打开安全读盘校验版本后改标题并改名文件。 */
export async function renameBoardAtPath(
  store: SessionStore,
  ports: SessionPorts,
  flush: (key: string) => Promise<void>,
  apply: (key: string, change: BoardChange) => EditResult | null,
  movedTo: (from: string, to: string) => void,
  readOnlyPath: (path: string) => boolean,
  moving: Set<string>,
  path: string,
  rawTitle: string,
): Promise<string | null> {
  const open = store.sessionsRef.current.find((s) => samePath(s.path, path));
  if (open) return renameBoardSession(store, ports, flush, apply, movedTo, readOnlyPath, moving, open.key, rawTitle);
  if (readOnlyPath(path)) return ARCHIVE_TEXT.readOnly;
  try {
    return await renameClosedBoard(store, ports, path, normalizedTitle(rawTitle));
  } catch (e) {
    return `重命名失败：${errorText(e)}`;
  }
}

/** 改名后的路径：文件名由标题派生，重名加 (2)。 */
export async function renamedPath(store: SessionStore, ports: SessionPorts, path: string, title: string, key: string): Promise<string> {
  const dir = dirname(path);
  const self = basename(path);
  const onDisk = await namesOnDisk(ports, dir);
  const openHere = openNamesIn(store, dir, key);
  return joinPath(dir, uniqueBoardFileName(title, [...onDisk, ...openHere], self));
}

/** 重新载入成功后的会话：新画板、空撤销栈、清掉保存失败的标记与提示。 */
function reloadedSession(x: OkSession, board: Board, version: string | null): OkSession {
  return { ...x, board, history: emptyHistory(), version, saveError: null, conflicted: false, missing: false, notice: null };
}

/** 冲突后由用户显式重新载入本机存储的画板；本页未保存的改动随之放弃（不做自动合并）。 */
export async function reloadBoardSession(
  store: SessionStore,
  ports: SessionPorts,
  userRoot: string | null,
  moving: ReadonlySet<string>,
  key: string,
): Promise<void> {
  const session = store.sessionOf(key);
  if (!isOkSession(session)) return;
  try {
    const texts = await ports.board.read(session.path);
    const opened = openBoard(texts.main, texts.bak);
    if (opened.kind !== "ok") {
      noticePatch(store, key, `重新载入失败：${openFailureText(opened)}`);
      return;
    }
    const board = userRoot ? await restoreResultLayers({ readFile: ports.files.readFile }, userRoot, opened.board) : opened.board;
    if (moving.has(key)) return;
    store.patch(key, (x) => reloadedSession(x, board, texts.version));
  } catch (e) {
    noticePatch(store, key, `重新载入失败：${errorText(e)}`);
  }
}
