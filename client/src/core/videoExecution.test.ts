// 异步视频执行链路端到端测试（#284 / ADR 0030）：
// 使用内存文件系统、虚拟时钟（now / schedule）、受控异步网关替身与流式下载/封面提取替身，
// 零真实等待验证提交、task.json 不可变、remote.json 原子写、受控轮询退避、流式落盘、首帧降级、单队列混排与取消。
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { newBoard, type Board, type ResultNode, type TaskNode } from "./board";
import { BUILTIN_TABLE, type CapabilityTable } from "./capabilities";
import { editBoard, type BoardChange } from "./edit";
import type { FetchLike, FetchResponse } from "./gateway";
import { FIRST_FRAME_PORT, LAST_FRAME_PORT } from "./graph";
import { parseRemoteTask, REMOTE_TASK_FILE, readRemoteTask, writeRemoteTask } from "./remoteTask";
import { executeJob, prepareJob, writeJob, type DownloadToFileLike, type DownloadToFileRequest, type RunDeps } from "./run";
import { createRunner, nodeStatus, type RunnerLogKind, type RunTarget } from "./runner";
import { storedStatuses } from "./submission";
import { readOutcome, tableDigest, taskDirOfTaskId, taskFilePath } from "./taskDir";
import { makeTestVideoModelRaw, tableWithTestVideoModels, TEST_VIDEO_MODEL_ID, TEST_VIDEO_REQUEST_SHAPE } from "./testing/videoCapabilities";
import { registerTestVideoProtocol, TEST_VIDEO_CREATE_PATH, TEST_VIDEO_TASKS_PREFIX } from "./testing/videoProtocol";
import { redactSecret, videoProtocols } from "./videoGateway";
import { VIDEO_POSTER_FILE, type VideoPosterExtractor } from "./videoPoster";
import { VIDEO_RESULT_FILE, type VideoPollPolicy } from "./videoRun";

let unregisterTestProtocol: (() => void) | null = null;
beforeEach(() => {
  unregisterTestProtocol = registerTestVideoProtocol();
});
afterEach(() => {
  unregisterTestProtocol?.();
  unregisterTestProtocol = null;
});

const ROOT = "/data";
const API_KEY = "sk-secret-video-key-9988";
const BASE_URL = "https://gateway.test";
const PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4]);
const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00]);
const MP4 = new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70, 0x69, 0x73, 0x6f, 0x6d]);

const SHORT_POLICY: Partial<VideoPollPolicy> = {
  initialIntervalMs: 1_000,
  maxIntervalMs: 4_000,
  transientBackoffMs: [2_000, 4_000],
  maxWaitMs: 60_000,
};

function jsonRes(body: unknown, status = 200, headers: Record<string, string> = {}): FetchResponse {
  const map = new Map(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    status,
    headers: { get: (name) => map.get(name.toLowerCase()) ?? null },
    text: async () => text,
    arrayBuffer: async () => new TextEncoder().encode(text).buffer,
  };
}

function bytesRes(bytes: Uint8Array, status = 200): FetchResponse {
  return {
    status,
    headers: { get: () => null },
    text: async () => "",
    arrayBuffer: async () => bytes.slice().buffer,
  };
}

function makeClock(startMs = Date.parse("2026-04-16T08:00:00Z")) {
  let nowMs = startMs;
  let nextId = 1;
  const timers = new Map<number, { at: number; fn: () => void; ms: number }>();
  const recordedDelays: number[] = [];

  const schedule: RunDeps["schedule"] = (ms, fn) => {
    const id = nextId++;
    recordedDelays.push(ms);
    timers.set(id, { at: nowMs + ms, fn, ms });
    return () => {
      timers.delete(id);
    };
  };

  async function flushMicrotasks(rounds = 4) {
    for (let i = 0; i < rounds; i++) await new Promise((r) => setTimeout(r, 0));
  }

  async function advanceNext(): Promise<number | null> {
    await flushMicrotasks();
    if (timers.size === 0) return null;
    let earliest: [number, { at: number; fn: () => void; ms: number }] | null = null;
    for (const entry of timers.entries()) {
      if (!earliest || entry[1].at < earliest[1].at) earliest = entry;
    }
    if (!earliest) return null;
    const [id, timer] = earliest;
    timers.delete(id);
    nowMs = Math.max(nowMs, timer.at);
    timer.fn();
    await flushMicrotasks();
    return timer.ms;
  }

  async function drain(maxSteps = 40): Promise<void> {
    for (let i = 0; i < maxSteps; i++) {
      const stepped = await advanceNext();
      if (stepped === null) return;
    }
    throw new Error("虚拟时钟在最大步数内未收敛");
  }

  return {
    now: () => new Date(nowMs),
    schedule,
    advanceNext,
    drain,
    flushMicrotasks,
    pendingCount: () => timers.size,
    recordedDelays,
  };
}

function makeMemFs(initial: Record<string, Uint8Array> = {}, missingMode: "portError" | "status404" = "portError") {
  const files = new Map<string, Uint8Array>(Object.entries(initial));
  const writes: string[] = [];

  const readFile: RunDeps["readFile"] = async (absPath) => {
    const hit = files.get(absPath);
    if (!hit) {
      if (missingMode === "portError") {
        throw Object.assign(new Error(`文件不存在：${absPath}`), { kind: "missing", code: "missing", status: 0 });
      }
      throw Object.assign(new Error("not found"), { status: 404 });
    }
    return hit;
  };

  const writeNewFile: RunDeps["writeNewFile"] = async (absPath, bytes) => {
    if (files.has(absPath)) {
      throw Object.assign(new Error(`文件已存在：${absPath}`), { kind: "alreadyExists", code: "alreadyExists", status: 409 });
    }
    files.set(absPath, bytes);
    writes.push(absPath);
  };

  const isFile: NonNullable<RunDeps["isFile"]> = async (absPath) => files.has(absPath);

  const readJson = (absPath: string) => {
    const raw = files.get(absPath);
    return raw ? JSON.parse(new TextDecoder().decode(raw)) : null;
  };

  return { files, writes, readFile, writeNewFile, isFile, readJson };
}

function makeVideoBoard(
  table: CapabilityTable,
  options: { modelId?: string; prompt?: string; keyframes?: { first?: string; last?: string } } = {},
) {
  let seq = 1;
  const newId = () => `n${seq++}`;
  const modelId = options.modelId ?? TEST_VIDEO_MODEL_ID;
  const discovery = { ids: table.models.map((m) => m.model_id), source: "live" as const, fetchedAt: "2026-04-16T00:00:00Z" };
  let board: Board = newBoard("视频测试画板");
  const apply = (change: BoardChange) => {
    const r = editBoard(board, change, { table, discovery, newId, locked: new Set(), imageSize: () => undefined });
    if (r.hint) throw new Error(r.hint);
    board = r.board;
  };

  apply({ kind: "newPrompt", at: [0, 0] });
  const promptId = board.nodes[0].id;
  apply({ kind: "editPrompt", promptId, text: options.prompt ?? "日出时分海浪拍打礁石，电影感慢镜头" });
  apply({ kind: "newTask", at: [300, 0], promptId });
  const taskId = board.nodes.find((n) => n.type === "task")!.id;
  apply({ kind: "setModel", taskId, model: modelId });

  if (options.keyframes?.first) {
    apply({ kind: "addReferences", images: [{ path: options.keyframes.first, sha256: "sha-first", display_name: "first.png", width: 1280, height: 720 }], at: [0, 200], attach: null });
    const refId = board.nodes.at(-1)!.id;
    apply({ kind: "connect", connection: { source: refId, sourceHandle: "out", target: taskId, targetHandle: FIRST_FRAME_PORT } });
  }
  if (options.keyframes?.last) {
    apply({ kind: "addReferences", images: [{ path: options.keyframes.last, sha256: "sha-last", display_name: "last.png", width: 1280, height: 720 }], at: [0, 360], attach: null });
    const refId = board.nodes.at(-1)!.id;
    apply({ kind: "connect", connection: { source: refId, sourceHandle: "out", target: taskId, targetHandle: LAST_FRAME_PORT } });
  }

  const getBoard = () => board;
  const getTask = () => board.nodes.find((n): n is TaskNode => n.id === taskId && n.type === "task")!;
  const getResults = () => board.nodes.filter((n): n is ResultNode => n.type === "result");
  return { getBoard, apply, taskId, promptId, getTask, getResults };
}

function makeTarget(table: CapabilityTable, boardKey = "b1"): RunTarget {
  return { boardKey, boardFile: "video.ugcboard.json", table, userRoot: ROOT, baseUrl: BASE_URL, apiKey: API_KEY };
}

