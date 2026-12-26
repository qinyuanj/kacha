import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newBoard, type Board, type ResultNode, type TaskNode } from "./board";
import { type CapabilityTable } from "./capabilities";
import { editBoard, type BoardChange } from "./edit";
import type { FetchResponse } from "./gateway";
import { parseRemoteTask, readRemoteTask, remoteSourcePrefix, writeRemoteTask } from "./remoteTask";
import { prepareJob, writeJob, type DownloadToFileRequest, type RunDeps } from "./run";
import { createRunner, type RunTarget } from "./runner";
import { tableDigest, taskFilePath } from "./taskDir";
import { tableWithTestVideoModels, TEST_VIDEO_MODEL_ID, TEST_VIDEO_REQUEST_SHAPE } from "./testing/videoCapabilities";
import { registerTestVideoProtocol, TEST_VIDEO_CREATE_PATH } from "./testing/videoProtocol";
import { VIDEO_RESULT_FILE, type VideoPollPolicy } from "./videoRun";

const ROOT = "/data";
const OPENAI_MODEL = `openai/${TEST_VIDEO_MODEL_ID}`;
const TEAM_MODEL = `lzxsvn/${TEST_VIDEO_MODEL_ID}`;
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
const MP4 = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);
const POLICY: Partial<VideoPollPolicy> = { initialIntervalMs: 1000, maxIntervalMs: 2000, transientBackoffMs: [1000], maxWaitMs: 60000 };

let unregister: (() => void) | null = null;
beforeEach(() => { unregister = registerTestVideoProtocol(); });
afterEach(() => { unregister?.(); unregister = null; });

function jsonRes(body: unknown, status = 200): FetchResponse {
  const text = JSON.stringify(body);
  return { status, headers: { get: () => null }, text: async () => text, arrayBuffer: async () => new TextEncoder().encode(text).buffer };
}

function makeClock() {
  let nowMs = Date.parse("2026-12-26T08:00:00Z");
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void }>();
  const schedule: RunDeps["schedule"] = (ms, fn) => {
    const id = nextId++;
    timers.set(id, { at: nowMs + ms, fn });
    return () => { timers.delete(id); };
  };
  const flush = async (rounds = 8) => { for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0)); };
  const advance = async () => {
    await flush();
    let earliest: [number, { at: number; fn: () => void }] | null = null;
    for (const entry of timers) if (!earliest || entry[1].at < earliest[1].at) earliest = entry;
    if (!earliest) return false;
    timers.delete(earliest[0]);
    nowMs = Math.max(nowMs, earliest[1].at);
    earliest[1].fn();
    await flush();
    return true;
  };
  const drain = async (max = 40) => { for (let i = 0; i < max; i++) if (!(await advance())) return; };
  return { now: () => new Date(nowMs), schedule, flush, drain };
}

function makeFs() {
  const files = new Map<string, Uint8Array>();
  const fs = {
    files,
    readFile: async (p: string) => {
      const b = files.get(p);
      if (!b) throw Object.assign(new Error(`missing ${p}`), { kind: "missing", code: "missing", status: 0 });
      return b;
    },
    writeNewFile: async (p: string, b: Uint8Array) => {
      if (files.has(p)) throw Object.assign(new Error(`exists ${p}`), { kind: "alreadyExists", code: "alreadyExists", status: 409 });
      files.set(p, b);
    },
    isFile: async (p: string) => files.has(p),
  };
  return fs;
}

function makeBoard(table: CapabilityTable, model: string) {
  let seq = 0;
  let board: Board = newBoard("视频来源");
  const apply = (change: BoardChange) => {
    const r = editBoard(board, change, { table, discovery: { source: "live", ids: table.models.map((m) => m.model_id), fetchedAt: "x" }, newId: () => `n${++seq}`, locked: new Set(), imageSize: () => undefined });
    if (r.hint) throw new Error(r.hint);
    board = r.board;
  };
  apply({ kind: "newPrompt", at: [0, 0] });
  apply({ kind: "editPrompt", promptId: board.nodes[0].id, text: "一只猫在月亮上跳舞" });
  apply({ kind: "newTask", at: [300, 0], promptId: board.nodes[0].id });
  const taskId = board.nodes.find((n) => n.type === "task")!.id;
  apply({ kind: "setModel", taskId, model });
  return {
    taskId,
    board: () => board,
    apply,
    task: () => board.nodes.find((n): n is TaskNode => n.type === "task" && n.id === taskId)!,
    results: () => board.nodes.filter((n): n is ResultNode => n.type === "result"),
  };
}

