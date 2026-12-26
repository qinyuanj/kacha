import { describe, expect, it, vi } from "vitest";
import { archiveDir } from "../core/archive";
import { DEFAULT_BOARD_TITLE, newBoard, serializeBoard, type Board, type ResultNode } from "../core/board";
import { BUILTIN_TABLE } from "../core/capabilities";
import type { BoardChange, EditEnv, EditResult } from "../core/edit";
import { emptyHistory, recordChange, undo } from "../core/history";
import { boardsDir, joinPath } from "../core/paths";
import { sha256Hex } from "../core/sha256";
import { PortError, type BoardListing } from "../shell/port";
import { createFakePort } from "../shell/testing/fakePort";
import { ARCHIVE_TEXT } from "./boardText";
import {
  applyChange,
  archiveBoardSession,
  checkChange,
  copyAsNewBoardSession,
  createBoardSession,
  deleteBoardSession,
  editable,
  freePathIn,
  openBoardPath,
  reloadBoardSession,
  renameBoardAtPath,
  renameBoardSession,
  renamedPath,
  travelHistory,
  unarchiveBoardSession,
  type SessionPorts,
  type SessionStore,
} from "./boardSessionsOps";
import type { OkSession, Session } from "./useBoardSessions";

const ROOT = "/root";
const BOARDS = boardsDir(ROOT);
const ARCHIVE = archiveDir(ROOT);
const boardPath = (name: string) => joinPath(BOARDS, `${name}.ugcboard.json`);
const archivedPath = (name: string) => joinPath(ARCHIVE, `${name}.ugcboard.json`);
const SLOTS_FULL_20 = "画板位满了（20/20），备份并删掉不再需要的画板后再新建。";
const MISSING_SAVE = "该画板已不存在，可能已在别处改名或删除。本页内容仍在。请勿关闭当前画板；请先恢复原文件路径后重试保存";
const LAYER_TASK_ID = "20261211T120000Z-abcdef01";
const LAYER_PATH = joinPath(ROOT, "2026-12-11", LAYER_TASK_ID, "layers.json");
const LAYERS_JSON = JSON.stringify({
  layers: [
    { file: "layers/01.png", z_index: 1, bounding_box: { absolute: [0, 0, 64, 64], normalized: [0, 0, 1000, 1000] }, name: "前景" },
    { file: "layers/02.png", z_index: 2, bounding_box: { absolute: [10, 10, 50, 50], normalized: [100, 100, 800, 800] } },
  ],
});

const encode = (text: string) => new TextEncoder().encode(text);

function listing(used: number, total: number): BoardListing {
  return { boards: [], slots: { used, total }, size_lines: { warn: 500 * 1024 * 1024, alert: 1024 * 1024 * 1024 } };
}

function makePorts(overrides: { board?: Partial<SessionPorts["board"]>; files?: Partial<SessionPorts["files"]> } = {}): SessionPorts {
  return {
    board: {
      read: vi.fn(async (_path: string) => ({ main: null, bak: null, version: null })),
      write: vi.fn(async (_path: string, _text: string, _options?: { version?: string; createOnly?: boolean }) => {}),
      rename: vi.fn(async (_from: string, _to: string, _version?: string) => {}),
      renameText: vi.fn(async (_from: string, _to: string, _text: string, _version?: string) => {}),
      remove: vi.fn(async (_path: string, _version?: string) => {}),
      archive: vi.fn(async (_from: string, _to: string, _version?: string) => {}),
      unarchive: vi.fn(async (_from: string, _to: string) => {}),
      listNames: vi.fn(async (_dir: string) => [] as string[]),
      list: vi.fn(async () => listing(0, 20)),
      ...overrides.board,
    },
    files: {
      readFile: vi.fn(async (_path: string) => {
        throw new Error("文件不存在");
      }),
      sha256: vi.fn(async (_path: string) => "sha"),
      ...overrides.files,
    },
    ui: { log: vi.fn((_kind: string, _fields: Record<string, unknown>) => undefined) },
  };
}

function makeStore(initial: Session[] = []): SessionStore {
  const store: SessionStore = {
    sessionsRef: { current: initial },
    setSessions(next) {
      store.sessionsRef.current = next;
    },
    patch(key, fn) {
      store.setSessions(store.sessionsRef.current.map((s) => (s.key === key && s.status === "ok" ? { ...fn(s) } : s)));
    },
    sessionOf(key) {
      return store.sessionsRef.current.find((x) => x.key === key);
    },
  };
  return store;
}

function okSession(key: string, path: string, board: Board = newBoard(), patch: Partial<OkSession> = {}): OkSession {
  return {
    key,
    path,
    status: "ok",
    board,
    history: emptyHistory(),
    notice: null,
    saveError: null,
    version: "v1",
    conflicted: false,
    missing: false,
    ...patch,
  };
}

function newerSession(key: string, path: string, version = 99): Session {
  return { key, path, status: "newer", version };
}

function corruptSession(key: string, path: string, reason = "不是有效的 JSON"): Session {
  return { key, path, status: "corrupt", reason };
}

function mustOk(session: Session | undefined): OkSession {
  if (!session || session.status !== "ok") throw new Error("expected ok session");
  return session;
}

function editEnv(): EditEnv {
  let seq = 0;
  return {
    table: BUILTIN_TABLE,
    discovery: { source: "live", ids: BUILTIN_TABLE.models.map((m) => m.model_id), fetchedAt: "0" },
    locked: new Set<string>(),
    imageSize: () => undefined,
    newId: () => `new-${++seq}`,
  };
}

function layeredBoard(title = "分层画板"): Board {
  const result: ResultNode = {
    id: "r1",
    type: "result",
    pos: [10, 20],
    size: [120, 120],
    extra: {},
    task_id: LAYER_TASK_ID,
    file: "result.png",
    path: `2026-12-11/${LAYER_TASK_ID}/result.png`,
    layer_count: 0,
    record: {
      model: "test-model",
      prompt: "prompt",
      negative_prompt: "",
      size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
      submitted_at: "2026-12-11T12:00:00Z",
      layers: [],
    },
  };
  return { ...newBoard(title), nodes: [result] };
}

function dirtySession(key: string, path: string, board: Board): OkSession {
  return okSession(key, path, board, {
    history: recordChange(emptyHistory(), board, { label: "旧操作" }, 1),
    notice: "旧提示",
    saveError: "旧保存错误",
    version: "v-old",
    conflicted: true,
    missing: true,
  });
}

async function rejectionError(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    return error;
  }
  throw new Error("预期应抛出错误");
}