describe("异步视频执行链路（#284）", () => {
  it("首尾帧完整链路：task.json 不可变 → remote.json 原子写 → 受控轮询 → 流式下载 → 首帧封面 → 视频结果节点", async () => {
    const table = tableWithTestVideoModels();
    const fs = makeMemFs({ [`${ROOT}/ref/first.png`]: PNG, [`${ROOT}/ref/last.png`]: PNG });
    const clock = makeClock();
    const harness = makeVideoBoard(table, { keyframes: { first: "ref/first.png", last: "ref/last.png" } });

    const requests: { method: string; url: string; headers: Record<string, string>; body?: Record<string, unknown> }[] = [];
    const downloads: DownloadToFileRequest[] = [];
    const logs: { kind: RunnerLogKind; fields: Record<string, unknown> }[] = [];
    let pollStep = 0;

    const fetch: FetchLike = async (url, init) => {
      requests.push({ method: init.method, url, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
      if (init.method === "POST" && url.endsWith(TEST_VIDEO_CREATE_PATH)) {
        return jsonRes({ output: { task_id: "remote-vid-001", task_status: "PENDING" } }, 200, { "X-Oneapi-Request-Id": "req-create-1" });
      }
      if (init.method === "GET" && url.endsWith(`${TEST_VIDEO_TASKS_PREFIX}/remote-vid-001`)) {
        pollStep += 1;
        if (pollStep === 1) return jsonRes({ output: { task_status: "PENDING" } });
        if (pollStep === 2) return jsonRes({ output: { task_status: "RUNNING", progress: 60 } });
        return jsonRes({
          output: {
            task_status: "SUCCEEDED",
            video_url: "https://cdn.example.invalid/tmp-signed-video.mp4?token=expiring",
            download_headers: { "X-Temp-Auth": "signed-1" },
            duration_sec: 5,
            resolution: "1280x720",
          },
        });
      }
      return jsonRes({ error: "unexpected" }, 500);
    };

    const downloadToFile: DownloadToFileLike = async (req) => {
      downloads.push(req);
      await fs.writeNewFile(req.targetPath, MP4);
      return { bytes: MP4.length, format: "mp4", status: 200 };
    };

    const extractVideoPoster: VideoPosterExtractor = async ({ absPath }) => {
      expect(fs.files.has(absPath)).toBe(true);
      return { posterBytes: JPG, durationSec: 5.04, resolution: "1280x720" };
    };

    const runner = createRunner({
      deps: {
        readFile: fs.readFile,
        writeNewFile: fs.writeNewFile,
        isFile: fs.isFile,
        fetch,
        downloadToFile,
        extractVideoPoster,
        videoPollPolicy: SHORT_POLICY,
        now: clock.now,
        schedule: clock.schedule,
      },
      apply: (_key, change) => harness.apply(change),
      log: (kind, fields) => logs.push({ kind, fields }),
      concurrency: 2,
    });

    const problems = await runner.submit(makeTarget(table), harness.getBoard(), [harness.taskId]);
    expect(problems).toEqual([]);
    await clock.drain();

    // 1. POST 创建只发一次，携带异步头、首尾帧角色与无水印参数
    const creates = requests.filter((r) => r.method === "POST");
    expect(creates).toHaveLength(1);
    expect(creates[0].headers["X-Test-Video-Async"]).toBe("enable");
    expect(creates[0].body).toMatchObject({
      model: TEST_VIDEO_MODEL_ID,
      parameters: { resolution: "720P", ratio: "auto", duration: 5, audio: true, watermark: false },
    });
    expect((creates[0].body!.input as { media: { type: string }[] }).media.map((m) => m.type)).toEqual(["first_frame", "last_frame"]);

    // 2. 轮询通过受控虚拟时钟按退避递增执行 3 次
    const polls = requests.filter((r) => r.method === "GET");
    expect(polls).toHaveLength(3);
    expect(clock.recordedDelays).toEqual([1_000, 1_500]);

    // 3. task.json 只写一次且包含关键帧 port 与 video 参数；remote.json 独立写入且不含临时下载链接
    const results = harness.getResults();
    expect(results).toHaveLength(1);
    const result = results[0];
    const submittedTaskId = result.task_id;
    const taskJsonPath = taskFilePath(ROOT, submittedTaskId, "task.json")!;
    const remoteJsonPath = taskFilePath(ROOT, submittedTaskId, REMOTE_TASK_FILE)!;
    expect(fs.writes.filter((p) => p === taskJsonPath)).toHaveLength(1);
    expect(fs.writes.filter((p) => p === remoteJsonPath)).toHaveLength(1);

    const taskJson = fs.readJson(taskJsonPath);
    expect(taskJson.workflow).toBe("keyframe");
    expect(taskJson.video).toMatchObject({ mode: "keyframe", resolution: "720P", duration: 5, audio: true });
    expect(taskJson.references.map((r: { port?: string }) => r.port)).toEqual(["first_frame", "last_frame"]);

    const remoteJson = fs.readJson(remoteJsonPath);
    expect(remoteJson).toEqual({
      remote_task_id: "remote-vid-001",
      submitted_at: "2026-04-16T08:00:00.000Z",
      request_shape: TEST_VIDEO_REQUEST_SHAPE,
      model: TEST_VIDEO_MODEL_ID,
      source_prefix: "lzxsvn",
      base_url: BASE_URL,
      poll_path: `${TEST_VIDEO_TASKS_PREFIX}/remote-vid-001`,
      request_id: "req-create-1",
    });
    expect(JSON.stringify(remoteJson)).not.toContain("tmp-signed-video.mp4");
    expect(JSON.stringify(taskJson)).not.toContain("tmp-signed-video.mp4");

    // 4. 流式下载与首帧封面均落盘任务目录，画板产出完整视频 ResultNode
    const relDir = taskDirOfTaskId(submittedTaskId)!;
    expect(downloads).toHaveLength(1);
    expect(downloads[0]).toMatchObject({
      url: "https://cdn.example.invalid/tmp-signed-video.mp4?token=expiring",
      targetPath: `${ROOT}/${relDir}/${VIDEO_RESULT_FILE}`,
      headers: { "X-Temp-Auth": "signed-1" },
    });
    expect(fs.files.get(`${ROOT}/${relDir}/${VIDEO_POSTER_FILE}`)).toEqual(JPG);
    expect(result).toMatchObject({
      media_type: "video",
      file: VIDEO_RESULT_FILE,
      path: `${relDir}/${VIDEO_RESULT_FILE}`,
      poster: `${relDir}/${VIDEO_POSTER_FILE}`,
      video: { duration_sec: 5.04, resolution: "1280x720", has_poster: true },
    });
    expect(result.size[0]).toBeGreaterThan(result.size[1]);
    expect(JSON.stringify(result)).not.toContain("tmp-signed-video.mp4");
    expect(JSON.stringify(logs)).not.toContain(API_KEY);
    expect(runner.getSnapshot().activity.busy).toBe(false);
  });

  it.each([
    ["提取回调抛错", async () => { throw new Error("codec unavailable"); }],
    ["提取回调返回空字节", async () => ({ posterBytes: null, durationSec: 5, resolution: "1280x720", reason: "首帧解码失败" })],
    ["提取回调返回非 JPEG", async () => ({ posterBytes: PNG, durationSec: 5, resolution: "1280x720" })],
    ["未注入提取器", undefined],
  ])("零依赖首帧提取失败优雅降级（%s）：记日志、不写 poster、has_poster=false 且任务仍成功", async (_label, extractVideoPoster) => {
    const table = tableWithTestVideoModels();
    const fs = makeMemFs();
    const clock = makeClock();
    const harness = makeVideoBoard(table);
    const logs: { kind: RunnerLogKind; fields: Record<string, unknown> }[] = [];

    const fetch: FetchLike = async (_url, init) => {
      if (init.method === "POST") return jsonRes({ output: { task_id: "remote-degrade", task_status: "PENDING" } });
      return jsonRes({ output: { task_status: "SUCCEEDED", video_url: "https://cdn.example.invalid/v.mp4", duration_sec: 5, resolution: "1280x720" } });
    };

    const runner = createRunner({
      deps: {
        readFile: fs.readFile,
        writeNewFile: fs.writeNewFile,
        fetch,
        downloadToFile: async (req) => {
          await fs.writeNewFile(req.targetPath, MP4);
          return { bytes: MP4.length, format: "mp4", status: 200 };
        },
        extractVideoPoster,
        videoPollPolicy: SHORT_POLICY,
        now: clock.now,
        schedule: clock.schedule,
      },
      apply: (_k, change) => harness.apply(change),
      log: (kind, fields) => logs.push({ kind, fields }),
      concurrency: 1,
    });

    await runner.submit(makeTarget(table), harness.getBoard(), [harness.taskId]);
    await clock.drain();

    const results = harness.getResults();
    expect(results).toHaveLength(1);
    const result = results[0];
    const relDir = taskDirOfTaskId(result.task_id)!;
    expect(result.media_type).toBe("video");
    expect(result.poster).toBeUndefined();
    expect(result.video).toEqual({ duration_sec: 5, resolution: "1280x720", has_poster: false });
    expect(fs.files.has(`${ROOT}/${relDir}/${VIDEO_POSTER_FILE}`)).toBe(false);
    expect(logs.some((l) => l.kind === "download" && l.fields.stage === "video_poster")).toBe(true);
  });
});

describe("异步视频轮询容错、错误结局、单队列混排、取消与续查基础（#284）", () => {
  it("轮询遇 429 与瞬时网络/5xx 抖动按退避表重试且绝不重复 POST；超过重试上限直接失败释放槽位", async () => {
    const table = tableWithTestVideoModels();
    const fs = makeMemFs();
    const clock = makeClock();
    const harness = makeVideoBoard(table);

    let postCalls = 0;
    let pollCalls = 0;
    const fetch: FetchLike = async (_url, init) => {
      if (init.method === "POST") {
        postCalls += 1;
        return jsonRes({ output: { task_id: "remote-retry-1", task_status: "PENDING" } });
      }
      pollCalls += 1;
      if (pollCalls === 1) return jsonRes({ error: { message: "too many requests" } }, 429);
      if (pollCalls === 2) throw new TypeError("transient socket reset");
      return jsonRes({ output: { task_status: "SUCCEEDED", video_url: "https://cdn.example.invalid/retry.mp4", duration_sec: 5 } });
    };

    const runner = createRunner({
      deps: {
        readFile: fs.readFile,
        writeNewFile: fs.writeNewFile,
        fetch,
        downloadToFile: async (req) => {
          await fs.writeNewFile(req.targetPath, MP4);
          return { bytes: MP4.length, format: "mp4", status: 200 };
        },
        extractVideoPoster: async () => ({ posterBytes: JPG, durationSec: 5, resolution: "1280x720" }),
        videoPollPolicy: SHORT_POLICY,
        now: clock.now,
        schedule: clock.schedule,
      },
      apply: (_k, change) => harness.apply(change),
      log: () => undefined,
      concurrency: 1,
    });

    await runner.submit(makeTarget(table), harness.getBoard(), [harness.taskId]);
    await clock.drain();

    expect(postCalls).toBe(1);
    expect(pollCalls).toBe(3);
    expect(clock.recordedDelays).toEqual([2_000, 4_000]);
    expect(harness.getResults()).toHaveLength(1);

    // 轮询连续 429 耗尽退避次数时：直接判失败写 outcome.json 并释放槽位，绝不触发全队列重试二次 POST
    const fs2 = makeMemFs();
    const clock2 = makeClock();
    const harness2 = makeVideoBoard(table);
    let postCalls2 = 0;
    let pollCalls2 = 0;
    const runner2 = createRunner({
      deps: {
        readFile: fs2.readFile,
        writeNewFile: fs2.writeNewFile,
        fetch: async (_url, init) => {
          if (init.method === "POST") {
            postCalls2 += 1;
            return jsonRes({ output: { task_id: "remote-retry-exhaust", task_status: "PENDING" } });
          }
          pollCalls2 += 1;
          return jsonRes({ error: { message: "still rate limited" } }, 429);
        },
        downloadToFile: async () => ({ bytes: 0, format: "mp4", status: 200 }),
        videoPollPolicy: SHORT_POLICY,
        now: clock2.now,
        schedule: clock2.schedule,
      },
      apply: (_k, change) => harness2.apply(change),
      log: () => undefined,
      concurrency: 1,
    });

    await runner2.submit(makeTarget(table, "b2"), harness2.getBoard(), [harness2.taskId]);
    await clock2.drain();

    expect(postCalls2).toBe(1);
    expect(pollCalls2).toBe(3); // 1 初始 + 2 次退避重试后失败
    const status2 = nodeStatus(runner2.getSnapshot().board("b2").nodes.get(harness2.taskId));
    expect(status2).toMatchObject({ kind: "failed", label: "网关限流" });
    expect(runner2.getSnapshot().activity.busy).toBe(false);
    const submittedId2 = harness2.getTask().last_submitted!.task_id as string;
    expect(await readOutcome(fs2, ROOT, submittedId2)).toMatchObject({ kind: "failed", label: "网关限流" });
  });

  it.each([
    [
      "401 鉴权失败",
      async () => jsonRes({ error: { message: `invalid key ${API_KEY}` } }, 401),
      "鉴权失败",
    ],
    [
      "远端 FAILED 并对 API Key 脱敏",
      async (_url: string, init: { method: string }) =>
        init.method === "POST"
          ? jsonRes({ output: { task_id: "remote-fail-1", task_status: "PENDING" } })
          : jsonRes({ output: { task_status: "FAILED", code: "SafetyBlocked", message: `rejected for ${API_KEY}` } }),
      "网关拒绝",
    ],
    [
      "远端任务过期（HTTP 404）",
      async (_url: string, init: { method: string }) =>
        init.method === "POST"
          ? jsonRes({ output: { task_id: "remote-exp-1", task_status: "PENDING" } })
          : jsonRes({ message: "task expired" }, 404),
      "网关拒绝",
    ],
  ])("不可重试错误终态（%s）：写入脱敏 outcome.json、释放并发槽位并展示失败类别与原因", async (_label, fetch, expectedLabel) => {
    const table = tableWithTestVideoModels();
    const fs = makeMemFs();
    const clock = makeClock();
    const harness = makeVideoBoard(table);

    const runner = createRunner({
      deps: {
        readFile: fs.readFile,
        writeNewFile: fs.writeNewFile,
        fetch,
        downloadToFile: async () => ({ bytes: 0, format: "mp4", status: 200 }),
        videoPollPolicy: SHORT_POLICY,
        now: clock.now,
        schedule: clock.schedule,
      },
      apply: (_k, change) => harness.apply(change),
      log: () => undefined,
      concurrency: 1,
    });

    await runner.submit(makeTarget(table), harness.getBoard(), [harness.taskId]);
    await clock.drain();

    const snap = runner.getSnapshot();
    const status = nodeStatus(snap.board("b1").nodes.get(harness.taskId));
    expect(status?.kind).toBe("failed");
    if (status?.kind === "failed") {
      expect(status.label).toBe(expectedLabel);
      expect((status.detail ?? "").length).toBeGreaterThan(0);
      expect(status.detail ?? "").not.toContain(API_KEY);
    }
    expect(snap.activity.running).toBe(0);
    expect(snap.activity.busy).toBe(false);
    expect(snap.board("b1").locked.size).toBe(0);

    const submittedId = harness.getTask().last_submitted!.task_id as string;
    const outcome = await readOutcome(fs, ROOT, submittedId);
    expect(outcome).toMatchObject({ kind: "failed", label: expectedLabel });
    expect(JSON.stringify(outcome)).not.toContain(API_KEY);
  });

  it("视频与图片共用单队列并发上限、份数展开各自独立成败，且支持基于视频结果的生成变体", async () => {
    const table = tableWithTestVideoModels();
    const fs = makeMemFs({ [`${ROOT}/ref/kf.png`]: PNG });
    const clock = makeClock();
    const harness = makeVideoBoard(table, { keyframes: { first: "ref/kf.png" } });

    // 同一画板再加一个图片任务节点（qwen-image-3.0-pro）
    const imageModel = BUILTIN_TABLE.models.find((m) => m.model_id === "qwen-image-3.0-pro")!;
    harness.apply({ kind: "newTask", at: [300, 320], promptId: harness.promptId });
    const imgTaskId = harness.getBoard().nodes.filter((n) => n.type === "task").at(-1)!.id;
    harness.apply({ kind: "setModel", taskId: imgTaskId, model: imageModel.model_id });

    let videoCreateSeq = 0;
    let videoPollSeq = 0;
    const fetch: FetchLike = async (url, init) => {
      if (init.method === "POST" && url.endsWith(TEST_VIDEO_CREATE_PATH)) {
        videoCreateSeq += 1;
        return jsonRes({ output: { task_id: `remote-copy-${videoCreateSeq}`, task_status: "PENDING" } });
      }
      if (init.method === "GET" && url.includes(`${TEST_VIDEO_TASKS_PREFIX}/remote-copy-`)) {
        videoPollSeq += 1;
        // 第 1 份成功，第 2 份远端失败，第 3 次（变体）成功
        if (url.endsWith("remote-copy-2")) {
          return jsonRes({ output: { task_status: "FAILED", code: "GenError", message: "渲染异常" } });
        }
        if (videoPollSeq <= 2) return jsonRes({ output: { task_status: "RUNNING" } });
        return jsonRes({ output: { task_status: "SUCCEEDED", video_url: "https://cdn.example.invalid/ok.mp4", duration_sec: 5, resolution: "1280x720" } });
      }
      if (init.method === "POST" && url.includes("/v1/images/generations")) {
        return jsonRes({ metadata: { output: { choices: [{ message: { content: [{ image: "https://cdn.example.invalid/out.png" }] } }] } } });
      }
      if (init.method === "GET" && url === "https://cdn.example.invalid/out.png") {
        return bytesRes(PNG);
      }
      return jsonRes({ error: "unexpected" }, 500);
    };

    const runner = createRunner({
      deps: {
        readFile: fs.readFile,
        writeNewFile: fs.writeNewFile,
        isFile: fs.isFile,
        fetch,
        downloadToFile: async (req) => {
          await fs.writeNewFile(req.targetPath, MP4);
          return { bytes: MP4.length, format: "mp4", status: 200 };
        },
        extractVideoPoster: async () => ({ posterBytes: JPG, durationSec: 5, resolution: "1280x720" }),
        videoPollPolicy: SHORT_POLICY,
        now: clock.now,
        schedule: clock.schedule,
      },
      apply: (_k, change) => harness.apply(change),
      log: () => undefined,
      concurrency: 2,
    });

    let maxRunning = 0;
    let sawMixedQueue = false;
    runner.subscribe(() => {
      const s = runner.getSnapshot();
      maxRunning = Math.max(maxRunning, s.activity.running);
      if (s.activity.running === 2 && s.activity.waiting === 1 && s.board("b1").locked.has(harness.taskId) && s.board("b1").locked.has(imgTaskId)) {
        sawMixedQueue = true;
      }
    });

    // 同一队列提交：视频任务 2 份 + 图片任务 1 份，共 3 份受同一 concurrency=2 约束
    const problems = await runner.submit(makeTarget(table), harness.getBoard(), [harness.taskId, imgTaskId], { [harness.taskId]: 2, [imgTaskId]: 1 });
    expect(problems).toEqual([]);
    await clock.drain();

    expect(maxRunning).toBe(2);
    expect(sawMixedQueue).toBe(true);

    const results = harness.getResults();
    const videoResults = results.filter((r) => r.media_type === "video");
    const imageResults = results.filter((r) => r.media_type === undefined);
    expect(videoResults).toHaveLength(1);
    expect(imageResults).toHaveLength(1);
    // 失败的那份视频留在节点终态明细里，成功的那份已落为结果节点
    const videoNodeState = runner.getSnapshot().board("b1").nodes.get(harness.taskId);
    expect(videoNodeState?.total).toBe(2);
    expect(videoNodeState?.counts.failed).toBe(1);

    // 基于成功的视频结果生成变体：复用其 task.json 与首帧快照，不修改 last_submitted
    const prevLast = harness.getTask().last_submitted;
    const regenProblem = await runner.regenerate(makeTarget(table), harness.getBoard(), harness.taskId, {
      kind: "variant",
      fromTaskId: videoResults[0].task_id,
    });
    expect(regenProblem).toBeNull();
    await clock.drain();

    const allVideoResults = harness.getResults().filter((r) => r.media_type === "video");
    expect(allVideoResults).toHaveLength(2);
    expect(harness.getTask().last_submitted).toEqual(prevLast);
    const variantTaskJson = fs.readJson(taskFilePath(ROOT, allVideoResults[1].task_id, "task.json")!);
    expect(variantTaskJson.references.map((r: { port?: string }) => r.port)).toEqual(["first_frame"]);
  });

  it("轮询等待期取消清除定时器、写 cancelled 结局并按能力通知远端取消；下载期取消中止 AbortSignal 不落结果", async () => {
    const table = tableWithTestVideoModels([
      makeTestVideoModelRaw({ model_id: "no-cancel-video-test", display_name: "无远端取消视频", video: { supports_remote_cancel: "unsupported" } }),
    ]);

    // 场景 A：支持远端取消的模型在轮询期被取消
    const fsA = makeMemFs();
    const clockA = makeClock();
    const harnessA = makeVideoBoard(table);
    const cancelCallsA: string[] = [];

    const runnerA = createRunner({
      deps: {
        readFile: fsA.readFile,
        writeNewFile: fsA.writeNewFile,
        fetch: async (url, init) => {
          if (init.method === "POST" && url.endsWith(TEST_VIDEO_CREATE_PATH)) return jsonRes({ output: { task_id: "remote-cancel-a", task_status: "PENDING" } });
          if (init.method === "POST" && url.endsWith("/cancel")) {
            cancelCallsA.push(url);
            return jsonRes({ ok: true });
          }
          return jsonRes({ output: { task_status: "RUNNING" } });
        },
        downloadToFile: async () => ({ bytes: 0, format: "mp4", status: 200 }),
        videoPollPolicy: SHORT_POLICY,
        now: clockA.now,
        schedule: clockA.schedule,
      },
      apply: (_k, change) => harnessA.apply(change),
      log: () => undefined,
      concurrency: 1,
    });

    await runnerA.submit(makeTarget(table, "ba"), harnessA.getBoard(), [harnessA.taskId]);
    await clockA.flushMicrotasks();
    expect(clockA.pendingCount()).toBe(1);

    runnerA.cancel({ kind: "task", boardKey: "ba", taskNodeId: harnessA.taskId });
    await clockA.flushMicrotasks();

    expect(clockA.pendingCount()).toBe(0);
    expect(cancelCallsA).toEqual([`${BASE_URL}${TEST_VIDEO_TASKS_PREFIX}/remote-cancel-a/cancel`]);
    const submittedA = harnessA.getTask().last_submitted!.task_id as string;
    expect(await readOutcome(fsA, ROOT, submittedA)).toEqual({ kind: "cancelled", gatewayMayContinue: true });
    expect(harnessA.getResults()).toHaveLength(0);

    // 场景 B：不支持远端取消的模型在下载期被取消，中止 downloadToFile.signal 且不发远端取消请求
    const fsB = makeMemFs();
    const clockB = makeClock();
    const harnessB = makeVideoBoard(table, { modelId: "no-cancel-video-test" });
    const cancelCallsB: string[] = [];
    let downloadSignal: AbortSignal | undefined;
    let rejectDownload!: (e: Error) => void;

    const runnerB = createRunner({
      deps: {
        readFile: fsB.readFile,
        writeNewFile: fsB.writeNewFile,
        fetch: async (url, init) => {
          if (init.method === "POST" && url.endsWith(TEST_VIDEO_CREATE_PATH)) return jsonRes({ output: { task_id: "remote-cancel-b", task_status: "PENDING" } });
          if (url.endsWith("/cancel")) {
            cancelCallsB.push(url);
            return jsonRes({ ok: true });
          }
          return jsonRes({ output: { task_status: "SUCCEEDED", video_url: "https://cdn.example.invalid/slow.mp4" } });
        },
        downloadToFile: (req) =>
          new Promise((_resolve, reject) => {
            downloadSignal = req.signal;
            rejectDownload = reject;
            req.signal?.addEventListener("abort", () => reject(Object.assign(new Error("cancelled"), { kind: "cancelled" })), { once: true });
          }),
        videoPollPolicy: SHORT_POLICY,
        now: clockB.now,
        schedule: clockB.schedule,
      },
      apply: (_k, change) => harnessB.apply(change),
      log: () => undefined,
      concurrency: 1,
    });

    await runnerB.submit(makeTarget(table, "bb"), harnessB.getBoard(), [harnessB.taskId]);
    await clockB.flushMicrotasks();
    expect(downloadSignal?.aborted).toBe(false);

    runnerB.cancel({ kind: "task", boardKey: "bb", taskNodeId: harnessB.taskId });
    await clockB.flushMicrotasks();

    expect(downloadSignal?.aborted).toBe(true);
    expect(cancelCallsB).toEqual([]);
    expect(harnessB.getResults()).toHaveLength(0);
    // 防止未使用的引用警告
    expect(typeof rejectDownload).toBe("function");
  });

  it("remote.json 读回防重入与缺失错误双协议兼容（kind:missing / status:404）", async () => {
    // 1. readRemoteTask / readOutcome 同时兼容桌面 PortError { kind: "missing" } 与 { status: 404 }
    const taskId = "20260416T080000Z-12345678";
    const fsPort = makeMemFs({}, "portError");
    const fsHttp = makeMemFs({}, "status404");
    expect(await readRemoteTask(fsPort, ROOT, taskId)).toBeNull();
    expect(await readRemoteTask(fsHttp, ROOT, taskId)).toBeNull();
    expect(await readOutcome(fsPort, ROOT, taskId)).toBeNull();
    expect(await readOutcome(fsHttp, ROOT, taskId)).toBeNull();

    // 非缺失错误必须原样抛出，不掩盖真实 I/O 故障
    const ioErr = Object.assign(new Error("EACCES"), { kind: "failed", code: "failed", status: 0 });
    await expect(readRemoteTask({ readFile: async () => { throw ioErr; } }, ROOT, taskId)).rejects.toThrow("EACCES");

    // 2. 若任务目录已存在 remote.json，executeJob 直接复用远端编号进入轮询，完全跳过 POST 创建
    const table = tableWithTestVideoModels();
    const fs = makeMemFs();
    const clock = makeClock();
    const harness = makeVideoBoard(table);
    const deps: RunDeps = {
      readFile: fs.readFile,
      writeNewFile: fs.writeNewFile,
      fetch: async (url, init) => {
        if (init.method === "POST") throw new Error("已有 remote.json 时绝不能重复 POST 创建");
        expect(url).toBe(`${BASE_URL}${TEST_VIDEO_TASKS_PREFIX}/remote-resumed-9`);
        return jsonRes({ output: { task_status: "SUCCEEDED", video_url: "https://cdn.example.invalid/resumed.mp4", duration_sec: 5 } });
      },
      downloadToFile: async (req) => {
        await fs.writeNewFile(req.targetPath, MP4);
        return { bytes: MP4.length, format: "mp4", status: 200 };
      },
      extractVideoPoster: async () => ({ posterBytes: JPG, durationSec: 5, resolution: "1280x720" }),
      videoPollPolicy: SHORT_POLICY,
      now: clock.now,
      schedule: clock.schedule,
    };

    const prepared = await prepareJob(deps, {
      board: harness.getBoard(),
      table,
      tableSha256: await tableDigest(table),
      userRoot: ROOT,
      taskNodeId: harness.taskId,
    });
    const written = await writeJob(deps, ROOT, prepared.job);
    await writeRemoteTask(deps, ROOT, written.relDir, {
      remote_task_id: "remote-resumed-9",
      submitted_at: "2026-04-16T08:00:00.000Z",
      request_shape: TEST_VIDEO_REQUEST_SHAPE,
      model: TEST_VIDEO_MODEL_ID,
    });

    const result = await executeJob(deps, { job: written, userRoot: ROOT, baseUrl: BASE_URL, apiKey: API_KEY });
    expect(result.mediaType).toBe("video");
    expect(result.file).toBe(VIDEO_RESULT_FILE);
    expect(result.video?.has_poster).toBe(true);
  });
});

describe("跨会话自动续查、已中断判定、主动取消与视频变体（#285）", () => {
  it("关闭画板仅分离本地轮询并释放槽位，不写 outcome.json、不发远端取消；模拟重启重开后自动续查且绝不重复 POST", async () => {
    const table = tableWithTestVideoModels();
    const fs = makeMemFs();
    const clock1 = makeClock();
    const harness1 = makeVideoBoard(table);
    const harnessOther = makeVideoBoard(table, { prompt: "另一画板等待槽位的视频任务" });
    const postUrls: string[] = [];
    const cancelUrls: string[] = [];
    const pollUrls: string[] = [];
    let allowOtherFinish = false;

    const runner1 = createRunner({
      deps: {
        readFile: fs.readFile,
        writeNewFile: fs.writeNewFile,
        isFile: fs.isFile,
        fetch: async (url, init) => {
          if (init.method === "POST" && url.endsWith(TEST_VIDEO_CREATE_PATH)) {
            postUrls.push(url);
            const id = postUrls.length === 1 ? "remote-detach-1" : "remote-other-2";
            return jsonRes({ output: { task_id: id, task_status: "PENDING" } });
          }
          if (url.endsWith("/cancel")) {
            cancelUrls.push(url);
            return jsonRes({ ok: true });
          }
          pollUrls.push(url);
          if (url.endsWith("/remote-other-2") && allowOtherFinish) {
            return jsonRes({ output: { task_status: "SUCCEEDED", video_url: "https://cdn.example.invalid/other.mp4", duration_sec: 5 } });
          }
          return jsonRes({ output: { task_status: "RUNNING" } });
        },
        downloadToFile: async (req) => {
          await fs.writeNewFile(req.targetPath, MP4);
          return { bytes: MP4.length, format: "mp4", status: 200 };
        },
        extractVideoPoster: async () => ({ posterBytes: JPG, durationSec: 5, resolution: "1280x720" }),
        videoPollPolicy: SHORT_POLICY,
        now: clock1.now,
        schedule: clock1.schedule,
      },
      apply: (boardKey, change) => (boardKey === "b1" ? harness1.apply(change) : harnessOther.apply(change)),
      log: () => undefined,
      concurrency: 1,
    });

    await runner1.submit(makeTarget(table, "b1"), harness1.getBoard(), [harness1.taskId]);
    await runner1.submit(makeTarget(table, "b2"), harnessOther.getBoard(), [harnessOther.taskId]);
    await clock1.flushMicrotasks();

    const submittedTaskId = harness1.getTask().last_submitted!.task_id as string;
    expect(postUrls).toHaveLength(1);
    expect(await readRemoteTask(fs, ROOT, submittedTaskId)).toMatchObject({ remote_task_id: "remote-detach-1" });
    expect(runner1.getSnapshot().active.map((a) => [a.boardKey, a.state])).toEqual([["b1", "running"], ["b2", "waiting"]]);

    // 关闭画板 b1：已落盘 remote.json 的异步任务仅分离，不写结局、不发远端取消，并立刻释放并发槽位给 b2
    allowOtherFinish = true;
    runner1.closeBoard("b1");
    await clock1.flushMicrotasks();

    expect(cancelUrls).toEqual([]);
    expect(await readOutcome(fs, ROOT, submittedTaskId)).toBeNull();
    expect(await readRemoteTask(fs, ROOT, submittedTaskId)).toMatchObject({ remote_task_id: "remote-detach-1" });
    // b2 立刻拿到槽位并跑完
    await clock1.drain();
    expect(harnessOther.getResults()).toHaveLength(1);
    expect(harness1.getResults()).toHaveLength(0);

    // 模拟重启 / 重开画板：全新 runner2 + 同一磁盘与画板快照
    const clock2 = makeClock(Date.parse("2026-04-16T08:10:00Z"));
    const resumedPosts: string[] = [];
    const resumedPolls: string[] = [];
    let pollRound = 0;

    const scanBefore = await storedStatuses(fs, harness1.getBoard(), new Set(), ROOT, "video.ugcboard.json");
    expect(scanBefore.statuses.size).toBe(0);
    expect(scanBefore.interruptedEvents).toEqual([]);
    expect(scanBefore.resumable).toHaveLength(1);
    expect(scanBefore.resumable[0]).toMatchObject({
      taskNodeId: harness1.taskId,
      taskId: submittedTaskId,
      remote: { remote_task_id: "remote-detach-1" },
    });

    const runner2 = createRunner({
      deps: {
        readFile: fs.readFile,
        writeNewFile: fs.writeNewFile,
        isFile: fs.isFile,
        fetch: async (url, init) => {
          if (init.method === "POST") {
            resumedPosts.push(url);
            throw new Error("跨会话续查绝不能再次向网关发送 POST 创建请求");
          }
          resumedPolls.push(url);
          pollRound++;
          if (pollRound === 1) return jsonRes({ output: { task_status: "RUNNING" } });
          return jsonRes({ output: { task_status: "SUCCEEDED", video_url: "https://cdn.example.invalid/resumed-ok.mp4", duration_sec: 5 } });
        },
        downloadToFile: async (req) => {
          await fs.writeNewFile(req.targetPath, MP4);
          return { bytes: MP4.length, format: "mp4", status: 200 };
        },
        extractVideoPoster: async () => ({ posterBytes: JPG, durationSec: 5, resolution: "1280x720" }),
        videoPollPolicy: SHORT_POLICY,
        now: clock2.now,
        schedule: clock2.schedule,
      },
      apply: (_k, change) => harness1.apply(change),
      log: () => undefined,
      concurrency: 1,
    });

    // 连续并发调用两次 resume 验证幂等不重复入队
    const [p1, p2] = await Promise.all([
      runner2.resume(makeTarget(table, "b1-reopened"), harness1.getBoard(), scanBefore.resumable),
      runner2.resume(makeTarget(table, "b1-reopened"), harness1.getBoard(), scanBefore.resumable),
    ]);
    expect(p1).toEqual([]);
    expect(p2).toEqual([]);
    await clock2.drain();

    expect(resumedPosts).toEqual([]);
    expect(resumedPolls).toEqual([
      `${BASE_URL}${TEST_VIDEO_TASKS_PREFIX}/remote-detach-1`,
      `${BASE_URL}${TEST_VIDEO_TASKS_PREFIX}/remote-detach-1`,
    ]);
    const results = harness1.getResults();
    expect(results).toHaveLength(1);
    expect(results[0].task_id).toBe(submittedTaskId);
    expect(results[0].media_type).toBe("video");
    expect(results[0].file).toBe(VIDEO_RESULT_FILE);
    expect(results[0].video?.has_poster).toBe(true);

    const scanAfter = await storedStatuses(fs, harness1.getBoard(), new Set(), ROOT, "video.ugcboard.json");
    expect(scanAfter.resumable).toEqual([]);
    expect(scanAfter.interruptedEvents).toEqual([]);
  });

  it("未拿到远端任务编号即异常退出仍判为已中断并支持重新生成；已有 result.mp4 但未落节点时纳入恢复并跳过下载", async () => {
    const table = tableWithTestVideoModels();
    const fs = makeMemFs();
    const clock = makeClock();
    const harness = makeVideoBoard(table);

    // 模拟已写 task.json 与 last_submitted，但尚未拿到 remote.json 即进程崩溃
    const depsBase: RunDeps = {
      readFile: fs.readFile,
      writeNewFile: fs.writeNewFile,
      isFile: fs.isFile,
      fetch: async () => jsonRes({}),
      now: clock.now,
      schedule: clock.schedule,
    };
    const prep = await prepareJob(depsBase, {
      board: harness.getBoard(),
      table,
      tableSha256: await tableDigest(table),
      userRoot: ROOT,
      taskNodeId: harness.taskId,
    });
    await writeJob(depsBase, ROOT, prep.job);
    harness.apply({ kind: "submitted", taskId: harness.taskId, lastSubmitted: prep.lastSubmitted! });

    const scanned = await storedStatuses(fs, harness.getBoard(), new Set(), ROOT, "video.ugcboard.json");
    expect(scanned.resumable).toEqual([]);
    expect(nodeStatus(scanned.statuses.get(harness.taskId))).toEqual({ kind: "interrupted" });
    expect(scanned.interruptedEvents).toEqual([
      {
        task_id: prep.job.taskId,
        board_file: "video.ugcboard.json",
        task_node_id: harness.taskId,
        from_status: "running",
        to_status: "interrupted",
      },
    ]);

    // 处于已中断状态时仍可直接重新生成并完成
    const runner = createRunner({
      deps: {
        ...depsBase,
        fetch: async (_url, init) => {
          if (init.method === "POST") return jsonRes({ output: { task_id: "remote-regen-after-interrupt", task_status: "PENDING" } });
          return jsonRes({ output: { task_status: "SUCCEEDED", video_url: "https://cdn.example.invalid/regen.mp4", duration_sec: 5 } });
        },
        downloadToFile: async (req) => {
          await fs.writeNewFile(req.targetPath, MP4);
          return { bytes: MP4.length, format: "mp4", status: 200 };
        },
        extractVideoPoster: async () => ({ posterBytes: JPG, durationSec: 5, resolution: "1280x720" }),
        videoPollPolicy: SHORT_POLICY,
      },
      apply: (_k, change) => harness.apply(change),
      log: () => undefined,
      concurrency: 1,
    });

    const regenProblem = await runner.regenerate(makeTarget(table, "b-int"), harness.getBoard(), harness.taskId, { kind: "regenerate", copies: 1 });
    expect(regenProblem).toBeNull();
    await clock.drain();
    expect(harness.getResults()).toHaveLength(1);
    expect(harness.getResults()[0].media_type).toBe("video");

    // 边界：若任务目录已有 remote.json 且已落盘 result.mp4（无 outcome.json、画板尚未落结果节点），
    // 纳入恢复流程（hasLocalVideo: true），跳过联网轮询与下载直接补截封面并产出视频结果节点
    const harnessDoneOnDisk = makeVideoBoard(table);
    const prep2 = await prepareJob(depsBase, {
      board: harnessDoneOnDisk.getBoard(),
      table,
      tableSha256: await tableDigest(table),
      userRoot: ROOT,
      taskNodeId: harnessDoneOnDisk.taskId,
    });
    const written2 = await writeJob(depsBase, ROOT, prep2.job);
    await writeRemoteTask(depsBase, ROOT, written2.relDir, {
      remote_task_id: "remote-already-downloaded",
      submitted_at: "2026-04-16T08:00:00.000Z",
      request_shape: TEST_VIDEO_REQUEST_SHAPE,
      model: TEST_VIDEO_MODEL_ID,
    });
    await fs.writeNewFile(taskFilePath(ROOT, written2.taskId, VIDEO_RESULT_FILE)!, MP4);
    harnessDoneOnDisk.apply({ kind: "submitted", taskId: harnessDoneOnDisk.taskId, lastSubmitted: prep2.lastSubmitted! });

    const scanWithFile = await storedStatuses(fs, harnessDoneOnDisk.getBoard(), new Set(), ROOT, "video.ugcboard.json");
    expect(scanWithFile.resumable).toHaveLength(1);
    expect(scanWithFile.resumable[0]).toMatchObject({
      taskNodeId: harnessDoneOnDisk.taskId,
      taskId: written2.taskId,
      hasLocalVideo: true,
    });
    expect(scanWithFile.interruptedEvents).toEqual([]);

    const recoverRunner = createRunner({
      deps: {
        ...depsBase,
        fetch: async () => {
          throw new Error("已有本地 result.mp4 时不应联网轮询或创建");
        },
        downloadToFile: async () => {
          throw new Error("已有本地 result.mp4 时不应重复下载");
        },
        extractVideoPoster: async () => ({ posterBytes: JPG, durationSec: 5, resolution: "1280x720" }),
      },
      apply: (_k, change) => harnessDoneOnDisk.apply(change),
      log: () => undefined,
      concurrency: 1,
    });
    const recoverProblems = await recoverRunner.resume(makeTarget(table, "b-local-recover"), harnessDoneOnDisk.getBoard(), scanWithFile.resumable);
    expect(recoverProblems).toEqual([]);
    await clock.drain();
    expect(harnessDoneOnDisk.getResults()).toHaveLength(1);
    expect(harnessDoneOnDisk.getResults()[0]).toMatchObject({
      task_id: written2.taskId,
      media_type: "video",
      file: VIDEO_RESULT_FILE,
      video: { duration_sec: 5, resolution: "1280x720", has_poster: true },
    });
  });

  it("续查遇远端已失败（含密钥脱敏）或任务编号过期（404/410）时落盘脱敏 outcome.json 并在节点展示失败原因", async () => {
    const table = tableWithTestVideoModels();

    const runResumeCase = async (remoteId: string, pollResponse: () => FetchResponse) => {
      const fs = makeMemFs();
      const clock = makeClock();
      const harness = makeVideoBoard(table);
      const baseDeps: RunDeps = {
        readFile: fs.readFile,
        writeNewFile: fs.writeNewFile,
        isFile: fs.isFile,
        fetch: async (url, init) => {
          if (init.method === "POST") throw new Error("续查不应 POST");
          expect(url).toBe(`${BASE_URL}${TEST_VIDEO_TASKS_PREFIX}/${remoteId}`);
          return pollResponse();
        },
        videoPollPolicy: SHORT_POLICY,
        now: clock.now,
        schedule: clock.schedule,
      };
      const prep = await prepareJob(baseDeps, {
        board: harness.getBoard(),
        table,
        tableSha256: await tableDigest(table),
        userRoot: ROOT,
        taskNodeId: harness.taskId,
      });
      const written = await writeJob(baseDeps, ROOT, prep.job);
      await writeRemoteTask(baseDeps, ROOT, written.relDir, {
        remote_task_id: remoteId,
        submitted_at: "2026-04-16T08:00:00.000Z",
        request_shape: TEST_VIDEO_REQUEST_SHAPE,
        model: TEST_VIDEO_MODEL_ID,
      });
      harness.apply({ kind: "submitted", taskId: harness.taskId, lastSubmitted: prep.lastSubmitted! });

      const scanned = await storedStatuses(fs, harness.getBoard(), new Set(), ROOT, "video.ugcboard.json");
      expect(scanned.resumable).toHaveLength(1);

      const runner = createRunner({ deps: baseDeps, apply: (_k, c) => harness.apply(c), log: () => undefined, concurrency: 1 });
      await runner.resume(makeTarget(table, "b-fail"), harness.getBoard(), scanned.resumable);
      await clock.drain();

      const status = nodeStatus(runner.getSnapshot().board("b-fail").nodes.get(harness.taskId));
      const outcome = await readOutcome(fs, ROOT, written.taskId);
      const reopenScan = await storedStatuses(fs, harness.getBoard(), new Set(), ROOT, "video.ugcboard.json");
      return { status, outcome, reopenScan, taskNodeId: harness.taskId };
    };

    const expired = await runResumeCase("remote-expired-404", () => jsonRes({ message: "task not found" }, 404));
    expect(expired.status).toMatchObject({ kind: "failed" });
    expect(expired.status?.kind === "failed" ? expired.status.detail : "").toContain("过期");
    expect(expired.outcome).toMatchObject({ kind: "failed" });
    expect(expired.reopenScan.resumable).toEqual([]);
    expect(nodeStatus(expired.reopenScan.statuses.get(expired.taskNodeId))).toMatchObject({ kind: "failed" });

    const failed = await runResumeCase("remote-failed-secret", () =>
      jsonRes({ output: { task_status: "FAILED", message: `安全拦截，密钥 ${API_KEY} 已触发策略` } }),
    );
    expect(failed.status).toMatchObject({ kind: "failed" });
    expect(failed.outcome).toMatchObject({ kind: "failed" });
    const serializedOutcome = JSON.stringify(failed.outcome);
    expect(serializedOutcome).not.toContain(API_KEY);
    expect(failed.reopenScan.resumable).toEqual([]);
  });

  it("用户主动取消：支持远端取消时异步发一次且挂起/失败不阻塞释放槽位与本地终态；排队中续查任务取消也写 cancelled；不支持时不发远端请求", async () => {
    const table = tableWithTestVideoModels([
      makeTestVideoModelRaw({ model_id: "untested-cancel-video", display_name: "未测取消视频", video: { supports_remote_cancel: "untested" } }),
    ]);

    // 场景 A：supports_remote_cancel === "supported"，远端取消请求挂起且最终失败，绝不阻塞槽位释放与本地 cancelled 结局
    const fsA = makeMemFs();
    const clockA = makeClock();
    const harnessA1 = makeVideoBoard(table, { prompt: "视频1" });
    const harnessA2 = makeVideoBoard(table, { prompt: "视频2" });
    let rejectCancel!: (err: Error) => void;
    const cancelUrlsA: string[] = [];
    let task2Started = false;

    const runnerA = createRunner({
      deps: {
        readFile: fsA.readFile,
        writeNewFile: fsA.writeNewFile,
        isFile: fsA.isFile,
        fetch: async (url, init) => {
          if (init.method === "POST" && url.endsWith(TEST_VIDEO_CREATE_PATH)) {
            if (cancelUrlsA.length > 0) task2Started = true;
            const id = task2Started ? "remote-a-2" : "remote-a-1";
            return jsonRes({ output: { task_id: id, task_status: "PENDING" } });
          }
          if (init.method === "POST" && url.endsWith("/cancel")) {
            cancelUrlsA.push(url);
            return new Promise<FetchResponse>((_resolve, reject) => {
              rejectCancel = reject;
            });
          }
          if (url.endsWith("/remote-a-2")) {
            return jsonRes({ output: { task_status: "SUCCEEDED", video_url: "https://cdn.example.invalid/a2.mp4", duration_sec: 5 } });
          }
          return jsonRes({ output: { task_status: "RUNNING" } });
        },
        downloadToFile: async (req) => {
          await fsA.writeNewFile(req.targetPath, MP4);
          return { bytes: MP4.length, format: "mp4", status: 200 };
        },
        extractVideoPoster: async () => ({ posterBytes: JPG, durationSec: 5, resolution: "1280x720" }),
        videoPollPolicy: SHORT_POLICY,
        now: clockA.now,
        schedule: clockA.schedule,
      },
      apply: (k, c) => (k === "ba1" ? harnessA1.apply(c) : harnessA2.apply(c)),
      log: () => undefined,
      concurrency: 1,
    });

    await runnerA.submit(makeTarget(table, "ba1"), harnessA1.getBoard(), [harnessA1.taskId]);
    await runnerA.submit(makeTarget(table, "ba2"), harnessA2.getBoard(), [harnessA2.taskId]);
    await clockA.flushMicrotasks();

    const taskIdA1 = harnessA1.getTask().last_submitted!.task_id as string;
    runnerA.cancel({ kind: "task", boardKey: "ba1", taskNodeId: harnessA1.taskId });
    await clockA.flushMicrotasks();

    // 远端取消请求尚未返回时，本地已立即写入 cancelled 并释放槽位让任务 2 跑完
    expect(cancelUrlsA).toEqual([`${BASE_URL}${TEST_VIDEO_TASKS_PREFIX}/remote-a-1/cancel`]);
    expect(nodeStatus(runnerA.getSnapshot().board("ba1").nodes.get(harnessA1.taskId))).toEqual({ kind: "cancelled", gatewayMayContinue: true });
    expect(await readOutcome(fsA, ROOT, taskIdA1)).toEqual({ kind: "cancelled", gatewayMayContinue: true });
    await clockA.drain();
    expect(task2Started).toBe(true);
    expect(harnessA2.getResults()).toHaveLength(1);

    // 远端取消请求失败也不会破坏本地终态或抛未处理异常
    rejectCancel(new Error("remote cancel 503"));
    await clockA.flushMicrotasks();
    expect(await readOutcome(fsA, ROOT, taskIdA1)).toEqual({ kind: "cancelled", gatewayMayContinue: true });

    // 重开后读到 cancelled，不再进入 resumable
    const reopenCancelled = await storedStatuses(fsA, harnessA1.getBoard(), new Set(), ROOT, "video.ugcboard.json");
    expect(reopenCancelled.resumable).toEqual([]);
    expect(nodeStatus(reopenCancelled.statuses.get(harnessA1.taskId))).toEqual({ kind: "cancelled", gatewayMayContinue: true });

    // 场景 B：队列满时，排队中（waiting）的续查任务被用户取消，也必须写 cancelled 结局并发远端取消，避免重开复活
    const fsB = makeMemFs();
    const clockB = makeClock();
    const harnessBlocker = makeVideoBoard(table, { prompt: "占槽任务" });
    const harnessQueued = makeVideoBoard(table, { prompt: "排队续查任务" });
    const cancelUrlsB: string[] = [];
    const depsB: RunDeps = {
      readFile: fsB.readFile,
      writeNewFile: fsB.writeNewFile,
      isFile: fsB.isFile,
      fetch: async (url, init) => {
        if (init.method === "POST" && url.endsWith(TEST_VIDEO_CREATE_PATH)) return jsonRes({ output: { task_id: "remote-blocker", task_status: "PENDING" } });
        if (init.method === "POST" && url.endsWith("/cancel")) {
          cancelUrlsB.push(url);
          return jsonRes({ ok: true });
        }
        return jsonRes({ output: { task_status: "RUNNING" } });
      },
      videoPollPolicy: SHORT_POLICY,
      now: clockB.now,
      schedule: clockB.schedule,
    };
    const prepQueued = await prepareJob(depsB, {
      board: harnessQueued.getBoard(),
      table,
      tableSha256: await tableDigest(table),
      userRoot: ROOT,
      taskNodeId: harnessQueued.taskId,
    });
    const writtenQueued = await writeJob(depsB, ROOT, prepQueued.job);
    const queuedRemote = {
      remote_task_id: "remote-queued-resume",
      submitted_at: "2026-04-16T08:00:00.000Z",
      request_shape: TEST_VIDEO_REQUEST_SHAPE,
      model: TEST_VIDEO_MODEL_ID,
    };
    await writeRemoteTask(depsB, ROOT, writtenQueued.relDir, queuedRemote);
    harnessQueued.apply({ kind: "submitted", taskId: harnessQueued.taskId, lastSubmitted: prepQueued.lastSubmitted! });

    const runnerB = createRunner({
      deps: depsB,
      apply: (k, c) => (k === "blk" ? harnessBlocker.apply(c) : harnessQueued.apply(c)),
      log: () => undefined,
      concurrency: 1,
    });
    await runnerB.submit(makeTarget(table, "blk"), harnessBlocker.getBoard(), [harnessBlocker.taskId]);
    await runnerB.resume(makeTarget(table, "que"), harnessQueued.getBoard(), [
      { taskNodeId: harnessQueued.taskId, taskId: writtenQueued.taskId, remote: queuedRemote, total: 1 },
    ]);
    await clockB.flushMicrotasks();
    expect(runnerB.getSnapshot().active.find((a) => a.taskId === writtenQueued.taskId)?.state).toBe("waiting");

    runnerB.cancel({ kind: "copy", taskId: writtenQueued.taskId });
    await clockB.flushMicrotasks();
    expect(await readOutcome(fsB, ROOT, writtenQueued.taskId)).toEqual({ kind: "cancelled", gatewayMayContinue: true });
    expect(cancelUrlsB).toEqual([`${BASE_URL}${TEST_VIDEO_TASKS_PREFIX}/remote-queued-resume/cancel`]);
    const reopenQueued = await storedStatuses(fsB, harnessQueued.getBoard(), new Set(), ROOT, "video.ugcboard.json");
    expect(reopenQueued.resumable).toEqual([]);

    // 场景 C：supports_remote_cancel === "untested" 时仅本地取消，绝不发远端取消请求
    const fsC = makeMemFs();
    const clockC = makeClock();
    const harnessC = makeVideoBoard(table, { modelId: "untested-cancel-video" });
    const cancelUrlsC: string[] = [];
    const runnerC = createRunner({
      deps: {
        readFile: fsC.readFile,
        writeNewFile: fsC.writeNewFile,
        isFile: fsC.isFile,
        fetch: async (url, init) => {
          if (init.method === "POST" && url.endsWith(TEST_VIDEO_CREATE_PATH)) return jsonRes({ output: { task_id: "remote-untested", task_status: "PENDING" } });
          if (url.endsWith("/cancel")) {
            cancelUrlsC.push(url);
            return jsonRes({ ok: true });
          }
          return jsonRes({ output: { task_status: "RUNNING" } });
        },
        videoPollPolicy: SHORT_POLICY,
        now: clockC.now,
        schedule: clockC.schedule,
      },
      apply: (_k, c) => harnessC.apply(c),
      log: () => undefined,
      concurrency: 1,
    });
    await runnerC.submit(makeTarget(table, "bc"), harnessC.getBoard(), [harnessC.taskId]);
    await clockC.flushMicrotasks();
    const taskIdC = harnessC.getTask().last_submitted!.task_id as string;
    runnerC.cancel({ kind: "task", boardKey: "bc", taskNodeId: harnessC.taskId });
    await clockC.flushMicrotasks();
    expect(cancelUrlsC).toEqual([]);
    expect(await readOutcome(fsC, ROOT, taskIdC)).toEqual({ kind: "cancelled", gatewayMayContinue: true });
  });

  it("视频结果生成变体：即使父任务已修改提示词、时长与 last_submitted，仍按原 task.json 独立重跑且不改写 last_submitted", async () => {
    const table = tableWithTestVideoModels();
    const fs = makeMemFs({ [`${ROOT}/ref/first.png`]: PNG });
    const clock = makeClock();
    const harness = makeVideoBoard(table, { prompt: "原始变体提示词", keyframes: { first: "ref/first.png" } });
    const createBodies: Array<{ input: { prompt?: string; media?: Array<{ type: string; url: string }> }; parameters: { duration?: number } }> = [];
    let createSeq = 0;

    const runner = createRunner({
      deps: {
        readFile: fs.readFile,
        writeNewFile: fs.writeNewFile,
        isFile: fs.isFile,
        fetch: async (_url, init) => {
          if (init.method === "POST") {
            createBodies.push(JSON.parse(init.body ?? "{}"));
            return jsonRes({ output: { task_id: `remote-var-${++createSeq}`, task_status: "PENDING" } });
          }
          return jsonRes({ output: { task_status: "SUCCEEDED", video_url: `https://cdn.example.invalid/var-${createSeq}.mp4`, duration_sec: 5 } });
        },
        downloadToFile: async (req) => {
          await fs.writeNewFile(req.targetPath, MP4);
          return { bytes: MP4.length, format: "mp4", status: 200 };
        },
        extractVideoPoster: async () => ({ posterBytes: JPG, durationSec: 5, resolution: "1280x720" }),
        videoPollPolicy: SHORT_POLICY,
        now: clock.now,
        schedule: clock.schedule,
      },
      apply: (_k, c) => harness.apply(c),
      log: () => undefined,
      concurrency: 1,
    });

    // 第 1 次正常提交，产出视频结果 R1（duration=5, prompt="原始变体提示词"）
    await runner.submit(makeTarget(table, "b-var"), harness.getBoard(), [harness.taskId]);
    await clock.drain();
    const firstResult = harness.getResults()[0];
    expect(firstResult.media_type).toBe("video");

    // 修改父任务节点提示词与时长，并再提交一次，使 parent.last_submitted 指向第 2 次提交
    const promptNodeId = harness.getBoard().nodes.find((n) => n.type === "prompt")!.id;
    harness.apply({ kind: "editPrompt", promptId: promptNodeId, text: "修改后的新提示词" });
    harness.apply({ kind: "setVideoParams", taskId: harness.taskId, patch: { duration: 10 } });
    await runner.submit(makeTarget(table, "b-var"), harness.getBoard(), [harness.taskId]);
    await clock.drain();

    const submittedBeforeVariant = structuredClone(harness.getTask().last_submitted);
    expect(submittedBeforeVariant?.prompt).toBe("修改后的新提示词");

    // 对 R1 执行「生成变体」：必须按 R1 的原 task.json（prompt="原始变体提示词", duration=5, first_frame）独立运行，且不改写 last_submitted
    const problem = await runner.regenerate(makeTarget(table, "b-var"), harness.getBoard(), harness.taskId, {
      kind: "variant",
      fromTaskId: firstResult.task_id,
    });
    expect(problem).toBeNull();
    await clock.drain();

    expect(createBodies).toHaveLength(3);
    expect(createBodies[2].input.prompt).toBe("原始变体提示词");
    expect(createBodies[2].input.media?.[0]?.type).toBe("first_frame");
    expect(createBodies[2].input.media?.[0]?.url).toMatch(/^data:image\/png;base64,/);
    expect(createBodies[2].parameters.duration).toBe(5);

    const results = harness.getResults();
    expect(results).toHaveLength(3);
    expect(results[2].task_id).not.toBe(firstResult.task_id);
    expect(results[2].record.prompt).toBe("原始变体提示词");
    expect(harness.getTask().last_submitted).toEqual(submittedBeforeVariant);
  });

  it("createVideoTask 在途时关闭画板仅分离不写 cancelled；用户主动取消在途创建返回后补发远端取消", async () => {
    const table = tableWithTestVideoModels();

    // 场景 A：createVideoTask 尚未返回即 closeBoard，绝不写 cancelled 结局且不发远端取消
    const fsA = makeMemFs();
    const clockA = makeClock();
    const harnessA = makeVideoBoard(table);
    let resolveCreateA!: (res: FetchResponse) => void;
    const cancelUrlsA: string[] = [];

    const runnerA = createRunner({
      deps: {
        readFile: fsA.readFile,
        writeNewFile: fsA.writeNewFile,
        isFile: fsA.isFile,
        fetch: async (url, init) => {
          if (init.method === "POST" && url.endsWith(TEST_VIDEO_CREATE_PATH)) {
            return new Promise<FetchResponse>((resolve) => {
              resolveCreateA = resolve;
            });
          }
          if (url.endsWith("/cancel")) {
            cancelUrlsA.push(url);
            return jsonRes({ ok: true });
          }
          return jsonRes({ output: { task_status: "RUNNING" } });
        },
        videoPollPolicy: SHORT_POLICY,
        now: clockA.now,
        schedule: clockA.schedule,
      },
      apply: (_k, c) => harnessA.apply(c),
      log: () => undefined,
      concurrency: 1,
    });

    await runnerA.submit(makeTarget(table, "ba-inflight"), harnessA.getBoard(), [harnessA.taskId]);
    await clockA.flushMicrotasks();
    const taskIdA = harnessA.getTask().last_submitted!.task_id as string;
    expect(runnerA.getSnapshot().resumablePending("ba-inflight")).toBe(1);

    // 此时尚未写 remote.json，直接关闭画板
    runnerA.closeBoard("ba-inflight");
    await clockA.flushMicrotasks();
    expect(await readOutcome(fsA, ROOT, taskIdA)).toBeNull();
    expect(cancelUrlsA).toEqual([]);

    // 若进程在此前退出（无 remote.json），重开自然判为已中断
    const beforeRemote = await storedStatuses(fsA, harnessA.getBoard(), new Set(), ROOT, "video.ugcboard.json");
    expect(nodeStatus(beforeRemote.statuses.get(harnessA.taskId))).toEqual({ kind: "interrupted" });

    // 若在途创建稍后返回，remote.json 仍原子落盘，但因属于 closeBoard 分离而不发远端取消、不写 cancelled，重开可自动续查
    resolveCreateA(jsonRes({ output: { task_id: "remote-inflight-detach", task_status: "PENDING" } }));
    await clockA.flushMicrotasks();
    expect(await readOutcome(fsA, ROOT, taskIdA)).toBeNull();
    expect(cancelUrlsA).toEqual([]);
    const afterRemote = await storedStatuses(fsA, harnessA.getBoard(), new Set(), ROOT, "video.ugcboard.json");
    expect(afterRemote.resumable).toHaveLength(1);
    expect(afterRemote.resumable[0].remote.remote_task_id).toBe("remote-inflight-detach");

    // 场景 B：createVideoTask 在途期间用户主动点击取消，远端返回 remoteTaskId 后立刻补发一次远端取消
    const fsB = makeMemFs();
    const clockB = makeClock();
    const harnessB = makeVideoBoard(table);
    let resolveCreateB!: (res: FetchResponse) => void;
    const cancelUrlsB: string[] = [];

    const runnerB = createRunner({
      deps: {
        readFile: fsB.readFile,
        writeNewFile: fsB.writeNewFile,
        isFile: fsB.isFile,
        fetch: async (url, init) => {
          if (init.method === "POST" && url.endsWith(TEST_VIDEO_CREATE_PATH)) {
            return new Promise<FetchResponse>((resolve) => {
              resolveCreateB = resolve;
            });
          }
          if (url.endsWith("/cancel")) {
            cancelUrlsB.push(url);
            return jsonRes({ ok: true });
          }
          return jsonRes({ output: { task_status: "RUNNING" } });
        },
        videoPollPolicy: SHORT_POLICY,
        now: clockB.now,
        schedule: clockB.schedule,
      },
      apply: (_k, c) => harnessB.apply(c),
      log: () => undefined,
      concurrency: 1,
    });

    await runnerB.submit(makeTarget(table, "bb-inflight"), harnessB.getBoard(), [harnessB.taskId]);
    await clockB.flushMicrotasks();
    const taskIdB = harnessB.getTask().last_submitted!.task_id as string;

    runnerB.cancel({ kind: "task", boardKey: "bb-inflight", taskNodeId: harnessB.taskId });
    await clockB.flushMicrotasks();
    expect(await readOutcome(fsB, ROOT, taskIdB)).toEqual({ kind: "cancelled", gatewayMayContinue: true });

    resolveCreateB(jsonRes({ output: { task_id: "remote-inflight-cancel", task_status: "PENDING" } }));
    await clockB.flushMicrotasks();
    expect(await readRemoteTask(fsB, ROOT, taskIdB)).toMatchObject({ remote_task_id: "remote-inflight-cancel" });
    expect(cancelUrlsB).toEqual([`${BASE_URL}${TEST_VIDEO_TASKS_PREFIX}/remote-inflight-cancel/cancel`]);
  });

  it("未配置 API 密钥时 storedStatuses 标记待配置密钥后自动续查，且协议注册表、remote.json 校验与下载错误映射均完整覆盖", async () => {
    const table = tableWithTestVideoModels();
    const fs = makeMemFs();
    const clock = makeClock();
    const harness = makeVideoBoard(table);
    const baseDeps: RunDeps = {
      readFile: fs.readFile,
      writeNewFile: fs.writeNewFile,
      isFile: fs.isFile,
      fetch: async () => jsonRes({}),
      now: clock.now,
      schedule: clock.schedule,
    };
    const prep = await prepareJob(baseDeps, {
      board: harness.getBoard(),
      table,
      tableSha256: await tableDigest(table),
      userRoot: ROOT,
      taskNodeId: harness.taskId,
    });
    const written = await writeJob(baseDeps, ROOT, prep.job);
    await writeRemoteTask(baseDeps, ROOT, written.relDir, {
      remote_task_id: "remote-need-key",
      submitted_at: "2026-04-16T08:00:00.000Z",
      request_shape: TEST_VIDEO_REQUEST_SHAPE,
      model: TEST_VIDEO_MODEL_ID,
    });
    harness.apply({ kind: "submitted", taskId: harness.taskId, lastSubmitted: prep.lastSubmitted! });

    const needKeyScan = await storedStatuses(fs, harness.getBoard(), new Set(), ROOT, "video.ugcboard.json", {
      apiKeyConfigured: false,
    });
    expect(needKeyScan.resumable).toHaveLength(1);
    expect(nodeStatus(needKeyScan.statuses.get(harness.taskId))).toMatchObject({ kind: "awaiting_resume" });

    // 协议注册表、脱敏与状态映射
    expect(videoProtocols.has("unregistered_shape")).toBe(false);
    const off = videoProtocols.register("custom_temp_shape", {
      buildCreateRequest: () => ({ path: "/c", body: {} }),
      parseCreateResponse: () => ({ remoteTaskId: "r1", requestId: null }),
      buildPollRequest: () => ({ path: "/p" }),
      parsePollResponse: () => ({ status: "pending", requestId: null }),
    });
    expect(videoProtocols.has("custom_temp_shape")).toBe(true);
    off();
    expect(videoProtocols.has("custom_temp_shape")).toBe(false);
    expect(redactSecret(`token=${API_KEY}`, API_KEY)).toBe("token=[REDACTED]");
    expect(videoProtocols.helpers.mapStatus("QUEUED")).toBe("pending");
    expect(videoProtocols.helpers.mapStatus("PROCESSING")).toBe("running");
    expect(videoProtocols.helpers.mapStatus("COMPLETED")).toBe("succeeded");
    expect(videoProtocols.helpers.mapStatus("CANCELED")).toBe("failed");
    expect(videoProtocols.helpers.mapStatus("EXPIRED")).toBe("expired");
    expect(videoProtocols.helpers.mapStatus("SOMETHING_ELSE")).toBeNull();

    // parseRemoteTask 合法与非法边界
    const enc = (s: string) => new TextEncoder().encode(s);
    expect(parseRemoteTask(enc("{bad json"))).toBeNull();
    expect(parseRemoteTask(enc(JSON.stringify({ remote_task_id: "", submitted_at: "x", request_shape: "s", model: "m" })))).toBeNull();
    expect(parseRemoteTask(enc(JSON.stringify({ remote_task_id: "id", submitted_at: "x", request_shape: "s", model: "m", poll_path: 123 })))).toBeNull();
    expect(parseRemoteTask(enc(JSON.stringify({ remote_task_id: "id", submitted_at: "x", request_shape: "s", model: "m", request_id: 123 })))).toBeNull();
    expect(parseRemoteTask(enc(JSON.stringify({ remote_task_id: "id", submitted_at: "x", request_shape: "s", model: "m", poll_path: "/p", request_id: "r" })))).toEqual({
      remote_task_id: "id",
      submitted_at: "x",
      request_shape: "s",
      model: "m",
      poll_path: "/p",
      request_id: "r",
    });

    // 下载错误映射分支：校验 404/410 过期、429 限流、500 服务异常、invalid 响应与网络异常
    const downloadCases: Array<[unknown, string]> = [
      [Object.assign(new Error("gone"), { status: 410 }), "网关拒绝"],
      [Object.assign(new Error("limit"), { status: 429 }), "网关限流"],
      [Object.assign(new Error("boom"), { status: 502 }), "服务错误"],
      [Object.assign(new Error("not video"), { kind: "invalid" }), "响应无效"],
      [Object.assign(new Error("too large"), { kind: "tooLarge" }), "响应无效"],
      [Object.assign(new Error("socket down"), { kind: "network" }), "网络不可达"],
      [Object.assign(new Error("disk full"), { kind: "failed" }), "本地文件错误"],
    ];
    for (const [err, expectedLabel] of downloadCases) {
      const fsD = makeMemFs();
      const clockD = makeClock();
      const harnessD = makeVideoBoard(table);
      const runnerD = createRunner({
        deps: {
          readFile: fsD.readFile,
          writeNewFile: fsD.writeNewFile,
          fetch: async (_url, init) =>
            init.method === "POST"
              ? jsonRes({ output: { task_id: "remote-dl-err", task_status: "PENDING" } })
              : jsonRes({ output: { task_status: "SUCCEEDED", video_url: "https://cdn.example.invalid/fail.mp4" } }),
          downloadToFile: async () => {
            throw err;
          },
          videoPollPolicy: SHORT_POLICY,
          now: clockD.now,
          schedule: clockD.schedule,
        },
        apply: (_k, c) => harnessD.apply(c),
        log: () => undefined,
        concurrency: 1,
      });
      await runnerD.submit(makeTarget(table, "bd"), harnessD.getBoard(), [harnessD.taskId]);
      await clockD.drain();
      expect(nodeStatus(runnerD.getSnapshot().board("bd").nodes.get(harnessD.taskId))).toMatchObject({
        kind: "failed",
        label: expectedLabel,
      });
    }
  });
});
