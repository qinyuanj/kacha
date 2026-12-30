import { describe, expect, it } from "vitest";
import { DEFAULT_UI_STATE, parseUiState } from "../core/uiState";
import { createUiStateCoordinator } from "./uiStateCoordinator";

const GPT = "openai/gpt-image-2.6-sunburst";
const QWEN = "lzxsvn/qwen-image-3.0-pro";
const FLASH = "lzxsvn/doubao-seedream-5-0-flash-260915";

function memoryIo(initial: string | null) {
  let disk = initial;
  let readError: unknown = null;
  let writeError: unknown = null;
  const writes: string[] = [];
  let reads = 0;
  let activeWrites = 0;
  let maxConcurrentWrites = 0;
  return {
    io: {
      readUiState: async () => {
        reads += 1;
        if (readError) throw readError;
        return disk;
      },
      writeUiState: async (text: string) => {
        activeWrites += 1;
        maxConcurrentWrites = Math.max(maxConcurrentWrites, activeWrites);
        try {
          await new Promise((resolve) => setTimeout(resolve, 1));
          if (writeError) throw writeError;
          disk = text;
          writes.push(text);
        } finally {
          activeWrites -= 1;
        }
      },
    },
    failRead(error: unknown) { readError = error; },
    recoverRead() { readError = null; },
    failWrite(error: unknown) { writeError = error; },
    recoverWrite() { writeError = null; },
    disk: () => disk,
    writes,
    reads: () => reads,
    maxConcurrentWrites: () => maxConcurrentWrites,
  };
}