function target(table: CapabilityTable, overrides: Partial<RunTarget> = {}): RunTarget {
  return {
    boardKey: "b1", boardFile: "video.ugcboard.json", table, userRoot: ROOT,
    baseUrl: "https://legacy.invalid", apiKey: "legacy-secret",
    sources: [
      { prefix: "lzxsvn", base_url: "https://team.example/v1", protocol: "openai-compatible" },
      { prefix: "openai", base_url: "https://video.example/v1", protocol: "openai-compatible" },
    ],
    sourceKeys: { lzxsvn: true, openai: true },
    ...overrides,
  };
}

describe("多来源异步视频来源固化与续查", () => {
  it("remote.json 的 source_prefix/base_url 经 write/parse/read 无损 roundtrip；旧记录缺省归 lzxsvn，坏字段拒绝", async () => {
    const fs = makeFs();
    const taskId = "20261226T080000Z-12345678";
    const record = { remote_task_id: "r-roundtrip", submitted_at: "2026-12-26T08:00:00.000Z", request_shape: TEST_VIDEO_REQUEST_SHAPE, model: TEST_VIDEO_MODEL_ID, source_prefix: "openai", base_url: "https://video.example/v1" };
    await writeRemoteTask(fs, ROOT, `2026-12-26/${taskId}`, record);
    const raw = JSON.parse(new TextDecoder().decode(fs.files.get(taskFilePath(ROOT, taskId, "remote.json")!)!));
    expect(raw).toEqual(record);
    expect(parseRemoteTask(new TextEncoder().encode(JSON.stringify(raw)))).toEqual(record);
    expect(await readRemoteTask(fs, ROOT, taskId)).toEqual(record);
    const old = { remote_task_id: "r-old", submitted_at: "2026-12-26T08:00:00.000Z", request_shape: TEST_VIDEO_REQUEST_SHAPE, model: TEST_VIDEO_MODEL_ID };
    expect(remoteSourcePrefix(old)).toBe("lzxsvn");
    expect(parseRemoteTask(new TextEncoder().encode(JSON.stringify(old)))).toEqual(old);
    expect(parseRemoteTask(new TextEncoder().encode(JSON.stringify({ ...old, source_prefix: 7 })))).toBeNull();
    expect(parseRemoteTask(new TextEncoder().encode(JSON.stringify({ ...old, base_url: "" })))).toBeNull();
  });

  it.each([
    ["同源成片", "https://video.example/v1/files/result.mp4", "openai"],
    ["相对地址成片", "/v1/test-video/files/result.mp4", "openai"],
    ["无法解析的远程地址", "http://[invalid", undefined],
    ["CDN 成片", "https://cdn.example.invalid/result.mp4", undefined],
  ] as const)("BYOK 新任务：创建/轮询/下载只走 byok 并固化 remote.json，body 仍裸模型，%s", async (_name, videoUrl, expectedDownloadSource) => {
    const table = tableWithTestVideoModels();
    const harness = makeBoard(table, OPENAI_MODEL);
    const fs = makeFs();
    const clock = makeClock();
    const calls: { url: string; init: Parameters<RunDeps["fetch"]>[1] }[] = [];
    const downloads: DownloadToFileRequest[] = [];
    const runner = createRunner({
      deps: {
        readFile: fs.readFile, writeNewFile: fs.writeNewFile, isFile: fs.isFile,
        fetch: async (url, init) => {
          calls.push({ url, init });
          if (init.method === "POST") return jsonRes({ output: { task_id: "remote-byok-1", task_status: "PENDING" } });
          return jsonRes({ output: { task_status: "SUCCEEDED", video_url: videoUrl, duration_sec: 5 } });
        },
        downloadToFile: async (req) => { downloads.push(req); await fs.writeNewFile(req.targetPath, MP4); return { bytes: MP4.length, format: "mp4", status: 200 }; },
        extractVideoPoster: async () => ({ posterBytes: JPG, durationSec: 5, resolution: "1280x720" }),
        videoPollPolicy: POLICY, now: clock.now, schedule: clock.schedule,
      },
      apply: (_key, change) => harness.apply(change),
      log: () => undefined, concurrency: 1,
    });
    expect(await runner.submit(target(table), harness.board(), [harness.taskId], { [harness.taskId]: 1 })).toEqual([]);
    await clock.drain();
    expect(calls.length).toBeGreaterThanOrEqual(2);
    for (const call of calls) {
      expect(call.init.source?.prefix).toBe("openai");
      expect(call.init.headers.Authorization).toBeUndefined();
      expect(call.url).toMatch(/^https:\/\/video\.example\/v1\/(test-video\/tasks|files)/);
      expect(call.url).not.toContain("/v1/v1");
    }
    expect(calls[0].url).toBe(`https://video.example/v1${TEST_VIDEO_CREATE_PATH.slice(3)}`);
    expect(JSON.parse(calls[0].init.body!).model).toBe(TEST_VIDEO_MODEL_ID);
    expect(downloads).toHaveLength(1);
    expect(downloads[0].sourcePrefix).toBe(expectedDownloadSource);
    expect(harness.results()).toHaveLength(1);
    const result = harness.results()[0];
    expect(result.record.model).toBe(OPENAI_MODEL);
    const taskRaw = JSON.parse(new TextDecoder().decode(fs.files.get(taskFilePath(ROOT, result.task_id, "task.json")!)!));
    expect(taskRaw.model).toBe(OPENAI_MODEL);
    const remote = await readRemoteTask(fs, ROOT, result.task_id);
    expect(remote).toMatchObject({ remote_task_id: "remote-byok-1", source_prefix: "openai", base_url: "https://video.example/v1", model: TEST_VIDEO_MODEL_ID });
    expect(remote).not.toHaveProperty("video_url");
  });

  it("旧 remote.json 缺来源字段按 lzxsvn 兼容续查，不重新 POST", async () => {
    const table = tableWithTestVideoModels();
    const harness = makeBoard(table, TEAM_MODEL);
    const fs = makeFs();
    const clock = makeClock();
    const baseDeps: RunDeps = { readFile: fs.readFile, writeNewFile: fs.writeNewFile, isFile: fs.isFile, fetch: async () => jsonRes({}), now: clock.now, schedule: clock.schedule };
    const prepared = await prepareJob(baseDeps, { board: harness.board(), table, tableSha256: await tableDigest(table), userRoot: ROOT, taskNodeId: harness.taskId });
    const written = await writeJob(baseDeps, ROOT, prepared.job);
    await writeRemoteTask(fs, ROOT, written.relDir, { remote_task_id: "remote-old", submitted_at: "2026-12-26T08:00:00.000Z", request_shape: TEST_VIDEO_REQUEST_SHAPE, model: TEST_VIDEO_MODEL_ID });
    const oldRaw = JSON.parse(new TextDecoder().decode(fs.files.get(taskFilePath(ROOT, written.taskId, "remote.json")!)!));
    expect(oldRaw).not.toHaveProperty("source_prefix");
    const calls: { url: string; init: Parameters<RunDeps["fetch"]>[1] }[] = [];
    const runner = createRunner({
      deps: {
        ...baseDeps,
        fetch: async (url, init) => {
          calls.push({ url, init });
          if (init.method === "POST") throw new Error("旧任务续查不得重新创建");
          return jsonRes({ output: { task_status: "SUCCEEDED", video_url: "https://cdn.example.invalid/old.mp4", duration_sec: 5 } });
        },
        downloadToFile: async (req) => { await fs.writeNewFile(req.targetPath, MP4); return { bytes: MP4.length, format: "mp4", status: 200 }; },
        extractVideoPoster: async () => ({ posterBytes: JPG, durationSec: 5, resolution: "1280x720" }),
        videoPollPolicy: POLICY,
      },
      apply: (_k, change) => harness.apply(change), log: () => undefined, concurrency: 1,
    });
    expect(await runner.resume(target(table), harness.board(), [{ taskNodeId: harness.taskId, taskId: written.taskId, remote: oldRaw }])).toEqual([]);
    await clock.drain();
    expect(calls).toHaveLength(1);
    expect(calls[0].init.source?.prefix).toBe("lzxsvn");
    expect(calls[0].url).toBe("https://team.example/v1/test-video/tasks/remote-old");
    expect(harness.results()).toHaveLength(1);
  });

  it.each([
    ["来源已删除", undefined, "已不存在"],
    ["来源地址已变更", "https://changed.example/v1", "地址"],
    ["来源缺密钥", "https://video.example/v1", "API 密钥"],
  ] as const)("续查时%s：明确失败，不轮询也不重新 POST", async (_name, changedUrl, message) => {
    const table = tableWithTestVideoModels();
    const harness = makeBoard(table, OPENAI_MODEL);
    const fs = makeFs();
    const clock = makeClock();
    const baseDeps: RunDeps = { readFile: fs.readFile, writeNewFile: fs.writeNewFile, isFile: fs.isFile, fetch: async () => jsonRes({}), now: clock.now, schedule: clock.schedule };
    const prepared = await prepareJob(baseDeps, { board: harness.board(), table, tableSha256: await tableDigest(table), userRoot: ROOT, taskNodeId: harness.taskId });
    const written = await writeJob(baseDeps, ROOT, prepared.job);
    await writeRemoteTask(fs, ROOT, written.relDir, { remote_task_id: "remote-byok-2", submitted_at: "2026-12-26T08:00:00.000Z", request_shape: TEST_VIDEO_REQUEST_SHAPE, model: TEST_VIDEO_MODEL_ID, source_prefix: "openai", base_url: "https://video.example/v1" });
    const remote = (await readRemoteTask(fs, ROOT, written.taskId))!;
    const fetchCalls: string[] = [];
    const sources = changedUrl === undefined
      ? [{ prefix: "lzxsvn", base_url: "https://team.example/v1", protocol: "openai-compatible" as const }]
      : [{ prefix: "lzxsvn", base_url: "https://team.example/v1", protocol: "openai-compatible" as const }, { prefix: "openai", base_url: changedUrl, protocol: "openai-compatible" as const }];
    const runner = createRunner({
      deps: { ...baseDeps, fetch: async (url) => { fetchCalls.push(url); return jsonRes({}); }, downloadToFile: async () => { throw new Error("no download"); }, extractVideoPoster: async () => ({ posterBytes: JPG, durationSec: 5, resolution: "1280x720" }) },
      apply: (_k, change) => harness.apply(change), log: () => undefined, concurrency: 1,
    });
    const t = target(table, { sources: [...sources], sourceKeys: { lzxsvn: true, openai: message !== "API 密钥" } });
    await runner.resume(t, harness.board(), [{ taskNodeId: harness.taskId, taskId: written.taskId, remote }]);
    await clock.flush();
    expect(fetchCalls).toEqual([]);
    const status = runner.getSnapshot().board("b1").nodes.get(harness.taskId)?.copies[0].status;
    expect(status).toMatchObject({ kind: "failed", label: "未配置网关" });
    expect(status && "detail" in status ? status.detail : "").toContain(message);
    expect(harness.results()).toHaveLength(0);
  });

  it("已有本地 result.mp4 的恢复即使来源缺密钥/已删除也直接补截封面，不联网", async () => {
    const table = tableWithTestVideoModels();
    const harness = makeBoard(table, OPENAI_MODEL);
    const fs = makeFs();
    const clock = makeClock();
    const baseDeps: RunDeps = { readFile: fs.readFile, writeNewFile: fs.writeNewFile, isFile: fs.isFile, fetch: async () => jsonRes({}), now: clock.now, schedule: clock.schedule };
    const prepared = await prepareJob(baseDeps, { board: harness.board(), table, tableSha256: await tableDigest(table), userRoot: ROOT, taskNodeId: harness.taskId });
    const written = await writeJob(baseDeps, ROOT, prepared.job);
    await writeRemoteTask(fs, ROOT, written.relDir, { remote_task_id: "remote-local", submitted_at: "2026-12-26T08:00:00.000Z", request_shape: TEST_VIDEO_REQUEST_SHAPE, model: TEST_VIDEO_MODEL_ID, source_prefix: "openai", base_url: "https://video.example/v1" });
    await fs.writeNewFile(taskFilePath(ROOT, written.taskId, VIDEO_RESULT_FILE)!, MP4);
    const remote = (await readRemoteTask(fs, ROOT, written.taskId))!;
    const runner = createRunner({
      deps: { ...baseDeps, fetch: async () => { throw new Error("local recovery must not use network"); }, downloadToFile: async () => { throw new Error("no download"); }, extractVideoPoster: async () => ({ posterBytes: JPG, durationSec: 5, resolution: "1280x720" }) },
      apply: (_k, change) => harness.apply(change), log: () => undefined, concurrency: 1,
    });
    const t = target(table, { sources: [{ prefix: "lzxsvn", base_url: "https://team.example/v1", protocol: "openai-compatible" }], sourceKeys: { lzxsvn: true } });
    expect(await runner.resume(t, harness.board(), [{ taskNodeId: harness.taskId, taskId: written.taskId, remote, hasLocalVideo: true }])).toEqual([]);
    await clock.flush();
    expect(harness.results()).toHaveLength(1);
    expect(harness.results()[0].record.model).toBe(OPENAI_MODEL);
  });

  it("用户取消已创建的远端任务时只向原来源发取消请求，不落到团队或旧凭据", async () => {
    const table = tableWithTestVideoModels();
    const harness = makeBoard(table, OPENAI_MODEL);
    const fs = makeFs();
    const clock = makeClock();
    const calls: { url: string; init: Parameters<RunDeps["fetch"]>[1] }[] = [];
    const runner = createRunner({
      deps: {
        readFile: fs.readFile, writeNewFile: fs.writeNewFile, isFile: fs.isFile,
        fetch: async (url, init) => {
          calls.push({ url, init });
          if (init.method === "POST" && url.endsWith("/cancel")) return jsonRes({ ok: true });
          if (init.method === "POST") return jsonRes({ output: { task_id: "remote-cancel-byok", task_status: "PENDING" } });
          return jsonRes({ output: { task_status: "RUNNING" } });
        },
        downloadToFile: async () => { throw new Error("no download"); },
        extractVideoPoster: async () => ({ posterBytes: JPG, durationSec: 5, resolution: "1280x720" }),
        videoPollPolicy: POLICY, now: clock.now, schedule: clock.schedule,
      },
      apply: (_k, change) => harness.apply(change), log: () => undefined, concurrency: 1,
    });
    await runner.submit(target(table), harness.board(), [harness.taskId], { [harness.taskId]: 1 });
    await clock.flush();
    expect(calls[0].init.method).toBe("POST");
    expect(calls[0].url).not.toContain("/cancel");
    const taskId = harness.task().last_submitted!.task_id as string;
    runner.cancel({ kind: "copy", taskId });
    await clock.flush();
    const cancel = calls.find((c) => c.url.endsWith("/cancel"));
    expect(cancel).toBeDefined();
    expect(cancel!.url).toBe("https://video.example/v1/test-video/tasks/remote-cancel-byok/cancel");
    expect(cancel!.init.source?.prefix).toBe("openai");
    expect(cancel!.init.headers.Authorization).toBeUndefined();
    expect(calls.every((c) => !c.url.includes("team.example") && !c.url.includes("legacy.invalid"))).toBe(true);
  });
});
