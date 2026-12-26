// HappyWan 团队网关协议与真实脱敏夹具回放测试（#287 AC1 / AC2 / AC3）：
// 直接读取 contracts/fixtures/2026-12-12-team-gateway-happywan/ 下的真实脱敏交互回放验证，
// 断言针对协议字段、状态映射、400 task_not_exist、503 过载退避与下载鉴权头，破契约必红。
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { BUILTIN_TABLE, findModel, isVideoModel } from "./capabilities";
import { planFit } from "./fitImage";
import { GatewayError, type FetchLike, type FetchResponse, type GatewayConfig } from "./gateway";
import { HAPPYWAN_REQUEST_SHAPE } from "./happywanProtocol";
import type { RemoteTaskRecord } from "./remoteTask";
import type { DownloadToFileRequest, RunDeps, WrittenJob } from "./run";
import { planSend } from "./sendPlan";
import { defaultVideoParams } from "./video";
import {
  cancelVideoTask,
  createVideoTask,
  pollVideoTask,
  videoProtocols,
  type VideoGenerationInput,
} from "./videoGateway";
import { executeVideoJob } from "./videoRun";

const FIXTURE_DIR = resolve(__dirname, "../../../contracts/fixtures/2026-12-12-team-gateway-happywan");

interface RecordedExchange {
  request: { method: string; path: string; headers?: Record<string, string>; body?: unknown };
  response: { status: number; headers?: Record<string, string>; body: unknown };
}

function loadFixture(name: string): RecordedExchange {
  return JSON.parse(readFileSync(resolve(FIXTURE_DIR, name), "utf-8")) as RecordedExchange;
}

function toFetchResponse(exchange: RecordedExchange): FetchResponse {
  const hdrs = new Map<string, string>();
  for (const [k, v] of Object.entries(exchange.response.headers ?? {})) hdrs.set(k.toLowerCase(), v);
  const raw = typeof exchange.response.body === "string" ? exchange.response.body : JSON.stringify(exchange.response.body);
  return {
    status: exchange.response.status,
    headers: { get: (name) => hdrs.get(name.toLowerCase()) ?? null },
    text: async () => raw,
    arrayBuffer: async () => new TextEncoder().encode(raw).buffer,
  };
}

function jsonResponse(status: number, body: unknown, reqId = "req-test"): FetchResponse {
  const raw = JSON.stringify(body);
  return {
    status,
    headers: { get: (n) => (n.toLowerCase() === "x-oneapi-request-id" ? reqId : null) },
    text: async () => raw,
    arrayBuffer: async () => new TextEncoder().encode(raw).buffer,
  };
}

function happywanModel(id: "happywan" | "happywan-prime" = "happywan") {
  const model = findModel(BUILTIN_TABLE, id);
  if (!isVideoModel(model)) throw new Error(`BUILTIN_TABLE 缺少 ${id} 视频模型`);
  return model;
}

function makeConfig(fetch: FetchLike, apiKey = "sk-live-secret-999"): GatewayConfig {
  return { baseUrl: "http://lzxsvn:3001/", apiKey, fetch };
}

function makeInput(overrides: Partial<VideoGenerationInput> = {}): VideoGenerationInput {
  const model = happywanModel();
  return {
    model,
    text: "晨光海面微风",
    nativeNegativePrompt: null,
    video: { mode: "keyframe", resolution: "480P", aspect_ratio: "auto", duration: 2, audio: false },
    aspectRatio: "auto",
    watermark: false,
    references: [],
    ...overrides,
  };
}