describe("界面状态单文件协调器", () => {
  it("工作台写入、收藏变更与数据根重映射串行落盘，互不覆盖并保留未知字段", async () => {
    const mem = memoryIo(JSON.stringify({
      open_boards: ["C:/old/boards/a.json"],
      active_board: "C:/old/boards/a.json",
      last_seen_version: "1.0.0",
      favorite_models: [QWEN],
      future_toggle: true,
      nested_pref: { columns: [1, 2], density: "compact" },
    }));
    const coordinator = createUiStateCoordinator(mem.io);
    const startup = await coordinator.workbench.read();
    expect(startup.readFailed).toBe(false);
    expect(startup.state.extra).toEqual({ future_toggle: true, nested_pref: { columns: [1, 2], density: "compact" } });

    await Promise.all([
      coordinator.workbench.write({ openBoards: ["C:/old/boards/a.json", "C:/old/boards/b.json"], activeBoard: "C:/old/boards/b.json", lastSeenVersion: "1.0.1" }),
      coordinator.favorites.toggle(GPT),
      coordinator.workbench.remapDataRoot("C:/old", "D:/new"),
      coordinator.favorites.toggle(QWEN),
    ]);

    expect(mem.maxConcurrentWrites()).toBe(1);
    expect(mem.writes).toHaveLength(4);
    const snapshots = mem.writes.map((text) => JSON.parse(text));
    expect(snapshots[0]).toMatchObject({ open_boards: ["C:/old/boards/a.json", "C:/old/boards/b.json"], active_board: "C:/old/boards/b.json", last_seen_version: "1.0.1", favorite_models: [QWEN], future_toggle: true });
    expect(snapshots[1]).toMatchObject({ open_boards: ["C:/old/boards/a.json", "C:/old/boards/b.json"], favorite_models: [QWEN, GPT] });
    expect(snapshots[2]).toMatchObject({ open_boards: ["D:/new\\boards\\a.json", "D:/new\\boards\\b.json"], active_board: "D:/new\\boards\\b.json", favorite_models: [QWEN, GPT], future_toggle: true });
    expect(JSON.parse(mem.disk()!)).toEqual({
      open_boards: ["D:/new\\boards\\a.json", "D:/new\\boards\\b.json"],
      active_board: "D:/new\\boards\\b.json",
      last_seen_version: "1.0.1",
      favorite_models: [GPT],
      future_toggle: true,
      nested_pref: { columns: [1, 2], density: "compact" },
    });
    expect(mem.reads()).toBe(1);
  });

  it("初读失败时不覆盖磁盘，恢复收藏变更时先重读磁盘再合并", async () => {
    const original = JSON.stringify({
      open_boards: ["/old/a.ugcboard.json", "/old/b.ugcboard.json"],
      active_board: "/old/b.ugcboard.json",
      last_seen_version: "1.9.13",
      favorite_models: [QWEN],
      future_toggle: true,
      nested_pref: { density: "compact" },
    });
    const mem = memoryIo(original);
    const coordinator = createUiStateCoordinator(mem.io);
    mem.failRead(new Error("拒绝访问"));

    const startup = await coordinator.workbench.read();
    expect(startup).toEqual({ state: DEFAULT_UI_STATE, readFailed: true });
    await expect(coordinator.workbench.write({ openBoards: ["/new/blank.ugcboard.json"], activeBoard: "/new/blank.ugcboard.json", lastSeenVersion: "2.0.0" })).resolves.toBe("read_failed");
    const failed = await coordinator.favorites.toggle(GPT);
    expect(failed).toMatchObject({ ok: false, reason: "read" });
    expect(mem.writes).toEqual([]);
    expect(mem.disk()).toBe(original);

    mem.recoverRead();
    const merged = await coordinator.favorites.toggleMany([GPT]);
    expect(merged).toEqual({ ok: true, favorites: [QWEN, GPT] });
    expect(JSON.parse(mem.disk()!)).toMatchObject({
      open_boards: ["/old/a.ugcboard.json", "/old/b.ugcboard.json"],
      active_board: "/old/b.ugcboard.json",
      last_seen_version: "1.9.13",
      favorite_models: [QWEN, GPT],
      future_toggle: true,
      nested_pref: { density: "compact" },
    });
  });

  it("初读失败后工作台写入恢复时先重读磁盘，保留磁盘收藏与未知字段", async () => {
    const mem = memoryIo(JSON.stringify({
      open_boards: ["/old/a.ugcboard.json"],
      active_board: "/old/a.ugcboard.json",
      last_seen_version: "1.9.13",
      favorite_models: [QWEN],
      future_toggle: true,
    }));
    const coordinator = createUiStateCoordinator(mem.io);
    mem.failRead(new Error("暂时不可读"));
    await coordinator.workbench.read();
    await expect(coordinator.workbench.write({ openBoards: ["/new/a.ugcboard.json"], activeBoard: "/new/a.ugcboard.json" })).resolves.toBe("read_failed");
    expect(mem.writes).toEqual([]);

    mem.recoverRead();
    await expect(coordinator.workbench.write({ openBoards: ["/new/a.ugcboard.json"], activeBoard: "/new/a.ugcboard.json" })).resolves.toBe("written");
    expect(JSON.parse(mem.disk()!)).toMatchObject({
      open_boards: ["/new/a.ugcboard.json"],
      active_board: "/new/a.ugcboard.json",
      last_seen_version: "1.9.13",
      favorite_models: [QWEN],
      future_toggle: true,
    });
  });

  it("重映射先入队后，再提交旧根工作台快照仍沿用新根", async () => {
    const mem = memoryIo(JSON.stringify({
      open_boards: ["C:/old/boards/a.json"],
      active_board: "C:/old/boards/a.json",
      favorite_models: [QWEN],
    }));
    const coordinator = createUiStateCoordinator(mem.io);
    await coordinator.workbench.read();

    await Promise.all([
      coordinator.workbench.remapDataRoot("C:/old", "D:/new"),
      coordinator.workbench.write({
        openBoards: ["C:/old/boards/a.json", "C:/old/boards/b.json"],
        activeBoard: "C:/old/boards/b.json",
        lastSeenVersion: "1.0.1",
      }),
    ]);

    expect(JSON.parse(mem.disk()!)).toMatchObject({
      open_boards: ["D:/new\\boards\\a.json", "D:/new\\boards\\b.json"],
      active_board: "D:/new\\boards\\b.json",
      last_seen_version: "1.0.1",
      favorite_models: [QWEN],
    });
  });

  it("文件缺失时按既有默认初始化，并可通过收藏面持久化", async () => {
    const mem = memoryIo(null);
    const coordinator = createUiStateCoordinator(mem.io);
    const startup = await coordinator.workbench.read();
    expect(startup).toEqual({ state: DEFAULT_UI_STATE, readFailed: false });

    await expect(coordinator.favorites.toggle(GPT)).resolves.toEqual({ ok: true, favorites: [GPT] });
    expect(JSON.parse(mem.disk()!)).toEqual({
      open_boards: [],
      active_board: null,
      favorite_models: [GPT],
    });
    await expect(coordinator.workbench.write({ openBoards: ["/a.ugcboard.json"], activeBoard: "/a.ugcboard.json", lastSeenVersion: "2.0.0" })).resolves.toBe("written");
    expect(JSON.parse(mem.disk()!)).toEqual({
      open_boards: ["/a.ugcboard.json"],
      active_board: "/a.ugcboard.json",
      last_seen_version: "2.0.0",
      favorite_models: [GPT],
    });
  });

  it("窄收藏面只规范化并替换收藏，不触碰工作台字段；写失败保留镜像且下次不重复翻转", async () => {
    const mem = memoryIo(JSON.stringify({
      open_boards: ["/work/a.ugcboard.json"],
      active_board: "/work/a.ugcboard.json",
      last_seen_version: "1.9.13",
      favorite_models: [QWEN],
      future_toggle: true,
    }));
    const coordinator = createUiStateCoordinator(mem.io);
    await coordinator.workbench.read();

    await expect(coordinator.favorites.write([GPT, GPT, "qwen-image-3.0-pro", "bad prefix/x"])).resolves.toEqual({ ok: true, favorites: [GPT, QWEN] });
    expect(JSON.parse(mem.disk()!)).toMatchObject({
      open_boards: ["/work/a.ugcboard.json"],
      active_board: "/work/a.ugcboard.json",
      last_seen_version: "1.9.13",
      favorite_models: [GPT, QWEN],
      future_toggle: true,
    });

    mem.failWrite(new Error("磁盘已满"));
    const failed = await coordinator.favorites.toggle(GPT);
    expect(failed).toMatchObject({ ok: false, reason: "write", favorites: [QWEN] });
    mem.recoverWrite();
    await expect(coordinator.favorites.toggle(FLASH)).resolves.toEqual({ ok: true, favorites: [QWEN, FLASH] });
    expect(JSON.parse(mem.disk()!)).toMatchObject({
      open_boards: ["/work/a.ugcboard.json"],
      active_board: "/work/a.ugcboard.json",
      last_seen_version: "1.9.13",
      favorite_models: [QWEN, FLASH],
      future_toggle: true,
    });
    await expect(coordinator.favorites.read()).resolves.toEqual({ favorites: [QWEN, FLASH], readFailed: false });
    expect(parseUiState(mem.disk()!).favorite_models).toEqual([QWEN, FLASH]);
  });
});