describe("boardSessionsOps 画板会话操作", () => {
  it("editable 仅允许 ok、非只读且不在搬动中的会话", () => {
    const path = boardPath("可编辑");
    const ok = okSession("k1", path);
    expect(editable(ok, () => false, new Set<string>())).toBe(true);
    expect(editable(undefined, () => false, new Set<string>())).toBe(false);
    expect(editable(newerSession("k1", path), () => false, new Set<string>())).toBe(false);
    expect(editable(ok, () => true, new Set<string>())).toBe(false);
    expect(editable(ok, () => false, new Set<string>(["k1"]))).toBe(false);
  });

  it("applyChange 只在可编辑且有变化时 patch、记撤销并排程保存", () => {
    const path = boardPath("编辑");
    const initialBoard = newBoard("编辑");
    const store = makeStore([okSession("k1", path, initialBoard)]);
    const env = editEnv();
    const scheduleSave = vi.fn((_key: string) => {});

    const result = applyChange(store, env, scheduleSave, () => false, new Set<string>(), "k1", { kind: "newPrompt", at: [12, 34] });
    expect(result?.board.nodes).toHaveLength(1);
    expect(result?.board.nodes[0]).toMatchObject({ id: "new-1", type: "prompt", pos: [12, 34], text: "" });
    expect(result?.step?.label).toBe("新建提示词");
    const session = mustOk(store.sessionOf("k1"));
    expect(session.board).toBe(result?.board);
    expect(session.history.undo).toHaveLength(1);
    expect(session.history.undo[0]?.board).toBe(initialBoard);
    expect(scheduleSave).toHaveBeenCalledWith("k1");

    const noop = applyChange(store, env, scheduleSave, () => false, new Set<string>(), "k1", {
      kind: "move",
      moves: [["missing", [5, 5]]],
      drag: null,
    });
    expect(noop?.board).toBe(session.board);
    expect(noop?.step).toBeNull();
    expect(store.sessionOf("k1")).toBe(session);
    expect(scheduleSave).toHaveBeenCalledTimes(1);

    const viewed = applyChange(store, env, scheduleSave, () => false, new Set<string>(), "k1", {
      kind: "viewport",
      viewport: { zoom: 2, x: 10, y: 20 },
    });
    expect(viewed?.step).toBeNull();
    expect(viewed?.board.viewport).toEqual({ zoom: 2, x: 10, y: 20 });
    const afterView = mustOk(store.sessionOf("k1"));
    expect(afterView.board).toBe(viewed?.board);
    expect(afterView.history).toBe(session.history);
    expect(scheduleSave).toHaveBeenCalledTimes(2);

    const blocked: { session: Session; readOnly: boolean; moving: Set<string> }[] = [
      { session: newerSession("k1", path), readOnly: false, moving: new Set<string>() },
      { session: okSession("k1", path), readOnly: true, moving: new Set<string>() },
      { session: okSession("k1", path), readOnly: false, moving: new Set<string>(["k1"]) },
    ];
    for (const c of blocked) {
      const blockedStore = makeStore([c.session]);
      const save = vi.fn((_key: string) => {});
      expect(applyChange(blockedStore, env, save, () => c.readOnly, c.moving, "k1", { kind: "newPrompt", at: [0, 0] })).toBeNull();
      expect(blockedStore.sessionOf("k1")).toBe(c.session);
      expect(save).not.toHaveBeenCalled();
    }
  });

  it("checkChange 对 ok 会话试算且不写入，非 ok 或不存在返回 null", () => {
    const path = boardPath("试算");
    const board = newBoard("试算");
    const store = makeStore([okSession("ok", path, board), newerSession("newer", path)]);
    const env = editEnv();
    const result = checkChange(store, env, "ok", { kind: "newPrompt", at: [1, 2] });
    expect(result?.board.nodes).toHaveLength(1);
    expect(mustOk(store.sessionOf("ok")).board).toBe(board);
    expect(checkChange(store, env, "newer", { kind: "newPrompt", at: [1, 2] })).toBeNull();
    expect(checkChange(store, env, "missing", { kind: "newPrompt", at: [1, 2] })).toBeNull();
  });

  it("travelHistory 可编辑且方向有结果时更新画板与历史并保存，否则早退", () => {
    const path = boardPath("撤销");
    const before = newBoard("撤销");
    const current: Board = {
      ...before,
      nodes: [{ id: "p1", type: "prompt", pos: [1, 2], size: [100, 80], extra: {}, text: "hi" }],
    };
    const history = recordChange(emptyHistory(), before, { label: "新建提示词" }, 10);
    const store = makeStore([okSession("k1", path, current, { history })]);
    const schedule = vi.fn((_key: string) => {});

    travelHistory(store, undo, new Set<string>(), schedule, () => false, new Set<string>(), "k1");
    const latest = mustOk(store.sessionOf("k1"));
    expect(latest.board.nodes).toHaveLength(0);
    expect(latest.history.undo).toHaveLength(0);
    expect(latest.history.redo).toHaveLength(1);
    expect(schedule).toHaveBeenCalledWith("k1");

    const beforeNull = store.sessionsRef.current;
    const direction = vi.fn(() => null);
    travelHistory(store, direction, new Set<string>(), schedule, () => false, new Set<string>(), "k1");
    expect(direction).toHaveBeenCalledTimes(1);
    expect(schedule).toHaveBeenCalledTimes(1);
    expect(store.sessionsRef.current).toBe(beforeNull);

    const blocked: { session: Session; readOnly: boolean; moving: Set<string> }[] = [
      { session: okSession("k2", path, current), readOnly: true, moving: new Set<string>() },
      { session: okSession("k2", path, current), readOnly: false, moving: new Set<string>(["k2"]) },
      { session: newerSession("k2", path), readOnly: false, moving: new Set<string>() },
    ];
    for (const c of blocked) {
      const blockedStore = makeStore([c.session]);
      const dir = vi.fn(() => null);
      const save = vi.fn((_key: string) => {});
      travelHistory(blockedStore, dir, new Set<string>(), save, () => c.readOnly, c.moving, "k2");
      expect(dir).not.toHaveBeenCalled();
      expect(save).not.toHaveBeenCalled();
      expect(blockedStore.sessionOf("k2")).toBe(c.session);
    }
  });

  describe("openBoardPath", () => {
    it("已打开时直接切换活动标签且不读盘", async () => {
      const path = boardPath("已打开");
      const session = okSession("open-1", path);
      const store = makeStore([session]);
      const ports = makePorts();
      const setActive = vi.fn((_key: string) => {});

      expect(await openBoardPath(store, ports, ROOT, true, setActive, path)).toBe(true);
      expect(setActive).toHaveBeenCalledWith("open-1");
      expect(ports.board.read).not.toHaveBeenCalled();
      expect(store.sessionsRef.current).toEqual([session]);

      setActive.mockClear();
      expect(await openBoardPath(store, ports, ROOT, false, setActive, path)).toBe(true);
      expect(setActive).not.toHaveBeenCalled();
      expect(ports.board.read).not.toHaveBeenCalled();
    });

    it("读取主文件打开新会话并按 activate 切换标签", async () => {
      const path = boardPath("主文件");
      const board = newBoard("主文件");
      const ports = makePorts({
        board: { read: vi.fn(async (_path: string) => ({ main: serializeBoard(board), bak: null, version: "v-main" })) },
      });
      const store = makeStore();
      const setActive = vi.fn((_key: string) => {});

      expect(await openBoardPath(store, ports, null, true, setActive, path)).toBe(true);
      expect(ports.board.read).toHaveBeenCalledWith(path);
      expect(ports.files.readFile).not.toHaveBeenCalled();
      expect(store.sessionsRef.current).toHaveLength(1);
      const session = mustOk(store.sessionsRef.current[0]);
      expect(session.path).toBe(path);
      expect(session.key).toMatch(/^[0-9a-f-]{36}$/);
      expect(setActive).toHaveBeenCalledWith(session.key);
      expect(session.board).toEqual(board);
      expect(session.history.undo).toHaveLength(0);
      expect(session.history.redo).toHaveLength(0);
      expect(session.notice).toBeNull();
      expect(session.saveError).toBeNull();
      expect(session.version).toBe("v-main");
      expect(session.conflicted).toBe(false);
      expect(session.missing).toBe(false);

      const path2 = boardPath("不激活");
      const board2 = newBoard("不激活");
      const ports2 = makePorts({
        board: { read: vi.fn(async (_path: string) => ({ main: serializeBoard(board2), bak: null, version: null })) },
      });
      const store2 = makeStore();
      const setActive2 = vi.fn((_key: string) => {});
      expect(await openBoardPath(store2, ports2, null, false, setActive2, path2)).toBe(true);
      expect(store2.sessionsRef.current).toHaveLength(1);
      expect(mustOk(store2.sessionsRef.current[0]).version).toBeNull();
      expect(setActive2).not.toHaveBeenCalled();
    });

    it("主文件损坏时从 .bak 恢复，并在有数据根时还原任务目录图层", async () => {
      const path = boardPath("备份恢复");
      const layered = layeredBoard("备份恢复");
      const ports = makePorts({
        board: { read: vi.fn(async (_path: string) => ({ main: "{坏", bak: serializeBoard(layered), version: "v-bak" })) },
        files: {
          readFile: vi.fn(async (filePath: string) => {
            if (filePath === LAYER_PATH) return encode(LAYERS_JSON);
            throw new Error(`unexpected read: ${filePath}`);
          }),
        },
      });
      const store = makeStore();
      const setActive = vi.fn((_key: string) => {});

      expect(await openBoardPath(store, ports, ROOT, true, setActive, path)).toBe(true);
      expect(ports.files.readFile).toHaveBeenCalledWith(LAYER_PATH);
      const session = mustOk(store.sessionsRef.current[0]);
      expect(session.notice).toBe("画板主文件已损坏，已从备份 .bak 恢复；下次保存会写回主文件。");
      expect(session.version).toBe("v-bak");
      expect(session.board.title).toBe("备份恢复");
      const node = session.board.nodes[0];
      expect(node?.type).toBe("result");
      if (node?.type !== "result") throw new Error("expected result node");
      expect(node.layer_count).toBe(2);
      expect(node.record.layers).toHaveLength(2);
      expect(setActive).toHaveBeenCalledWith(session.key);
    });

    it("主文件与 .bak 都不存在时返回 false 且不改会话", async () => {
      const store = makeStore();
      const ports = makePorts();
      const setActive = vi.fn((_key: string) => {});
      expect(await openBoardPath(store, ports, ROOT, true, setActive, boardPath("不存在"))).toBe(false);
      expect(ports.board.read).toHaveBeenCalledTimes(1);
      expect(ports.files.readFile).not.toHaveBeenCalled();
      expect(store.sessionsRef.current).toEqual([]);
      expect(setActive).not.toHaveBeenCalled();
    });

    it("读到更新版本或损坏文件时加入对应状态的会话", async () => {
      const cases: { path: string; main: string; check: (session: Session) => void }[] = [
        {
          path: boardPath("更新版本"),
          main: JSON.stringify({ format_version: 99 }),
          check: (session) => {
            expect(session.status).toBe("newer");
            if (session.status === "newer") expect(session.version).toBe(99);
          },
        },
        {
          path: boardPath("损坏文件"),
          main: "not json",
          check: (session) => {
            expect(session.status).toBe("corrupt");
            if (session.status === "corrupt") expect(session.reason).toBe("不是有效的 JSON");
          },
        },
      ];
      for (const c of cases) {
        const ports = makePorts({ board: { read: vi.fn(async (_path: string) => ({ main: c.main, bak: null, version: "v-text" })) } });
        const store = makeStore();
        const setActive = vi.fn((_key: string) => {});
        expect(await openBoardPath(store, ports, ROOT, true, setActive, c.path)).toBe(true);
        expect(ports.files.readFile).not.toHaveBeenCalled();
        expect(store.sessionsRef.current).toHaveLength(1);
        const session = store.sessionsRef.current[0];
        expect(session.path).toBe(c.path);
        expect(setActive).toHaveBeenCalledWith(session.key);
        c.check(session);
      }
    });

    it("还原图层失败时抛出带前缀的错误且不加入会话", async () => {
      const path = boardPath("图层损坏");
      const layered = layeredBoard("图层损坏");
      const ports = makePorts({
        board: { read: vi.fn(async (_path: string) => ({ main: serializeBoard(layered), bak: null, version: "v1" })) },
        files: { readFile: vi.fn(async (_path: string) => encode("not valid json")) },
      });
      const store = makeStore();
      const setActive = vi.fn((_key: string) => {});
      const error = await rejectionError(openBoardPath(store, ports, ROOT, true, setActive, path));
      expect(error.message).toBe("打开画板失败：图层元数据损坏");
      expect(store.sessionsRef.current).toEqual([]);
      expect(setActive).not.toHaveBeenCalled();
    });

    it("读盘期间同一路径已打开时切换到已有会话而不重复加入", async () => {
      const path = boardPath("并发打开");
      const board = newBoard("并发打开");
      const store = makeStore();
      const existing = okSession("existing-key", path, board);
      const ports = makePorts({
        board: {
          read: vi.fn(async (_path: string) => {
            store.setSessions([existing]);
            return { main: serializeBoard(board), bak: null, version: "v1" };
          }),
        },
      });
      const setActive = vi.fn((_key: string) => {});
      expect(await openBoardPath(store, ports, null, true, setActive, path)).toBe(true);
      expect(store.sessionsRef.current).toEqual([existing]);
      expect(setActive).toHaveBeenCalledWith("existing-key");
    });
  });

  describe("createBoardSession", () => {
    it("无数据根时直接返回 null", async () => {
      const ports = makePorts();
      const store = makeStore();
      const flush = vi.fn(async (_key: string) => {});
      const setActive = vi.fn((_key: string) => {});
      expect(await createBoardSession(store, ports, null, flush, setActive)).toBeNull();
      expect(ports.board.list).not.toHaveBeenCalled();
      expect(ports.board.listNames).not.toHaveBeenCalled();
      expect(ports.board.write).not.toHaveBeenCalled();
      expect(setActive).not.toHaveBeenCalled();
      expect(flush).not.toHaveBeenCalled();
    });

    it("画板位已满时返回统一文案且不写盘", async () => {
      const ports = makePorts({ board: { list: vi.fn(async () => listing(20, 20)) } });
      const store = makeStore();
      const flush = vi.fn(async (_key: string) => {});
      const setActive = vi.fn((_key: string) => {});
      expect(await createBoardSession(store, ports, ROOT, flush, setActive)).toBe(SLOTS_FULL_20);
      expect(ports.board.listNames).not.toHaveBeenCalled();
      expect(ports.board.write).not.toHaveBeenCalled();
      expect(store.sessionsRef.current).toEqual([]);
      expect(setActive).not.toHaveBeenCalled();
      expect(flush).not.toHaveBeenCalled();
    });

    it("写盘成功时创建会话、记录内容哈希并落盘 createOnly", async () => {
      const ports = makePorts({
        board: { listNames: vi.fn(async (_dir: string) => [`${DEFAULT_BOARD_TITLE}.ugcboard.json`]) },
      });
      const store = makeStore();
      const flush = vi.fn(async (_key: string) => {});
      const setActive = vi.fn((_key: string) => {});
      expect(await createBoardSession(store, ports, ROOT, flush, setActive)).toBeNull();
      const expectedPath = boardPath(`${DEFAULT_BOARD_TITLE} (2)`);
      const board = newBoard();
      const text = serializeBoard(board);
      expect(ports.board.listNames).toHaveBeenCalledWith(BOARDS);
      expect(ports.board.write).toHaveBeenCalledWith(expectedPath, text, { createOnly: true });
      expect(store.sessionsRef.current).toHaveLength(1);
      const session = mustOk(store.sessionsRef.current[0]);
      expect(session.path).toBe(expectedPath);
      expect(session.board).toEqual(board);
      expect(session.version).toBe(await sha256Hex(encode(text)));
      expect(session.history.undo).toHaveLength(0);
      expect(session.notice).toBeNull();
      expect(session.saveError).toBeNull();
      expect(session.conflicted).toBe(false);
      expect(session.missing).toBe(false);
      expect(setActive).toHaveBeenCalledWith(session.key);
      expect(flush).not.toHaveBeenCalled();
    });

    it("写入被画板位拒绝时返回错误文案", async () => {
      const slotsError = new PortError({ kind: "slotsFull", code: "slots_full", message: SLOTS_FULL_20, status: 409 });
      const write = vi.fn(async (_path: string, _text: string, _options?: { version?: string; createOnly?: boolean }) => {
        throw slotsError;
      });
      const ports = makePorts({ board: { write } });
      const store = makeStore();
      const flush = vi.fn(async (_key: string) => {});
      const setActive = vi.fn((_key: string) => {});
      expect(await createBoardSession(store, ports, ROOT, flush, setActive)).toBe(SLOTS_FULL_20);
      expect(write).toHaveBeenCalledWith(boardPath(DEFAULT_BOARD_TITLE), serializeBoard(newBoard()), { createOnly: true });
      expect(store.sessionsRef.current).toEqual([]);
      expect(setActive).not.toHaveBeenCalled();
      expect(flush).not.toHaveBeenCalled();
    });

    it("写入其它错误时保留会话并立即 flush", async () => {
      const write = vi.fn(async (_path: string, _text: string, _options?: { version?: string; createOnly?: boolean }) => {
        throw new Error("磁盘暂时写不了");
      });
      const ports = makePorts({ board: { write } });
      const store = makeStore();
      const flush = vi.fn(async (_key: string) => {});
      const setActive = vi.fn((_key: string) => {});
      expect(await createBoardSession(store, ports, ROOT, flush, setActive)).toBeNull();
      expect(store.sessionsRef.current).toHaveLength(1);
      const session = mustOk(store.sessionsRef.current[0]);
      expect(session.path).toBe(boardPath(DEFAULT_BOARD_TITLE));
      expect(session.version).toBeNull();
      expect(setActive).toHaveBeenCalledWith(session.key);
      expect(flush).toHaveBeenCalledWith(session.key);
      expect(flush).toHaveBeenCalledTimes(1);
    });

    it("画板位列表与文件名列表读取失败时不拦截并照常新建", async () => {
      const ports = makePorts({
        board: {
          list: vi.fn(async () => {
            throw new Error("list failed");
          }),
          listNames: vi.fn(async (_dir: string) => {
            throw new Error("names failed");
          }),
        },
      });
      const store = makeStore();
      const flush = vi.fn(async (_key: string) => {});
      const setActive = vi.fn((_key: string) => {});
      expect(await createBoardSession(store, ports, ROOT, flush, setActive)).toBeNull();
      expect(ports.board.list).toHaveBeenCalledTimes(1);
      expect(ports.board.listNames).toHaveBeenCalledWith(BOARDS);
      expect(ports.board.write).toHaveBeenCalledWith(boardPath(DEFAULT_BOARD_TITLE), serializeBoard(newBoard()), { createOnly: true });
      const session = mustOk(store.sessionsRef.current[0]);
      expect(session.path).toBe(boardPath(DEFAULT_BOARD_TITLE));
      expect(session.version).toBe(await sha256Hex(encode(serializeBoard(newBoard()))));
      expect(setActive).toHaveBeenCalledWith(session.key);
      expect(flush).not.toHaveBeenCalled();
    });
  });

  describe("freePathIn 与 renamedPath", () => {
    it("freePathIn 按磁盘与本页同目录画板去重，支持标题覆盖文件名", async () => {
      const sourcePath = joinPath("/other", "草图.ugcboard.json");
      const store = makeStore([okSession("k1", boardPath("草图")), okSession("k2", joinPath("/other", "草图 (2).ugcboard.json"))]);
      const ports = makePorts({ board: { listNames: vi.fn(async (_dir: string) => ["草图.ugcboard.json"]) } });
      expect(await freePathIn(store, ports, BOARDS, sourcePath)).toBe(boardPath("草图 (2)"));
      expect(ports.board.listNames).toHaveBeenCalledWith(BOARDS);
      expect(await freePathIn(store, ports, BOARDS, sourcePath, "新标题")).toBe(boardPath("新标题"));
    });

    it("freePathIn 在磁盘文件名读取抛错时原样抛出", async () => {
      const ports = makePorts({
        board: {
          listNames: vi.fn(async (_dir: string) => {
            throw new Error("listNames boom");
          }),
        },
      });
      const error = await rejectionError(freePathIn(makeStore(), ports, BOARDS, boardPath("任意")));
      expect(error.message).toBe("listNames boom");
    });

    it("renamedPath 排除自身 key 并按磁盘及同目录已打开画板生成 (2)", async () => {
      const target = "方案";
      const selfPath = boardPath("旧名");

      const diskPorts = makePorts({ board: { listNames: vi.fn(async (_dir: string) => [`${target}.ugcboard.json`]) } });
      expect(await renamedPath(makeStore(), diskPorts, selfPath, target, "self")).toBe(boardPath("方案 (2)"));

      const store = makeStore([
        okSession("self", selfPath),
        okSession("other", boardPath(target)),
        okSession("far", joinPath("/other", `${target} (2).ugcboard.json`)),
      ]);
      const openPorts = makePorts({ board: { listNames: vi.fn(async (_dir: string) => [`${DEFAULT_BOARD_TITLE}.ugcboard.json`]) } });
      expect(await renamedPath(store, openPorts, selfPath, target, "self")).toBe(boardPath("方案 (2)"));

      const selfStore = makeStore([okSession("self", boardPath(target))]);
      const selfPorts = makePorts({ board: { listNames: vi.fn(async (_dir: string) => [`${target}.ugcboard.json`]) } });
      expect(await renamedPath(selfStore, selfPorts, boardPath(target), target, "self")).toBe(boardPath(target));
    });

    it("renamedPath 读取磁盘文件名失败时按空处理但仍避开同目录已打开重名", async () => {
      const ports = makePorts({
        board: {
          listNames: vi.fn(async (_dir: string) => {
            throw new Error("io");
          }),
        },
      });
      const store = makeStore([okSession("other", boardPath("方案"))]);
      expect(await renamedPath(store, ports, boardPath("旧名"), "方案", "self")).toBe(boardPath("方案 (2)"));
      expect(await renamedPath(makeStore(), ports, boardPath("旧名"), "方案", "self")).toBe(boardPath("方案"));
    });
  });

  describe("deleteBoardSession", () => {
    it("先 flush、再带版本删除并通知关闭标签", async () => {
      const path = boardPath("待删除");
      const session = okSession("k1", path, newBoard("待删除"), { version: "v-del" });
      const store = makeStore([session]);
      const events: string[] = [];
      const remove = vi.fn(async (_path: string, _version?: string) => {
        events.push("remove");
      });
      const ports = makePorts({ board: { remove } });
      const flush = vi.fn(async (_key: string) => {
        events.push("flush");
      });
      const drop = vi.fn((_key: string) => {
        events.push("drop");
      });
      await deleteBoardSession(store, ports, flush, drop, "k1");
      expect(events).toEqual(["flush", "remove", "drop"]);
      expect(flush).toHaveBeenCalledWith("k1");
      expect(remove).toHaveBeenCalledWith(path, "v-del");
      expect(drop).toHaveBeenCalledWith("k1");
      expect(store.sessionsRef.current).toEqual([session]);
    });

    it("flush 后会话已不存在则不删除也不关闭", async () => {
      const session = okSession("k1", boardPath("消失"));
      const store = makeStore([session]);
      const ports = makePorts();
      const flush = vi.fn(async (_key: string) => {
        store.setSessions([]);
      });
      const drop = vi.fn((_key: string) => {});
      await deleteBoardSession(store, ports, flush, drop, "k1");
      expect(flush).toHaveBeenCalledWith("k1");
      expect(ports.board.remove).not.toHaveBeenCalled();
      expect(drop).not.toHaveBeenCalled();
      expect(store.sessionsRef.current).toEqual([]);
    });

    it("非 ok 会话删除时不携带 version", async () => {
      const path = boardPath("新版本");
      const store = makeStore([newerSession("n1", path, 5)]);
      const ports = makePorts();
      const flush = vi.fn(async (_key: string) => {});
      const drop = vi.fn((_key: string) => {});
      await deleteBoardSession(store, ports, flush, drop, "n1");
      expect(flush).toHaveBeenCalledWith("n1");
      expect(ports.board.remove).toHaveBeenCalledWith(path, undefined);
      expect(drop).toHaveBeenCalledWith("n1");
    });

    it("保存失败时抛出阻断文案且不删除", async () => {
      const cases: { patch: Partial<OkSession>; expected: string }[] = [
        {
          patch: { saveError: "保存失败", missing: true, conflicted: false },
          expected: "未删除：该画板已不存在，可能已在别处改名或删除",
        },
        {
          patch: { saveError: "保存失败", missing: false, conflicted: true },
          expected: "未删除：画板已在别处修改，请先重新载入",
        },
        {
          patch: { saveError: "保存失败", missing: false, conflicted: false },
          expected: "未删除：未保存的改动没能保存（保存失败）",
        },
      ];
      for (const c of cases) {
        const path = boardPath("阻断删除");
        const session = okSession("k1", path, newBoard("阻断删除"), c.patch);
        const store = makeStore([session]);
        const ports = makePorts();
        const flush = vi.fn(async (_key: string) => {});
        const drop = vi.fn((_key: string) => {});
        const error = await rejectionError(deleteBoardSession(store, ports, flush, drop, "k1"));
        expect(error.message).toBe(c.expected);
        expect(ports.board.remove).not.toHaveBeenCalled();
        expect(drop).not.toHaveBeenCalled();
        expect(store.sessionOf("k1")).toBe(session);
      }
    });

    it("删除端口报缺失或冲突时标记会话并原样抛出", async () => {
      const cases = [
        {
          error: new PortError({ kind: "missing", code: "missing", message: "画板不存在", status: 404 }),
          saveError: MISSING_SAVE,
          conflicted: true,
          missing: true,
        },
        {
          error: new PortError({ kind: "conflict", code: "conflict", message: "画板已在别处修改", status: 409 }),
          saveError: "删除失败：画板已在别处修改",
          conflicted: true,
          missing: false,
        },
      ];
      for (const c of cases) {
        const path = boardPath("删除失败");
        const session = okSession("k1", path, newBoard("删除失败"), { notice: "旧提示", version: "v1" });
        const store = makeStore([session]);
        const remove = vi.fn(async (_path: string, _version?: string) => {
          throw c.error;
        });
        const ports = makePorts({ board: { remove } });
        const flush = vi.fn(async (_key: string) => {});
        const drop = vi.fn((_key: string) => {});
        const patchSpy = vi.spyOn(store, "patch");
        expect(await rejectionError(deleteBoardSession(store, ports, flush, drop, "k1"))).toBe(c.error);
        expect(patchSpy).toHaveBeenCalledTimes(1);
        expect(drop).not.toHaveBeenCalled();
        const latest = mustOk(store.sessionOf("k1"));
        expect(latest.saveError).toBe(c.saveError);
        expect(latest.conflicted).toBe(c.conflicted);
        expect(latest.missing).toBe(c.missing);
        expect(latest.notice).toBe("旧提示");
        expect(latest.version).toBe("v1");
      }
    });

    it("删除端口报其它错误时原样抛出且不改会话", async () => {
      const path = boardPath("删除未知失败");
      const error = new Error("磁盘错误");
      const session = okSession("k1", path, newBoard("删除未知失败"));
      const store = makeStore([session]);
      const remove = vi.fn(async (_path: string, _version?: string) => {
        throw error;
      });
      const ports = makePorts({ board: { remove } });
      const flush = vi.fn(async (_key: string) => {});
      const drop = vi.fn((_key: string) => {});
      const patchSpy = vi.spyOn(store, "patch");
      expect(await rejectionError(deleteBoardSession(store, ports, flush, drop, "k1"))).toBe(error);
      expect(patchSpy).not.toHaveBeenCalled();
      expect(store.sessionOf("k1")).toBe(session);
      expect(drop).not.toHaveBeenCalled();
    });
  });

  describe("archiveBoardSession", () => {
    it("无数据根时直接返回", async () => {
      const path = boardPath("归档");
      const store = makeStore([okSession("k1", path)]);
      const ports = makePorts();
      const flush = vi.fn(async (_key: string) => {});
      const moving = new Set<string>();
      const movedTo = vi.fn((_from: string, _to: string) => {});
      await archiveBoardSession(store, ports, null, flush, moving, movedTo, path);
      expect(flush).not.toHaveBeenCalled();
      expect(ports.board.listNames).not.toHaveBeenCalled();
      expect(ports.board.archive).not.toHaveBeenCalled();
      expect(movedTo).not.toHaveBeenCalled();
      expect(moving.size).toBe(0);
    });

    it("未打开画板直接搬移且不带 version，并处理归档目录重名", async () => {
      const path = boardPath("归档对象");
      const store = makeStore();
      const moving = new Set<string>();
      const listNames = vi.fn(async (_dir: string) => ["归档对象.ugcboard.json"]);
      const archive = vi.fn(async (_from: string, _to: string, _version?: string) => {});
      const ports = makePorts({ board: { listNames, archive } });
      const flush = vi.fn(async (_key: string) => {});
      const movedTo = vi.fn((_from: string, _to: string) => {});
      await archiveBoardSession(store, ports, ROOT, flush, moving, movedTo, path);
      const to = archivedPath("归档对象 (2)");
      expect(listNames).toHaveBeenCalledWith(ARCHIVE);
      expect(archive).toHaveBeenCalledWith(path, to, undefined);
      expect(movedTo).toHaveBeenCalledWith(path, to);
      expect(flush).not.toHaveBeenCalled();
      expect(moving.size).toBe(0);
    });

    it("已打开且正在搬动时早退", async () => {
      const path = boardPath("搬动中");
      const session = okSession("k1", path);
      const store = makeStore([session]);
      const moving = new Set<string>(["k1"]);
      const ports = makePorts();
      const flush = vi.fn(async (_key: string) => {});
      const movedTo = vi.fn((_from: string, _to: string) => {});
      await archiveBoardSession(store, ports, ROOT, flush, moving, movedTo, path);
      expect(flush).not.toHaveBeenCalled();
      expect(ports.board.listNames).not.toHaveBeenCalled();
      expect(ports.board.archive).not.toHaveBeenCalled();
      expect(movedTo).not.toHaveBeenCalled();
      expect(moving.has("k1")).toBe(true);
      expect(store.sessionOf("k1")).toBe(session);
    });

    it("已打开画板先 flush、再带 version 搬移并清理 moving", async () => {
      const path = boardPath("归档板");
      const session = okSession("k1", path, newBoard("归档板"), { version: "v-arch" });
      const store = makeStore([session]);
      const moving = new Set<string>();
      const events: string[] = [];
      const listNames = vi.fn(async (_dir: string) => [] as string[]);
      const archive = vi.fn(async (_from: string, _to: string, _version?: string) => {
        events.push("archive");
      });
      const ports = makePorts({ board: { listNames, archive } });
      const flush = vi.fn(async (_key: string) => {
        expect(moving.has("k1")).toBe(true);
        events.push("flush");
      });
      const movedTo = vi.fn((_from: string, _to: string) => {
        events.push("movedTo");
      });
      await archiveBoardSession(store, ports, ROOT, flush, moving, movedTo, path);
      const to = archivedPath("归档板");
      expect(events).toEqual(["flush", "archive", "movedTo"]);
      expect(flush).toHaveBeenCalledWith("k1");
      expect(listNames).toHaveBeenCalledWith(ARCHIVE);
      expect(archive).toHaveBeenCalledWith(path, to, "v-arch");
      expect(movedTo).toHaveBeenCalledWith(path, to);
      expect(moving.size).toBe(0);
    });

    it("已打开画板保存失败时抛出阻断文案并清理 moving", async () => {
      const path = boardPath("归档阻断");
      const session = okSession("k1", path, newBoard("归档阻断"), { saveError: "保存失败", conflicted: true, missing: false });
      const store = makeStore([session]);
      const moving = new Set<string>();
      const ports = makePorts();
      const flush = vi.fn(async (_key: string) => {});
      const movedTo = vi.fn((_from: string, _to: string) => {});
      const error = await rejectionError(archiveBoardSession(store, ports, ROOT, flush, moving, movedTo, path));
      expect(error.message).toBe("未删除：画板已在别处修改，请先重新载入");
      expect(flush).toHaveBeenCalledWith("k1");
      expect(ports.board.listNames).not.toHaveBeenCalled();
      expect(ports.board.archive).not.toHaveBeenCalled();
      expect(movedTo).not.toHaveBeenCalled();
      expect(moving.size).toBe(0);
      expect(store.sessionOf("k1")).toBe(session);
    });

    it("归档端口失败时原样抛出并清理 moving", async () => {
      const path = boardPath("归档失败");
      const error = new PortError({ kind: "conflict", code: "conflict", message: "归档失败", status: 409 });
      const session = okSession("k1", path, newBoard("归档失败"), { version: "v1" });
      const store = makeStore([session]);
      const moving = new Set<string>();
      const archive = vi.fn(async (_from: string, _to: string, _version?: string) => {
        throw error;
      });
      const ports = makePorts({ board: { archive } });
      const flush = vi.fn(async (_key: string) => {});
      const movedTo = vi.fn((_from: string, _to: string) => {});
      expect(await rejectionError(archiveBoardSession(store, ports, ROOT, flush, moving, movedTo, path))).toBe(error);
      expect(archive).toHaveBeenCalledWith(path, archivedPath("归档失败"), "v1");
      expect(flush).toHaveBeenCalledTimes(1);
      expect(movedTo).not.toHaveBeenCalled();
      expect(moving.size).toBe(0);
    });
  });

  describe("unarchiveBoardSession", () => {
    it("无数据根时返回 null 且不访问端口", async () => {
      const ports = makePorts();
      const movedTo = vi.fn((_from: string, _to: string) => {});
      expect(await unarchiveBoardSession(makeStore(), ports, null, movedTo, archivedPath("归档"))).toBeNull();
      expect(ports.board.list).not.toHaveBeenCalled();
      expect(ports.board.listNames).not.toHaveBeenCalled();
      expect(ports.board.unarchive).not.toHaveBeenCalled();
      expect(movedTo).not.toHaveBeenCalled();
    });

    it("画板位已满时返回统一文案", async () => {
      const ports = makePorts({ board: { list: vi.fn(async () => listing(20, 20)) } });
      const movedTo = vi.fn((_from: string, _to: string) => {});
      expect(await unarchiveBoardSession(makeStore(), ports, ROOT, movedTo, archivedPath("归档"))).toBe(SLOTS_FULL_20);
      expect(ports.board.listNames).not.toHaveBeenCalled();
      expect(ports.board.unarchive).not.toHaveBeenCalled();
      expect(movedTo).not.toHaveBeenCalled();
    });

    it("成功取消归档时改名搬回画板目录并通知 movedTo", async () => {
      const from = archivedPath("归档画板");
      const ports = makePorts({
        board: {
          list: vi.fn(async () => listing(1, 20)),
          listNames: vi.fn(async (_dir: string) => [] as string[]),
        },
      });
      const movedTo = vi.fn((_from: string, _to: string) => {});
      expect(await unarchiveBoardSession(makeStore(), ports, ROOT, movedTo, from)).toBeNull();
      const to = boardPath("归档画板");
      expect(ports.board.list).toHaveBeenCalledTimes(1);
      expect(ports.board.listNames).toHaveBeenCalledWith(BOARDS);
      expect(ports.board.unarchive).toHaveBeenCalledWith(from, to);
      expect(movedTo).toHaveBeenCalledWith(from, to);
    });

    it("取消归档遇到 slotsFull 时返回错误文案", async () => {
      const from = archivedPath("归档画板");
      const slotsError = new PortError({ kind: "slotsFull", code: "slots_full", message: SLOTS_FULL_20, status: 409 });
      const unarchive = vi.fn(async (_from: string, _to: string) => {
        throw slotsError;
      });
      const ports = makePorts({ board: { list: vi.fn(async () => listing(19, 20)), unarchive } });
      const movedTo = vi.fn((_from: string, _to: string) => {});
      expect(await unarchiveBoardSession(makeStore(), ports, ROOT, movedTo, from)).toBe(SLOTS_FULL_20);
      expect(unarchive).toHaveBeenCalledWith(from, boardPath("归档画板"));
      expect(movedTo).not.toHaveBeenCalled();
    });

    it("取消归档遇到其它错误时原样抛出", async () => {
      const boom = new Error("搬回失败");
      const unarchive = vi.fn(async (_from: string, _to: string) => {
        throw boom;
      });
      const ports = makePorts({ board: { unarchive } });
      const movedTo = vi.fn((_from: string, _to: string) => {});
      expect(await rejectionError(unarchiveBoardSession(makeStore(), ports, ROOT, movedTo, archivedPath("归档画板")))).toBe(boom);
      expect(movedTo).not.toHaveBeenCalled();
    });
  });

  describe("copyAsNewBoardSession", () => {
    it("无数据根时返回 null", async () => {
      const ports = makePorts();
      const openPath = vi.fn(async (_path: string, _activate: boolean) => true);
      expect(await copyAsNewBoardSession(makeStore(), ports, null, openPath, archivedPath("归档"))).toBeNull();
      expect(ports.board.read).not.toHaveBeenCalled();
      expect(ports.board.list).not.toHaveBeenCalled();
      expect(ports.board.write).not.toHaveBeenCalled();
      expect(openPath).not.toHaveBeenCalled();
    });

    it("已打开会话直接使用内存画板复制并打开新路径", async () => {
      const from = archivedPath("归档内存");
      const memoryBoard = newBoard("内存标题");
      const store = makeStore([okSession("open-1", from, memoryBoard)]);
      const ports = makePorts({
        board: {
          list: vi.fn(async () => listing(1, 20)),
          listNames: vi.fn(async (_dir: string) => [] as string[]),
        },
      });
      const openPath = vi.fn(async (_path: string, _activate: boolean) => true);
      expect(await copyAsNewBoardSession(store, ports, ROOT, openPath, from)).toBeNull();
      const to = boardPath("内存标题");
      expect(ports.board.read).not.toHaveBeenCalled();
      expect(ports.board.listNames).toHaveBeenCalledWith(BOARDS);
      expect(ports.board.write).toHaveBeenCalledWith(to, serializeBoard(memoryBoard), { createOnly: true });
      expect(openPath).toHaveBeenCalledWith(to, true);
    });

    it("未打开会话读盘校验后按标题写入并打开", async () => {
      const from = archivedPath("归档磁盘");
      const diskBoard = newBoard("磁盘标题");
      const ports = makePorts({
        board: {
          read: vi.fn(async (_path: string) => ({ main: serializeBoard(diskBoard), bak: null, version: "v-disk" })),
          list: vi.fn(async () => listing(1, 20)),
          listNames: vi.fn(async (_dir: string) => [] as string[]),
        },
      });
      const openPath = vi.fn(async (_path: string, _activate: boolean) => true);
      expect(await copyAsNewBoardSession(makeStore(), ports, ROOT, openPath, from)).toBeNull();
      const to = boardPath("磁盘标题");
      expect(ports.board.read).toHaveBeenCalledWith(from);
      expect(ports.board.write).toHaveBeenCalledWith(to, serializeBoard(diskBoard), { createOnly: true });
      expect(openPath).toHaveBeenCalledWith(to, true);
    });

    it("未打开会话读到更新版本或损坏文件时报错", async () => {
      const cases: { main: string; expected: string }[] = [
        { main: JSON.stringify({ format_version: 7 }), expected: "画板格式版本 7 高于本应用" },
        { main: "bad json", expected: "不是有效的 JSON" },
      ];
      for (const c of cases) {
        const from = archivedPath("坏画板");
        const ports = makePorts({ board: { read: vi.fn(async (_path: string) => ({ main: c.main, bak: null, version: "v1" })) } });
        const openPath = vi.fn(async (_path: string, _activate: boolean) => true);
        const error = await rejectionError(copyAsNewBoardSession(makeStore(), ports, ROOT, openPath, from));
        expect(error.message).toBe(c.expected);
        expect(ports.board.list).not.toHaveBeenCalled();
        expect(ports.board.write).not.toHaveBeenCalled();
        expect(openPath).not.toHaveBeenCalled();
      }
    });

    it("画板位已满时返回统一文案且不写盘", async () => {
      const from = archivedPath("归档满");
      const store = makeStore([okSession("open", from, newBoard("满"))]);
      const ports = makePorts({ board: { list: vi.fn(async () => listing(20, 20)) } });
      const openPath = vi.fn(async (_path: string, _activate: boolean) => true);
      expect(await copyAsNewBoardSession(store, ports, ROOT, openPath, from)).toBe(SLOTS_FULL_20);
      expect(ports.board.listNames).not.toHaveBeenCalled();
      expect(ports.board.write).not.toHaveBeenCalled();
      expect(openPath).not.toHaveBeenCalled();
    });

    it("写入被画板位拒绝时返回错误文案", async () => {
      const from = archivedPath("归档写满");
      const memoryBoard = newBoard("写满");
      const store = makeStore([okSession("open", from, memoryBoard)]);
      const write = vi.fn(async (_path: string, _text: string, _options?: { version?: string; createOnly?: boolean }) => {
        throw new PortError({ kind: "slotsFull", code: "slots_full", message: SLOTS_FULL_20, status: 409 });
      });
      const ports = makePorts({ board: { write } });
      const openPath = vi.fn(async (_path: string, _activate: boolean) => true);
      expect(await copyAsNewBoardSession(store, ports, ROOT, openPath, from)).toBe(SLOTS_FULL_20);
      expect(write).toHaveBeenCalledWith(boardPath("写满"), serializeBoard(memoryBoard), { createOnly: true });
      expect(openPath).not.toHaveBeenCalled();
    });

    it("写入其它错误时原样抛出", async () => {
      const from = archivedPath("归档副本失败");
      const error = new Error("写入副本失败");
      const store = makeStore([okSession("open", from, newBoard("副本失败"))]);
      const write = vi.fn(async (_path: string, _text: string, _options?: { version?: string; createOnly?: boolean }) => {
        throw error;
      });
      const ports = makePorts({ board: { write } });
      const openPath = vi.fn(async (_path: string, _activate: boolean) => true);
      expect(await rejectionError(copyAsNewBoardSession(store, ports, ROOT, openPath, from))).toBe(error);
      expect(openPath).not.toHaveBeenCalled();
    });
  });

  describe("renameBoardSession", () => {
    it("拒绝非 ok 会话与不存在会话", async () => {
      for (const store of [makeStore(), makeStore([newerSession("k1", boardPath("旧"))])]) {
        const ports = makePorts();
        const flush = vi.fn(async (_key: string) => {});
        const apply = vi.fn((_key: string, _change: BoardChange): EditResult | null => null);
        const movedTo = vi.fn((_from: string, _to: string) => {});
        const moving = new Set<string>();
        const result = await renameBoardSession(store, ports, flush, apply, movedTo, () => false, moving, "k1", "新标题");
        expect(result).toBe("画板无法打开，不能重命名");
        expect(flush).not.toHaveBeenCalled();
        expect(apply).not.toHaveBeenCalled();
        expect(movedTo).not.toHaveBeenCalled();
        expect(ports.board.rename).not.toHaveBeenCalled();
        expect(moving.size).toBe(0);
      }
    });

    it("在 moving、标题去空白后未变、归档只读时早退", async () => {
      const path = boardPath("原标题");
      {
        const session = okSession("k1", path, newBoard("原标题"));
        const store = makeStore([session]);
        const moving = new Set<string>(["k1"]);
        const ports = makePorts();
        const flush = vi.fn(async (_key: string) => {});
        const apply = vi.fn((_key: string, _change: BoardChange): EditResult | null => null);
        const movedTo = vi.fn((_from: string, _to: string) => {});
        const result = await renameBoardSession(store, ports, flush, apply, movedTo, () => false, moving, "k1", "新标题");
        expect(result).toBeNull();
        expect(flush).not.toHaveBeenCalled();
        expect(ports.board.listNames).not.toHaveBeenCalled();
        expect(apply).not.toHaveBeenCalled();
        expect(movedTo).not.toHaveBeenCalled();
        expect(moving.has("k1")).toBe(true);
        expect(store.sessionOf("k1")).toBe(session);
      }
      {
        const session = okSession("k1", path, newBoard("原标题"));
        const store = makeStore([session]);
        const moving = new Set<string>();
        const ports = makePorts();
        const flush = vi.fn(async (_key: string) => {});
        const apply = vi.fn((_key: string, _change: BoardChange): EditResult | null => null);
        const movedTo = vi.fn((_from: string, _to: string) => {});
        const result = await renameBoardSession(store, ports, flush, apply, movedTo, () => false, moving, "k1", "  原标题  ");
        expect(result).toBeNull();
        expect(flush).not.toHaveBeenCalled();
        expect(ports.board.listNames).not.toHaveBeenCalled();
        expect(apply).not.toHaveBeenCalled();
        expect(movedTo).not.toHaveBeenCalled();
        expect(store.sessionOf("k1")).toBe(session);
        expect(moving.size).toBe(0);
      }
      {
        const archived = archivedPath("归档板");
        const session = okSession("k1", archived, newBoard("原标题"));
        const store = makeStore([session]);
        const moving = new Set<string>();
        const ports = makePorts();
        const flush = vi.fn(async (_key: string) => {});
        const apply = vi.fn((_key: string, _change: BoardChange): EditResult | null => null);
        const movedTo = vi.fn((_from: string, _to: string) => {});
        const result = await renameBoardSession(store, ports, flush, apply, movedTo, (p) => p === archived, moving, "k1", "新标题");
        expect(result).toBe(ARCHIVE_TEXT.readOnly);
        const latest = mustOk(store.sessionOf("k1"));
        expect(latest.notice).toBe(ARCHIVE_TEXT.readOnly);
        expect(latest.board.title).toBe("原标题");
        expect(flush).not.toHaveBeenCalled();
        expect(ports.board.listNames).not.toHaveBeenCalled();
        expect(ports.board.rename).not.toHaveBeenCalled();
        expect(apply).not.toHaveBeenCalled();
        expect(movedTo).not.toHaveBeenCalled();
        expect(moving.size).toBe(0);
      }
    });

    it("成功时按 flush→rename→movedTo→apply→flush 执行并清理 moving", async () => {
      const from = boardPath("原标题");
      const session = okSession("k1", from, newBoard("原标题"));
      const store = makeStore([session]);
      const moving = new Set<string>();
      const events: string[] = [];
      const ports = makePorts({
        board: {
          listNames: vi.fn(async (_dir: string) => [] as string[]),
          rename: vi.fn(async (_from: string, _to: string, _version?: string) => {
            events.push("rename");
          }),
        },
      });
      const flush = vi.fn(async (_key: string) => {
        events.push("flush");
      });
      const movedTo = vi.fn((_from: string, to: string) => {
        events.push("movedTo");
        store.setSessions(store.sessionsRef.current.map((s) => (s.key === "k1" ? { ...s, path: to } : s)));
      });
      const scheduleSave = vi.fn((_key: string) => {});
      const env = editEnv();
      const apply = vi.fn((key: string, change: BoardChange): EditResult | null => {
        events.push("apply");
        expect(moving.has(key)).toBe(false);
        return applyChange(store, env, scheduleSave, () => false, moving, key, change);
      });
      const result = await renameBoardSession(store, ports, flush, apply, movedTo, () => false, moving, "k1", "  新标题  ");
      expect(result).toBeNull();
      const nextPath = boardPath("新标题");
      expect(events).toEqual(["flush", "rename", "movedTo", "apply", "flush"]);
      expect(ports.board.rename).toHaveBeenCalledWith(from, nextPath, "v1");
      expect(movedTo).toHaveBeenCalledWith(from, nextPath);
      expect(apply).toHaveBeenCalledWith("k1", { kind: "title", title: "新标题" });
      expect(scheduleSave).toHaveBeenCalledWith("k1");
      expect(flush).toHaveBeenCalledTimes(2);
      expect(flush).toHaveBeenNthCalledWith(1, "k1");
      expect(flush).toHaveBeenNthCalledWith(2, "k1");
      const latest = mustOk(store.sessionOf("k1"));
      expect(latest.path).toBe(nextPath);
      expect(latest.board.title).toBe("新标题");
      expect(latest.notice).toBeNull();
      expect(moving.has("k1")).toBe(false);
    });

    it("标题全空白时回落默认标题", async () => {
      const from = boardPath("原标题");
      const store = makeStore([okSession("k1", from, newBoard("原标题"))]);
      const moving = new Set<string>();
      const ports = makePorts();
      const flush = vi.fn(async (_key: string) => {});
      const env = editEnv();
      const apply = vi.fn((key: string, change: BoardChange): EditResult | null => applyChange(store, env, () => {}, () => false, moving, key, change));
      const movedTo = vi.fn((_from: string, _to: string) => {});
      const result = await renameBoardSession(store, ports, flush, apply, movedTo, () => false, moving, "k1", "   ");
      expect(result).toBeNull();
      const to = boardPath(DEFAULT_BOARD_TITLE);
      expect(ports.board.rename).toHaveBeenCalledWith(from, to, "v1");
      expect(movedTo).toHaveBeenCalledWith(from, to);
      expect(apply).toHaveBeenCalledWith("k1", { kind: "title", title: DEFAULT_BOARD_TITLE });
      expect(mustOk(store.sessionOf("k1")).board.title).toBe(DEFAULT_BOARD_TITLE);
      expect(flush).toHaveBeenCalledTimes(2);
      expect(moving.size).toBe(0);
    });

    it("新标题对应路径未变时不改名文件但仍应用标题并保存", async () => {
      const path = boardPath("新名字");
      const store = makeStore([okSession("k1", path, newBoard("旧名字"))]);
      const moving = new Set<string>();
      const ports = makePorts({ board: { listNames: vi.fn(async (_dir: string) => ["新名字.ugcboard.json"]) } });
      const flush = vi.fn(async (_key: string) => {});
      const env = editEnv();
      const apply = vi.fn((key: string, change: BoardChange): EditResult | null => applyChange(store, env, () => {}, () => false, moving, key, change));
      const movedTo = vi.fn((_from: string, _to: string) => {});
      const result = await renameBoardSession(store, ports, flush, apply, movedTo, () => false, moving, "k1", "新名字");
      expect(result).toBeNull();
      expect(ports.board.rename).not.toHaveBeenCalled();
      expect(movedTo).toHaveBeenCalledWith(path, path);
      expect(apply).toHaveBeenCalledWith("k1", { kind: "title", title: "新名字" });
      expect(mustOk(store.sessionOf("k1")).board.title).toBe("新名字");
      expect(flush).toHaveBeenCalledTimes(2);
      expect(moving.size).toBe(0);
    });

    it("应用标题被拒或最终落盘产生 saveError 时把错误回传调用方", async () => {
      // 1) apply 返回 null → 不视为成功
      {
        const from = boardPath("不可编辑");
        const store = makeStore([okSession("k1", from, newBoard("不可编辑"))]);
        const ports = makePorts();
        const flush = vi.fn(async (_key: string) => {});
        const apply = vi.fn((_key: string, _change: BoardChange): EditResult | null => null);
        const result = await renameBoardSession(store, ports, flush, apply, () => {}, () => false, new Set(), "k1", "改后名");
        expect(result).toBe("画板当前不可编辑，未能保存新标题");
        expect(flush).toHaveBeenCalledTimes(1);
      }
      // 2) 第二次 flush 写入失败并在会话上记下 saveError → 改名返回该错误
      {
        const from = boardPath("最终落盘失败");
        const store = makeStore([okSession("k1", from, newBoard("最终落盘失败"))]);
        const moving = new Set<string>();
        const ports = makePorts();
        let flushCount = 0;
        const flush = vi.fn(async (key: string) => {
          flushCount += 1;
          if (flushCount === 2) store.patch(key, (s) => ({ ...s, saveError: "未能保存到磁盘：只读介质" }));
        });
        const env = editEnv();
        const apply = vi.fn((key: string, change: BoardChange): EditResult | null => applyChange(store, env, () => {}, () => false, moving, key, change));
        const result = await renameBoardSession(store, ports, flush, apply, () => {}, () => false, moving, "k1", "新名");
        expect(result).toBe("未能保存到磁盘：只读介质");
        expect(flush).toHaveBeenCalledTimes(2);
      }
    });

    it("flush 后会话消失时返回无法打开且不继续改名", async () => {
      const from = boardPath("原标题");
      const store = makeStore([okSession("k1", from, newBoard("原标题"))]);
      const moving = new Set<string>();
      const ports = makePorts();
      const flush = vi.fn(async (_key: string) => {
        store.setSessions([]);
      });
      const apply = vi.fn((_key: string, _change: BoardChange): EditResult | null => null);
      const movedTo = vi.fn((_from: string, _to: string) => {});
      const result = await renameBoardSession(store, ports, flush, apply, movedTo, () => false, moving, "k1", "新标题");
      expect(result).toBe("画板无法打开，不能重命名");
      expect(flush).toHaveBeenCalledTimes(1);
      expect(ports.board.listNames).not.toHaveBeenCalled();
      expect(ports.board.rename).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      expect(movedTo).not.toHaveBeenCalled();
      expect(moving.size).toBe(0);
    });

    it("flush 后存在 saveError 时直接返回该错误", async () => {
      const from = boardPath("原标题");
      const store = makeStore([okSession("k1", from, newBoard("原标题"), { saveError: "未能保存：磁盘满" })]);
      const moving = new Set<string>();
      const ports = makePorts();
      const flush = vi.fn(async (_key: string) => {});
      const apply = vi.fn((_key: string, _change: BoardChange): EditResult | null => null);
      const movedTo = vi.fn((_from: string, _to: string) => {});
      const result = await renameBoardSession(store, ports, flush, apply, movedTo, () => false, moving, "k1", "新标题");
      expect(result).toBe("未能保存：磁盘满");
      expect(flush).toHaveBeenCalledTimes(1);
      expect(ports.board.listNames).not.toHaveBeenCalled();
      expect(ports.board.rename).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      expect(movedTo).not.toHaveBeenCalled();
      expect(moving.size).toBe(0);
    });

    it("改名端口抛错时补 notice、返回重命名失败并清理 moving", async () => {
      const from = boardPath("原标题");
      const error = new PortError({ kind: "conflict", code: "conflict", message: "画板已在别处修改", status: 409 });
      const session = okSession("k1", from, newBoard("原标题"));
      const store = makeStore([session]);
      const moving = new Set<string>();
      const rename = vi.fn(async (_from: string, _to: string, _version?: string) => {
        throw error;
      });
      const ports = makePorts({ board: { rename } });
      const flush = vi.fn(async (_key: string) => {});
      const apply = vi.fn((_key: string, _change: BoardChange): EditResult | null => null);
      const movedTo = vi.fn((_from: string, _to: string) => {});
      const result = await renameBoardSession(store, ports, flush, apply, movedTo, () => false, moving, "k1", "新标题");
      const reason = "重命名失败：画板已在别处修改";
      expect(result).toBe(reason);
      const latest = mustOk(store.sessionOf("k1"));
      expect(latest.notice).toBe(reason);
      expect(latest.board.title).toBe("原标题");
      expect(flush).toHaveBeenCalledTimes(1);
      expect(rename).toHaveBeenCalledWith(from, boardPath("新标题"), "v1");
      expect(movedTo).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      expect(moving.size).toBe(0);
    });
  });

  describe("renameBoardAtPath", () => {
    it("已打开画板按会话 key 走 renameBoardSession", async () => {
      const from = boardPath("列表已开");
      const lookup = from.replace(".ugcboard.json", ".UGCBOARD.JSON");
      const store = makeStore([okSession("session-key-9", from, newBoard("列表已开"))]);
      const moving = new Set<string>();
      const ports = makePorts();
      const flush = vi.fn(async (_key: string) => {});
      const env = editEnv();
      const apply = vi.fn((key: string, change: BoardChange): EditResult | null => applyChange(store, env, () => {}, () => false, moving, key, change));
      const movedTo = vi.fn((_from: string, _to: string) => {});
      const result = await renameBoardAtPath(store, ports, flush, apply, movedTo, () => false, moving, lookup, "列表新名");
      expect(result).toBeNull();
      const to = boardPath("列表新名");
      expect(ports.board.read).not.toHaveBeenCalled();
      expect(ports.board.rename).toHaveBeenCalledWith(from, to, "v1");
      expect(flush).toHaveBeenCalledTimes(2);
      expect(flush).toHaveBeenNthCalledWith(1, "session-key-9");
      expect(flush).toHaveBeenNthCalledWith(2, "session-key-9");
      expect(apply).toHaveBeenCalledWith("session-key-9", { kind: "title", title: "列表新名" });
      expect(movedTo).toHaveBeenCalledWith(from, to);
      expect(moving.size).toBe(0);
    });

    it("未打开归档画板只读拒绝且不读盘", async () => {
      const archived = archivedPath("旧归档");
      const ports = makePorts();
      const flush = vi.fn(async (_key: string) => {});
      const apply = vi.fn((_key: string, _change: BoardChange): EditResult | null => null);
      const movedTo = vi.fn((_from: string, _to: string) => {});
      const store = makeStore();
      const result = await renameBoardAtPath(store, ports, flush, apply, movedTo, (p) => p === archived, new Set<string>(), archived, "新名");
      expect(result).toBe(ARCHIVE_TEXT.readOnly);
      expect(ports.board.read).not.toHaveBeenCalled();
      expect(ports.board.rename).not.toHaveBeenCalled();
      expect(ports.board.write).not.toHaveBeenCalled();
      expect(flush).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      expect(movedTo).not.toHaveBeenCalled();
      expect(store.sessionsRef.current).toEqual([]);
    });

    it("未打开画板读到更新版本或损坏文件时返回对应文案", async () => {
      const cases = [
        {
          main: JSON.stringify({ format_version: 99 }),
          expected: "画板格式版本 99 高于本应用，不能重命名",
        },
        {
          main: "not json",
          expected: "画板文件已损坏，不能重命名：不是有效的 JSON",
        },
      ];
      for (const c of cases) {
        const path = boardPath("未打开坏画板");
        const ports = makePorts({ board: { read: vi.fn(async (_p: string) => ({ main: c.main, bak: null, version: "v1" })) } });
        const flush = vi.fn(async (_key: string) => {});
        const apply = vi.fn((_key: string, _change: BoardChange): EditResult | null => null);
        const movedTo = vi.fn((_from: string, _to: string) => {});
        const result = await renameBoardAtPath(makeStore(), ports, flush, apply, movedTo, () => false, new Set<string>(), path, "新标题");
        expect(result).toBe(c.expected);
        expect(ports.board.read).toHaveBeenCalledWith(path);
        expect(ports.board.listNames).not.toHaveBeenCalled();
        expect(ports.board.rename).not.toHaveBeenCalled();
        expect(ports.board.write).not.toHaveBeenCalled();
        expect(flush).not.toHaveBeenCalled();
      }
    });

    it("未打开画板标题未变时返回 null 且不写回", async () => {
      const path = boardPath("未变");
      const board = newBoard("未变");
      const ports = makePorts({ board: { read: vi.fn(async (_p: string) => ({ main: serializeBoard(board), bak: null, version: "v1" })) } });
      const flush = vi.fn(async (_key: string) => {});
      const apply = vi.fn((_key: string, _change: BoardChange): EditResult | null => null);
      const movedTo = vi.fn((_from: string, _to: string) => {});
      const result = await renameBoardAtPath(makeStore(), ports, flush, apply, movedTo, () => false, new Set<string>(), path, "  未变  ");
      expect(result).toBeNull();
      expect(ports.board.read).toHaveBeenCalledWith(path);
      expect(ports.board.listNames).not.toHaveBeenCalled();
      expect(ports.board.rename).not.toHaveBeenCalled();
      expect(ports.board.write).not.toHaveBeenCalled();
      expect(flush).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      expect(movedTo).not.toHaveBeenCalled();
    });

    it("未打开画板通过单次带版本 renameText 原子提交标题与路径，验证最终文件、内容与备份", async () => {
      const from = boardPath("旧路径名");
      const oldBoard = newBoard("旧标题");
      const oldMain = serializeBoard(oldBoard);
      const oldBak = serializeBoard({ ...oldBoard, title: "备份标题" });
      const oldVer = await sha256Hex(encode(oldMain));
      const fake = createFakePort({
        userRoot: ROOT,
        boards: [{ path: from, main: oldMain, bak: oldBak, version: oldVer }],
      });
      const flush = vi.fn(async (_key: string) => {});
      const apply = vi.fn((_key: string, _change: BoardChange): EditResult | null => null);
      const movedTo = vi.fn((_from: string, _to: string) => {});
      const result = await renameBoardAtPath(makeStore(), fake, flush, apply, movedTo, () => false, new Set<string>(), from, "  新标题  ");
      expect(result).toBeNull();
      const to = boardPath("新标题");
      const expectedMain = serializeBoard({ ...oldBoard, title: "新标题" });
      expect(fake.calls.rename).toHaveLength(0);
      expect(fake.calls.write).toHaveLength(0);
      expect(fake.calls.renameText).toEqual([{ from, to, text: expectedMain, version: oldVer }]);
      expect((await fake.board.read(from)).main).toBeNull();
      const saved = await fake.board.read(to);
      expect(saved.main).toBe(expectedMain);
      expect(saved.bak).toBe(oldBak);
      expect(saved.version).toBe(await sha256Hex(encode(expectedMain)));
      expect(flush).not.toHaveBeenCalled();
      expect(apply).not.toHaveBeenCalled();
      expect(movedTo).not.toHaveBeenCalled();
    });

    it("未打开画板目标路径未变时仍经带版本 renameText 写回标题并保留备份", async () => {
      const path = boardPath("新标题");
      const oldBoard = newBoard("旧标题");
      const oldMain = serializeBoard(oldBoard);
      const oldVer = await sha256Hex(encode(oldMain));
      const fake = createFakePort({
        userRoot: ROOT,
        boards: [{ path, main: oldMain, bak: null, version: oldVer }],
      });
      const result = await renameBoardAtPath(makeStore(), fake, vi.fn(async (_key: string) => {}), vi.fn((_key: string, _change: BoardChange): EditResult | null => null), vi.fn((_from: string, _to: string) => {}), () => false, new Set<string>(), path, "新标题");
      expect(result).toBeNull();
      const expectedMain = serializeBoard({ ...oldBoard, title: "新标题" });
      expect(fake.calls.rename).toHaveLength(0);
      expect(fake.calls.write).toHaveLength(0);
      expect(fake.calls.renameText).toEqual([{ from: path, to: path, text: expectedMain, version: oldVer }]);
      const saved = await fake.board.read(path);
      expect(saved.main).toBe(expectedMain);
      expect(saved.bak).toBe(oldMain);
      expect(saved.version).toBe(await sha256Hex(encode(expectedMain)));
    });

    it("未打开画板写入失败、并发更新或并发删除时保留原路径/内容/备份且不重建已删文件", async () => {
      const path = boardPath("旧路径名");
      const oldBoard = newBoard("旧标题");
      const oldMain = serializeBoard(oldBoard);
      const oldBak = serializeBoard({ ...oldBoard, title: "旧备份" });
      const oldVer = await sha256Hex(encode(oldMain));
      // 1) 读盘失败
      {
        const readError = new Error("读取磁盘失败");
        const ports = makePorts({ board: { read: vi.fn(async (_p: string) => { throw readError; }) } });
        const result = await renameBoardAtPath(makeStore(), ports, vi.fn(async (_key: string) => {}), vi.fn((_key: string, _change: BoardChange): EditResult | null => null), vi.fn((_from: string, _to: string) => {}), () => false, new Set<string>(), path, "新标题");
        expect(result).toBe("重命名失败：读取磁盘失败");
        expect(ports.board.renameText).not.toHaveBeenCalled();
      }
      // 2) 写入失败：原文件与备份保持原样，目标未产生
      {
        const fake = createFakePort({
          userRoot: ROOT,
          boards: [{ path, main: oldMain, bak: oldBak, version: oldVer }],
          renameFailures: new Map([[path, "failed"]]),
        });
        const result = await renameBoardAtPath(makeStore(), fake, vi.fn(async (_key: string) => {}), vi.fn((_key: string, _change: BoardChange): EditResult | null => null), vi.fn((_from: string, _to: string) => {}), () => false, new Set<string>(), path, "新标题");
        expect(result).toBe("重命名失败：写入失败");
        expect((await fake.board.read(path)).main).toBe(oldMain);
        expect((await fake.board.read(path)).bak).toBe(oldBak);
        expect((await fake.board.read(boardPath("新标题"))).main).toBeNull();
      }
      // 3) 读盘后并发更新：版本冲突，保留并发写入的新内容与原路径
      {
        const fake = createFakePort({
          userRoot: ROOT,
          boards: [{ path, main: oldMain, bak: oldBak, version: oldVer }],
        });
        const concurrentMain = serializeBoard({ ...oldBoard, title: "别处已改" });
        const origListNames = fake.board.listNames;
        fake.board.listNames = async (dir) => {
          await fake.board.write(path, concurrentMain, { version: oldVer });
          return origListNames(dir);
        };
        const result = await renameBoardAtPath(makeStore(), fake, vi.fn(async (_key: string) => {}), vi.fn((_key: string, _change: BoardChange): EditResult | null => null), vi.fn((_from: string, _to: string) => {}), () => false, new Set<string>(), path, "新标题");
        expect(result).toBe("重命名失败：画板已在别处修改");
        expect((await fake.board.read(path)).main).toBe(concurrentMain);
        expect((await fake.board.read(boardPath("新标题"))).main).toBeNull();
      }
      // 4) 读盘后并发删除：报 missing，既不写回旧路径也不重建新路径
      {
        const fake = createFakePort({
          userRoot: ROOT,
          boards: [{ path, main: oldMain, bak: oldBak, version: oldVer }],
        });
        const origListNames = fake.board.listNames;
        fake.board.listNames = async (dir) => {
          await fake.board.remove(path, oldVer);
          return origListNames(dir);
        };
        const result = await renameBoardAtPath(makeStore(), fake, vi.fn(async (_key: string) => {}), vi.fn((_key: string, _change: BoardChange): EditResult | null => null), vi.fn((_from: string, _to: string) => {}), () => false, new Set<string>(), path, "新标题");
        expect(result).toBe("重命名失败：画板不存在");
        expect((await fake.board.read(path)).main).toBeNull();
        expect((await fake.board.read(boardPath("新标题"))).main).toBeNull();
      }
    });
  });

  describe("reloadBoardSession", () => {
    it("非 ok 会话或不存在会话直接返回且不读盘", async () => {
      const sessions: Session[] = [newerSession("k1", boardPath("新版本")), corruptSession("k1", boardPath("损坏"))];
      for (const session of sessions) {
        const store = makeStore([session]);
        const ports = makePorts();
        await reloadBoardSession(store, ports, ROOT, new Set<string>(), "k1");
        expect(ports.board.read).not.toHaveBeenCalled();
        expect(store.sessionOf("k1")).toBe(session);
      }
      const emptyStore = makeStore();
      const ports = makePorts();
      await reloadBoardSession(emptyStore, ports, ROOT, new Set<string>(), "missing");
      expect(ports.board.read).not.toHaveBeenCalled();
    });

    it("读盘为更新版本或损坏时保留原画板并写入失败提示", async () => {
      const path = boardPath("重新载入失败");
      const cases = [
        { main: JSON.stringify({ format_version: 6 }), expected: "重新载入失败：画板格式版本 6 高于本应用" },
        { main: "not json", expected: "重新载入失败：不是有效的 JSON" },
      ];
      for (const c of cases) {
        const oldBoard = newBoard("旧画板");
        const session = okSession("k1", path, oldBoard, { notice: "旧提示", saveError: "旧保存错误", conflicted: true, version: "v-old" });
        const store = makeStore([session]);
        const ports = makePorts({ board: { read: vi.fn(async (_p: string) => ({ main: c.main, bak: null, version: "v-x" })) } });
        await reloadBoardSession(store, ports, ROOT, new Set<string>(), "k1");
        const latest = mustOk(store.sessionOf("k1"));
        expect(latest.notice).toBe(c.expected);
        expect(latest.board).toBe(oldBoard);
        expect(latest.saveError).toBe("旧保存错误");
        expect(latest.conflicted).toBe(true);
        expect(latest.version).toBe("v-old");
        expect(ports.files.readFile).not.toHaveBeenCalled();
      }
    });

    it("成功重载无数据根时重置会话状态并保留磁盘内容", async () => {
      const from = boardPath("旧画板");
      const oldBoard = newBoard("旧画板");
      const diskBoard = newBoard("磁盘画板");
      const store = makeStore([dirtySession("k1", from, oldBoard)]);
      const ports = makePorts({ board: { read: vi.fn(async (_p: string) => ({ main: serializeBoard(diskBoard), bak: null, version: "v-new" })) } });
      await reloadBoardSession(store, ports, null, new Set<string>(), "k1");
      const latest = mustOk(store.sessionOf("k1"));
      expect(latest.key).toBe("k1");
      expect(latest.path).toBe(from);
      expect(latest.board).toEqual(diskBoard);
      expect(latest.history.undo).toHaveLength(0);
      expect(latest.history.redo).toHaveLength(0);
      expect(latest.history.mergeable).toBeNull();
      expect(latest.version).toBe("v-new");
      expect(latest.saveError).toBeNull();
      expect(latest.conflicted).toBe(false);
      expect(latest.missing).toBe(false);
      expect(latest.notice).toBeNull();
      expect(ports.files.readFile).not.toHaveBeenCalled();
    });

    it("成功重载有数据根时按任务目录还原图层并重置状态", async () => {
      const from = boardPath("旧画板");
      const oldBoard = newBoard("旧画板");
      const layered = layeredBoard("磁盘分层");
      const store = makeStore([dirtySession("k1", from, oldBoard)]);
      const ports = makePorts({
        board: { read: vi.fn(async (_p: string) => ({ main: serializeBoard(layered), bak: null, version: "v-layered" })) },
        files: {
          readFile: vi.fn(async (filePath: string) => {
            if (filePath === LAYER_PATH) return encode(LAYERS_JSON);
            throw new Error(`unexpected read: ${filePath}`);
          }),
        },
      });
      await reloadBoardSession(store, ports, ROOT, new Set<string>(), "k1");
      expect(ports.files.readFile).toHaveBeenCalledWith(LAYER_PATH);
      const latest = mustOk(store.sessionOf("k1"));
      expect(latest.board.title).toBe("磁盘分层");
      const node = latest.board.nodes[0];
      expect(node?.type).toBe("result");
      if (node?.type !== "result") throw new Error("expected result node");
      expect(node.layer_count).toBe(2);
      expect(node.record.layers).toHaveLength(2);
      expect(latest.history.undo).toHaveLength(0);
      expect(latest.version).toBe("v-layered");
      expect(latest.saveError).toBeNull();
      expect(latest.conflicted).toBe(false);
      expect(latest.missing).toBe(false);
      expect(latest.notice).toBeNull();
    });

    it("moving 中不 patch 会话", async () => {
      const from = boardPath("旧画板");
      const oldBoard = newBoard("旧画板");
      const session = okSession("k1", from, oldBoard, { notice: "旧提示", saveError: "旧保存错误", version: "v-old" });
      const store = makeStore([session]);
      const ports = makePorts({ board: { read: vi.fn(async (_p: string) => ({ main: serializeBoard(newBoard("新画板")), bak: null, version: "v-new" })) } });
      await reloadBoardSession(store, ports, null, new Set<string>(["k1"]), "k1");
      expect(ports.board.read).toHaveBeenCalledWith(from);
      expect(store.sessionOf("k1")).toBe(session);
      expect(mustOk(store.sessionOf("k1")).notice).toBe("旧提示");
      expect(mustOk(store.sessionOf("k1")).saveError).toBe("旧保存错误");
      expect(mustOk(store.sessionOf("k1")).version).toBe("v-old");
    });

    it("读盘抛错时只写入提示", async () => {
      const from = boardPath("旧画板");
      const oldBoard = newBoard("旧画板");
      const session = okSession("k1", from, oldBoard, { notice: "旧提示", saveError: "旧保存错误", version: "v-old" });
      const store = makeStore([session]);
      const read = vi.fn(async (_p: string) => {
        throw new Error("读盘失败");
      });
      const ports = makePorts({ board: { read } });
      await reloadBoardSession(store, ports, ROOT, new Set<string>(), "k1");
      expect(read).toHaveBeenCalledWith(from);
      const latest = mustOk(store.sessionOf("k1"));
      expect(latest.notice).toBe("重新载入失败：读盘失败");
      expect(latest.board).toBe(oldBoard);
      expect(latest.saveError).toBe("旧保存错误");
      expect(latest.version).toBe("v-old");
      expect(store.sessionOf("k1")).not.toBe(session);
    });
  });
});