describe("HappyWan 内置上架清单准入与输入图适配（#287 AC3）", () => {
  it("上架实测通过的 happywan（经济档）与 happywan-prime（旗舰档），图片专属能力明确不支持且参数对齐实测", () => {
    const model = happywanModel("happywan");
    const prime = happywanModel("happywan-prime");
    expect(model.tier).toBe("economy");
    expect(prime.tier).toBe("flagship");
    expect(prime.display_name).toBe("HappyWan Prime");

    for (const m of [model, prime]) {
      expect(m.request_shape).toBe(HAPPYWAN_REQUEST_SHAPE);
      expect(videoProtocols.has(m.request_shape)).toBe(true);
      expect(m.native_mask).toBe("unsupported");
      expect(m.transparent_background).toBe("unsupported");
      expect(m.region_hint).toEqual({ highlight_overlay: "unsupported", marked_image: "unsupported", bbox_tag: "unsupported" });

      expect(m.video.workflows).toEqual(["text_to_video", "keyframe"]);
      expect(m.video.resolutions).toEqual(["480P", "720P", "1080P"]);
      expect(defaultVideoParams(m.video)).toEqual({ mode: "keyframe", resolution: "720P", aspect_ratio: "auto", duration: 5, audio: false });
      expect(m.video.fallback_ratio).toBe("16:9");
      expect(m.video.duration).toEqual({ min: 2, max: 45, supports_auto: false, default: 5, presets: [5, 10, 15] });
      expect(m.video.audio.supported).toBe("unsupported");
      expect(m.video.watermark_fixed).toBe(false);
      expect(m.video.supports_negative_prompt).toBe("unsupported");
      expect(m.video.supports_remote_cancel).toBe("unsupported");
    }

    // 回放初始 /v1/models 夹具确认 happywan 在列（happywan-prime 为 2026-12-12 网关更新后新增，见 29-prime-t2v-create.json）
    const modelsEx = loadFixture("models-success.json");
    const discovered = ((modelsEx.response.body as { data: { id: string }[] }).data).map((m) => m.id);
    expect(discovered).toContain("happywan");
  });

  it("超大首尾帧原图按实测建议上限（≤2 MiB、≤1638400 像素）生成缩放压缩计划", () => {
    const rule = happywanModel().input_image_rule;
    expect(rule.max_bytes).toBe(2 * 1024 * 1024);
    expect(rule.max_total_pixels).toBe(1638400);
    const plan = planFit({ width: 3840, height: 2160, format: "png", bytes: 6 * 1024 * 1024, hasAlpha: false }, rule);
    expect(plan).not.toBeNull();
    expect(plan!.resized).toBe(true);
    expect(plan!.width * plan!.height).toBeLessThanOrEqual(1638400);
    expect(plan!.format).toBe("jpeg");
  });
});

describe("HappyWan 请求构造与真实夹具回放（#287 AC1 / AC2）", () => {
  it("丢弃含来源地址的回执头，保留合法任务编号并拒绝地址型任务编号", async () => {
    const config = makeConfig(async () => jsonResponse(200, { id: "lzxsvn-job/42" }, "http://lzxsvn:3001/v1"));
    expect(await createVideoTask(config, makeInput())).toEqual({
      remoteTaskId: "lzxsvn-job/42", pollPath: "/v1/videos/lzxsvn-job%2F42", requestId: null,
    });
    const invalid = makeConfig(async () => jsonResponse(200, { id: "http://lzxsvn:3001/v1" }));
    await expect(createVideoTask(invalid, makeInput())).rejects.toMatchObject({ category: "invalid_response" });
  });

  it("文生视频与首帧/尾帧/首尾帧构造对齐真实夹具，不发 size 且拒绝多参考图", async () => {
    const calls: { url: string; body: Record<string, unknown>; headers: Record<string, string> }[] = [];
    const fetch: FetchLike = async (url, init) => {
      calls.push({ url, body: JSON.parse(String(init.body)), headers: init.headers });
      return toFetchResponse(loadFixture("t2v-adaptive-submit.json"));
    };
    const cfg = makeConfig(fetch);

    // 1. 文生视频：ratio=adaptive，显式 resolution/duration，不含 size/first_frame_url/last_frame_url
    const created = await createVideoTask(cfg, makeInput());
    expect(created.remoteTaskId).toBe("task_redacted_t2v_01");
    expect(created.pollPath).toBe("/v1/videos/task_redacted_t2v_01");
    expect(calls[0].url).toBe("http://lzxsvn:3001/v1/videos");
    expect(calls[0].headers.Authorization).toBe("Bearer sk-live-secret-999");
    expect(calls[0].body).toEqual({
      model: "happywan",
      prompt: "晨光海面微风",
      resolution: "480P",
      ratio: "adaptive",
      duration: 2,
    });
    expect("size" in calls[0].body).toBe(false);

    // 2. 仅首帧 + 固定 16:9
    const pngBytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);
    await createVideoTask(
      cfg,
      makeInput({
        aspectRatio: "16:9",
        references: [{ role: "first_frame", mediaType: "image/png", bytes: pngBytes }],
      }),
    );
    expect(calls[1].body.ratio).toBe("16:9");
    expect(calls[1].body.first_frame_url).toBe("data:image/png;base64,iVBORw==");
    expect("last_frame_url" in calls[1].body).toBe(false);

    // 3. 仅尾帧
    await createVideoTask(
      cfg,
      makeInput({
        references: [{ role: "last_frame", mediaType: "image/png", bytes: pngBytes }],
      }),
    );
    expect("first_frame_url" in calls[2].body).toBe(false);
    expect(calls[2].body.last_frame_url).toBe("data:image/png;base64,iVBORw==");

    // 4. 首尾帧双图
    await createVideoTask(
      cfg,
      makeInput({
        references: [
          { role: "first_frame", mediaType: "image/png", bytes: pngBytes },
          { role: "last_frame", mediaType: "image/jpeg", bytes: new Uint8Array([0xff, 0xd8, 0xff]) },
        ],
      }),
    );
    expect(calls[3].body.first_frame_url).toBe("data:image/png;base64,iVBORw==");
    expect(calls[3].body.last_frame_url).toBe("data:image/jpeg;base64,/9j/");

    // 5. 多参考图被协议层显式拒绝（与实测插件硬拒一致）
    await expect(
      createVideoTask(cfg, makeInput({ references: [{ role: "reference_image", mediaType: "image/png", bytes: pngBytes }] })),
    ).rejects.toMatchObject({ category: "rejected" });
  });

  it("回放 queued → in_progress → unknown（非终态）→ completed，默认取 /content 带 Bearer 头并解析字符串 seconds", async () => {
    const queue: FetchResponse[] = [
      toFetchResponse(loadFixture("t2v-adaptive-poll-queued.json")),
      toFetchResponse(loadFixture("t2v-adaptive-poll-running.json")),
      jsonResponse(200, { id: "task_redacted_t2v_01", object: "video", model: "happywan", status: "unknown" }),
      toFetchResponse(loadFixture("t2v-adaptive-poll-completed.json")),
    ];
    const remote: RemoteTaskRecord = {
      remote_task_id: "task_redacted_t2v_01",
      submitted_at: "2026-12-12T05:50:23Z",
      request_shape: HAPPYWAN_REQUEST_SHAPE,
      model: "happywan",
      poll_path: "/v1/videos/task_redacted_t2v_01",
    };
    const cfg = makeConfig(async () => queue.shift()!);

    expect((await pollVideoTask(cfg, remote)).status).toBe("pending");
    expect((await pollVideoTask(cfg, remote)).status).toBe("running");
    // 网关文档明确 status="unknown" 为非终态，不得失败
    expect((await pollVideoTask(cfg, remote)).status).toBe("running");

    const done = await pollVideoTask(cfg, remote);
    expect(done).toEqual({
      status: "succeeded",
      videoUrl: "http://lzxsvn:3001/v1/videos/task_redacted_t2v_01/content",
      requiresSourceAuth: true,
      downloadHeaders: { Authorization: "Bearer sk-live-secret-999" },
      meta: { durationSec: 2, resolution: "832x480" },
      requestId: "202612120552485575205008268d9d6aJAmGRXf",
    });
  });

  it("回放 happywan-prime 实测创建与完成夹具（29/30），确认发送 happywan-prime 模型 ID 并取 /content 鉴权下载", async () => {
    const sentBodies: Record<string, unknown>[] = [];
    const fetch: FetchLike = async (_url, init) => {
      if (init.method === "POST") {
        sentBodies.push(JSON.parse(String(init.body)));
        return toFetchResponse(loadFixture("29-prime-t2v-create.json"));
      }
      return toFetchResponse(loadFixture("30-prime-t2v-poll-completed.json"));
    };
    const cfg = makeConfig(fetch);

    const created = await createVideoTask(cfg, makeInput({ model: happywanModel("happywan-prime") }));
    expect(sentBodies[0].model).toBe("happywan-prime");
    expect(created.remoteTaskId).toBe("video_happywan_prime_redacted_01");
    expect(created.pollPath).toBe("/v1/videos/video_happywan_prime_redacted_01");

    const done = await pollVideoTask(cfg, {
      remote_task_id: created.remoteTaskId,
      submitted_at: "2026-12-12T10:09:02Z",
      request_shape: HAPPYWAN_REQUEST_SHAPE,
      model: "happywan-prime",
      poll_path: created.pollPath,
    });
    expect(done).toEqual({
      status: "succeeded",
      videoUrl: "http://lzxsvn:3001/v1/videos/video_happywan_prime_redacted_01/content",
      requiresSourceAuth: true,
      downloadHeaders: { Authorization: "Bearer sk-live-secret-999" },
      meta: { durationSec: 2, resolution: "480x832" },
      requestId: null,
    });
  });

  it("回放 completed 缺 id 时兜底使用预签名 video_url 且不带网关 Authorization 头", async () => {
    const remote: RemoteTaskRecord = {
      remote_task_id: "task_fallback",
      submitted_at: "2026-12-12T05:50:23Z",
      request_shape: HAPPYWAN_REQUEST_SHAPE,
      model: "happywan",
    };
    const cfg = makeConfig(async () =>
      jsonResponse(200, { status: "completed", seconds: 5, video_url: "https://example.invalid/direct.mp4?Expires=1" }),
    );
    const done = await pollVideoTask(cfg, remote);
    expect(done).toEqual({
      status: "succeeded",
      videoUrl: "https://example.invalid/direct.mp4?Expires=1",
      requiresSourceAuth: false,
      meta: { durationSec: 5 },
      requestId: "req-test",
    });
  });

  it("回放异步失败、400 task_not_exist、401 鉴权失败与 400 多参考拒绝夹具，并确认不发远端取消", async () => {
    const remote: RemoteTaskRecord = {
      remote_task_id: "task_redacted_failed_05",
      submitted_at: "2026-12-12T06:00:34Z",
      request_shape: HAPPYWAN_REQUEST_SHAPE,
      model: "happywan",
    };

    const failed = await pollVideoTask(makeConfig(async () => toFetchResponse(loadFixture("async-failed-poll-failed.json"))), remote);
    expect(failed).toEqual({
      status: "failed",
      reason: "InvalidParameter：Unable to inspect media[0]",
      requestId: "202612120601190666303008268d9d6D7up3PfB",
    });

    const expired = await pollVideoTask(makeConfig(async () => toFetchResponse(loadFixture("task-not-exist-400.json"))), remote);
    expect(expired.status).toBe("expired");

    await expect(
      createVideoTask(makeConfig(async () => toFetchResponse(loadFixture("video-auth-error.json"))), makeInput()),
    ).rejects.toMatchObject({ category: "auth", status: 401 });

    await expect(
      createVideoTask(makeConfig(async () => toFetchResponse(loadFixture("video-reference-rejected-400.json"))), makeInput()),
    ).rejects.toMatchObject({ category: "rejected", status: 400 });

    const cancelFetch = vi.fn<FetchLike>();
    expect(await cancelVideoTask(makeConfig(cancelFetch), remote, happywanModel())).toBe(false);
    expect(cancelFetch).not.toHaveBeenCalled();
  });

  it("提交阶段遇 503 system_cpu_overloaded 退避重试后成功下载 /content；遇 500 绝不重试防重复建单", async () => {
    const model = happywanModel();
    const written = new Map<string, Uint8Array>();
    const downloads: DownloadToFileRequest[] = [];
    let submitCalls = 0;

    const fetch: FetchLike = async (url, init) => {
      if (init.method === "POST") {
        submitCalls++;
        if (submitCalls === 1) return jsonResponse(503, { code: "system_cpu_overloaded", message: "system cpu overloaded" });
        return toFetchResponse(loadFixture("t2v-adaptive-submit.json"));
      }
      if (url.endsWith("/v1/videos/task_redacted_t2v_01")) {
        return toFetchResponse(loadFixture("t2v-adaptive-poll-completed.json"));
      }
      throw new Error(`unexpected request: ${init.method} ${url}`);
    };

    const deps: RunDeps = {
      fetch,
      now: () => new Date("2026-12-12T06:00:00Z"),
      schedule: (_ms, fn) => {
        const t = setTimeout(fn, 0);
        return () => clearTimeout(t);
      },
      isFile: async (p) => written.has(p),
      readFile: async (p) => {
        const b = written.get(p);
        if (!b) throw Object.assign(new Error(`missing ${p}`), { kind: "missing" });
        return b;
      },
      writeNewFile: async (p, b) => {
        written.set(p, b);
      },
      downloadToFile: async (req) => {
        downloads.push(req);
        written.set(req.targetPath, new Uint8Array([0x00, 0x00, 0x00, 0x18, 0x66, 0x74, 0x79, 0x70]));
        return { bytes: 8, format: "mp4", status: 200 };
      },
      videoPollPolicy: { initialIntervalMs: 1, maxIntervalMs: 5, transientBackoffMs: [1, 2], maxWaitMs: 1000 },
    };

    const job: WrittenJob = {
      taskNodeId: "t1",
      taskId: "20261212T060000Z-hw01",
      relDir: "2026-12-12/20261212T060000Z-hw01",
      plan: {
        taskId: "20261212T060000Z-hw01",
        submittedAt: new Date("2026-12-12T06:00:00Z"),
        model: "happywan",
        prompt: "海面日出",
        negativePrompt: "",
        send: planSend(model, [], "海面日出", "", { videoMode: "keyframe", keyframeCount: 0 }),
        sizeSpec: { tier: "480P", ratio: "auto", width: null, height: null },
        size: { width: 853, height: 480 },
        layerDecomposition: false,
        transparentBackground: false,
        video: { mode: "keyframe", resolution: "480P", aspect_ratio: "auto", duration: 2, audio: false },
        capabilityFormatVersion: 1,
        capabilityTableSha256: "sha",
        references: [],
      },
      input: {
        model,
        text: "海面日出",
        nativeNegativePrompt: null,
        size: { width: 853, height: 480 },
        references: [],
        layerDecomposition: false,
        transparentBackground: false,
        chainedEdit: false,
        chainedOpaqueBackground: false,
      },
      record: {
        model: "happywan",
        prompt: "海面日出",
        negative_prompt: "",
        size_spec: { tier: "480P", ratio: "auto", width: null, height: null },
        submitted_at: "2026-12-12T06:00:00Z",
        video: { mode: "keyframe", resolution: "480P", aspect_ratio: "auto", duration: 2, audio: false },
      },
    };

    const res = await executeVideoJob(deps, {
      job,
      model,
      userRoot: "/root",
      baseUrl: "http://lzxsvn:3001",
      apiKey: "sk-key-123",
    });
    expect(submitCalls).toBe(2);
    expect(res.mediaType).toBe("video");
    expect(res.video?.duration_sec).toBe(2);
    expect(res.video?.resolution).toBe("832x480");
    expect(downloads).toHaveLength(1);
    expect(downloads[0].url).toBe("http://lzxsvn:3001/v1/videos/task_redacted_t2v_01/content");
    expect(downloads[0].headers).toEqual({ Authorization: "Bearer sk-key-123" });

    const doneManaged = await pollVideoTask(
      { ...makeConfig(async () => toFetchResponse(loadFixture("t2v-adaptive-poll-completed.json")), ""), managedCredential: true },
      { remote_task_id: "task_redacted_t2v_01", submitted_at: "2026-12-12T06:00:00Z", request_shape: HAPPYWAN_REQUEST_SHAPE, model: "happywan" },
    );
    expect(doneManaged).toMatchObject({ status: "succeeded" });
    expect("downloadHeaders" in doneManaged && doneManaged.downloadHeaders).toBeFalsy();

    // HTTP 500 绝不在创建阶段重试
    let calls500 = 0;
    const deps500: RunDeps = {
      ...deps,
      isFile: async () => false,
      fetch: async () => {
        calls500++;
        return jsonResponse(500, { error: { code: "internal", message: "boom" } });
      },
      readFile: async () => {
        throw Object.assign(new Error("missing"), { kind: "missing" });
      },
    };
    await expect(
      executeVideoJob(deps500, { job, model, userRoot: "/root", baseUrl: "http://lzxsvn:3001", apiKey: "sk-key-123" }),
    ).rejects.toBeInstanceOf(GatewayError);
    expect(calls500).toBe(1);

    // 同址团队网关的普通 503 没有已证实未转发的保护码，同样不能重发付费创建。
    let calls503 = 0;
    const deps503: RunDeps = {
      ...deps500,
      fetch: async () => {
        calls503++;
        return jsonResponse(503, { error: { code: "upstream_overloaded", message: "upstream busy" } });
      },
    };
    await expect(
      executeVideoJob(deps503, { job, model, userRoot: "/root", baseUrl: "http://lzxsvn:3001", apiKey: "sk-key-123", sourcePrefix: "lzxsvn" }),
    ).rejects.toMatchObject({ category: "server", status: 503 });
    expect(calls503).toBe(1);

    // lzxsvn 前缀的地址可被改成第三方：即使第三方回显同名保护码，也不能凭前缀重放付费创建。
    let callsSpoofed = 0;
    const depsSpoofed: RunDeps = {
      ...deps500,
      fetch: async () => {
        callsSpoofed++;
        return jsonResponse(503, { code: "system_cpu_overloaded", message: "system cpu overloaded" });
      },
    };
    await expect(
      executeVideoJob(depsSpoofed, { job, model, userRoot: "/root", baseUrl: "https://byok.example/v1", apiKey: "sk-user", sourcePrefix: "lzxsvn" }),
    ).rejects.toMatchObject({ category: "server", status: 503 });
    expect(callsSpoofed).toBe(1);
  });

  it("BYOK HappyWan：同站点不同路径的签名直链保留匿名下载，不附带来源鉴权；/content 仍附带来源与冻结校验", async () => {
    const model = happywanModel("happywan");
    const makeJob = (taskId: string): WrittenJob => ({
      taskNodeId: "t-byok-hw",
      taskId,
      relDir: `2026-12-26/${taskId}`,
      plan: {
        taskId,
        submittedAt: new Date("2026-12-26T08:00:00Z"),
        model: "byok/happywan",
        prompt: "海边风车",
        negativePrompt: "",
        send: {
          workflow: "text_to_image",
          text: "海边风车",
          nativeNegativePrompt: null,
          negativeInlined: false,
          referenceCount: 0,
          referenceProblems: { issues: [], warnings: [], unreferenced: [] },
        },
        sizeSpec: { tier: "480P", ratio: "auto", width: null, height: null },
        size: { width: 832, height: 480 },
        layerDecomposition: false,
        transparentBackground: false,
        video: { mode: "keyframe", resolution: "480P", aspect_ratio: "auto", duration: 2, audio: false },
        capabilityFormatVersion: 1,
        capabilityTableSha256: "sha-hw",
        references: [],
      },
      input: {
        model,
        text: "海边风车",
        nativeNegativePrompt: null,
        size: { width: 832, height: 480 },
        references: [],
        layerDecomposition: false,
        transparentBackground: false,
      },
      record: {
        submitted_at: "2026-12-26T08:00:00.000Z",
        model: "byok/happywan",
        prompt: "海边风车",
        negative_prompt: "",
        size_spec: { tier: "480P", ratio: "auto", width: null, height: null },
        size: { width: 832, height: 480 },
        layer_decomposition: false,
        transparent_background: false,
        references: [],
      },
    });

    const runCase = async (taskId: string, pollBody: Record<string, unknown>) => {
      const files = new Map<string, Uint8Array>();
      const downloads: DownloadToFileRequest[] = [];
      const deps: RunDeps = {
        readFile: async (p) => {
          const hit = files.get(p);
          if (!hit) throw Object.assign(new Error("missing"), { kind: "missing" });
          return hit;
        },
        writeNewFile: async (p, b) => { files.set(p, b); },
        isFile: async (p) => files.has(p),
        fetch: async (_url, init) => (
          init.method === "POST"
            ? jsonResponse(200, { id: "hw_byok_01", status: "queued" })
            : jsonResponse(200, pollBody)
        ),
        downloadToFile: async (req) => {
          downloads.push(req);
          files.set(req.targetPath, new Uint8Array([0x00, 0x00, 0x00, 0x18]));
          return { bytes: 4, format: "mp4", status: 200 };
        },
        extractVideoPoster: async () => ({ posterBytes: new Uint8Array([0xff, 0xd8, 0xff]), durationSec: 2, resolution: "832x480" }),
        now: () => new Date("2026-12-26T08:00:00Z"),
        schedule: (_ms, fn) => { queueMicrotask(fn); return () => undefined; },
        videoPollPolicy: { initialIntervalMs: 1, maxIntervalMs: 2, transientBackoffMs: [1], maxWaitMs: 10_000 },
      };
      await executeVideoJob(deps, {
        job: makeJob(taskId),
        model,
        userRoot: "/root",
        baseUrl: "https://byok.example/proxy/v1",
        apiKey: "",
        sourcePrefix: "byok",
        managedCredential: true,
        expectedBaseUrl: "https://byok.example/proxy/v1",
        expectedCredentialRevision: "rev-byok-1",
      });
      return downloads[0];
    };

    // 1) 同站点不同路径的签名直链：requiresSourceAuth === false → 匿名下载，不传 sourcePrefix / Authorization
    const signedDirect = await runCase("20261226T080000Z-hwdirect", {
      status: "completed",
      seconds: 2,
      video_url: "https://byok.example/signed-cdn/hw_byok_01.mp4?Expires=1&Signature=abc",
    });
    expect(signedDirect.url).toBe("https://byok.example/signed-cdn/hw_byok_01.mp4?Expires=1&Signature=abc");
    expect(signedDirect.sourcePrefix).toBeUndefined();
    expect(signedDirect.expectedBaseUrl).toBeUndefined();
    expect(signedDirect.expectedCredentialRevision).toBeUndefined();
    expect(signedDirect.headers).toBeUndefined();

    // 2) 带 id 的 /content 下载：requiresSourceAuth === true → 走托管来源并携带冻结校验参数
    const authedContent = await runCase("20261226T080001Z-hwcontent", {
      id: "hw_byok_01",
      status: "completed",
      seconds: 2,
      size: "832x480",
    });
    expect(authedContent.url).toBe("https://byok.example/proxy/v1/videos/hw_byok_01/content");
    expect(authedContent.sourcePrefix).toBe("byok");
    expect(authedContent.expectedBaseUrl).toBe("https://byok.example/proxy/v1");
    expect(authedContent.expectedCredentialRevision).toBe("rev-byok-1");
    expect(authedContent.headers).toBeUndefined();
  });
});
