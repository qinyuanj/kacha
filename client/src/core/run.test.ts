import { describe, expect, it } from "vitest";
import type { Board, BoardEdge, BoardNode, ResultNode, TaskNode } from "./board";
import { BUILTIN_TABLE } from "./capabilities";
import type { FetchLike } from "./gateway";
import { addResultNode } from "./layout";
import { RAW_PROMPT_OPTIONS } from "./sendPlan";
import { createRunner } from "./runner";
import { settle } from "./testing/runnerHarness";
import { memoryTaskFs } from "./testing/memoryTaskFs";
import { executeJob, failureLabel, prepareJob, prepareRegenerate, writeJob, type Prepared, type PreparedJob, type RunDeps } from "./run";

import { PNG_1X1 as PNG, PNG_1X1_BASE64 as PNG_B64 } from "./testing/png";

// 单图说明全文：这是发给模型的文案，故意手写一份独立于 sendPlan.ts 中 singleImageNote 的期望值，
// 防止拿被测代码自己的文案断言自己（CODING_STANDARDS「一个含义只定义一处」的例外）；本文件其余处都引用它。
const SINGLE_NOTE_ZH = "本次提供一张参考图，编号为图1。请依据图1的视觉内容执行下方用户指令；指令中省略编号的图片指代均指图1。\n\n用户指定参考用途时，按指定用途使用图1。用户要求修改图片时，以图1为编辑基础，保留与修改要求无关的内容。\n\n用户指令：";

function board(withReference: boolean): Board {
  const nodes: BoardNode[] = [
    { id: "p", type: "prompt", pos: [0, 0], size: [100, 100], extra: {}, text: "一只橘猫" },
    { id: "t", type: "task", pos: [200, 0], size: [280, 260], extra: {}, model: "qwen-image-3.0-pro", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: withReference ? 1 : 0, layer_decomposition: false, transparent_background: false, last_submitted: null } satisfies TaskNode,
  ];
  const edges: BoardEdge[] = [{ from: ["p", "out"], to: ["t", "positive"], source_layer: null, region: null, system: false, extra: {} }];
  if (withReference) {
    nodes.push({ id: "r", type: "reference", pos: [0, 200], size: [100, 100], extra: {}, path: "refs/cat.png", sha256: "a".repeat(64), display_name: "cat.png" });
    edges.push({ from: ["r", "out"], to: ["t", "image:0"], source_layer: null, region: null, system: false, extra: {} });
  }
  return { format_version: 1, title: "t", viewport: { zoom: 1, x: 0, y: 0 }, nodes, edges, extra: {} };
}

function deps(respond: (url: string, init: Parameters<FetchLike>[1]) => { status: number; body: string }) {
  const fs = memoryTaskFs();
  const files = fs.files;
  const requests: { url: string; init: Parameters<FetchLike>[1] }[] = [];
  const d: RunDeps = {
    writeNewFile: fs.writeNewFile,
    // 画板上的参考图不在任务目录里，单独应答。
    readFile: async (path) => (path === "/root/refs/cat.png" ? PNG : fs.readFile(path)),
    fetch: async (url, init) => {
      requests.push({ url, init });
      const r = respond(url, init);
      return { status: r.status, headers: { get: () => null }, text: async () => r.body, arrayBuffer: async () => Uint8Array.from(r.body, (c) => c.charCodeAt(0) & 0xff).buffer as ArrayBuffer };
    },
    now: () => new Date("2026-09-16T09:15:00Z"),
    schedule: () => () => undefined,
  };
  return { d, files, requests };
}

/** 把派发时要写的 last_submitted 落到画板上，便于接着重新生成。 */
function landed(board: Board, { job, lastSubmitted }: Prepared): { job: PreparedJob; board: Board } {
  if (lastSubmitted === undefined) return { job, board };
  return { job, board: { ...board, nodes: board.nodes.map((n) => (n.id === job.taskNodeId && n.type === "task" ? { ...n, last_submitted: lastSubmitted } : n)) } };
}
const prepare = async (d: RunDeps, args: Parameters<typeof prepareJob>[1]) => landed(args.board, await prepareJob(d, args));
const regen = async (d: RunDeps, args: Parameters<typeof prepareRegenerate>[1]) => landed(args.board, await prepareRegenerate(d, args));

const ok = () => ({ status: 200, body: JSON.stringify({ metadata: { output: { choices: [{ message: { content: [{ image: PNG_B64 }] } }] } } }) });

describe("Flash 来源图层", () => {
  const LAYER2 = Uint8Array.from([...PNG, 7]);
  const layerResult = (): ResultNode => ({
    id: "x",
    type: "result",
    pos: [0, 200],
    size: [100, 100],
    extra: {},
    task_id: "task-x",
    file: "result.png",
    path: "2026-09-16/task-x/result.png",
    layer_count: 2,
    record: {
      model: "doubao-seedream-5-0-flash-260915",
      prompt: "",
      negative_prompt: "",
      size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
      submitted_at: "2026-09-16T01:00:00Z",
      layers: [
        { file: "layers/01.png", z_index: 1, bounding_box: { absolute: [0, 0, 10, 10], normalized: [0, 0, 10, 10] }, name: "主体" },
        { file: "layers/02.png", z_index: 2, bounding_box: { absolute: [10, 10, 20, 20], normalized: [10, 10, 20, 20] } },
      ],
    },
  });
  const layerBoard = (sourceLayer: number | null): Board => {
    const b = board(false);
    const p = b.nodes.find((n) => n.type === "prompt");
    if (p?.type === "prompt") p.text = "把图1改色";
    const t = b.nodes.find((n) => n.type === "task") as TaskNode;
    t.model = "doubao-seedream-5-0-flash-260915";
    t.image_ports = 1;
    b.nodes.push(layerResult());
    b.edges.push({ from: ["x", "out"], to: ["t", "image:0"], source_layer: sourceLayer, region: null, system: false, extra: {} });
    return b;
  };
  const passThroughCodec: RunDeps["imageCodec"] = { decode: async () => ({ width: 1024, height: 1024, hasAlpha: () => true, encode: async () => PNG, close: () => undefined }) };

  it("实际发送与参考图快照用指定图层字节；任务记录谱系指向所属结果与图层序号；重新生成沿用快照与谱系", async () => {
    const { d, files } = deps(() => ({ status: 200, body: JSON.stringify({ data: [{ b64_json: PNG_B64 }] }) }));
    d.imageCodec = passThroughCodec;
    files.set("/root/2026-09-16/task-x/result.png", PNG);
    files.set("/root/2026-09-16/task-x/layers/02.png", LAYER2);
    const prepared = await prepare(d, { board: layerBoard(2), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    expect(prepared.job.plan.references).toHaveLength(1);
    expect(prepared.job.plan.references[0].bytes).toEqual(LAYER2);
    expect(prepared.job.plan.references[0].source).toEqual({ kind: "result", task_id: "task-x", file: "result.png", source_layer: 2 });
    const written = await writeJob(d, "/root", prepared.job);
    const record = JSON.parse(new TextDecoder().decode(files.get(`/root/${written.relDir}/task.json`)));
    expect(record.references[0].source).toEqual({ kind: "result", task_id: "task-x", file: "result.png", source_layer: 2 });
    expect(files.get(`/root/${written.relDir}/reference-1.png`)).toEqual(LAYER2);
    // 重新生成：读回快照字节与谱系（仍指向所属结果），不依赖画板现状。
    const again = await regen(d, { board: prepared.board, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    expect(again.job.plan.references[0].bytes).toEqual(LAYER2);
    expect(again.job.plan.references[0].source).toEqual({ kind: "result", task_id: "task-x", file: "result.png", source_layer: 2 });
  });

  it("无效来源图层身份：提交前明确失败，不回落底图、不猜 layers/NN 路径、不发请求", async () => {
    const { d, files, requests } = deps(() => ({ status: 200, body: "{}" }));
    // 若错误回落到底图，本可通过校验——用它证明没有回落。
    d.imageCodec = passThroughCodec;
    files.set("/root/2026-09-16/task-x/result.png", PNG);
    await expect(prepareJob(d, { board: layerBoard(9), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" })).rejects.toThrow(/来源图层/);
    expect(requests).toEqual([]);
  });

  it("图层拆分任务尺寸无法解析：提交前明确失败，不静默兜底 1024x1024", async () => {
    const { d, files, requests } = deps(() => ({ status: 200, body: "{}" }));
    d.imageCodec = passThroughCodec;
    files.set("/root/2026-09-16/task-x/result.png", PNG);
    files.set("/root/2026-09-16/task-x/layers/02.png", LAYER2);
    const b = layerBoard(2);
    const t = b.nodes.find((n) => n.type === "task") as TaskNode;
    t.layer_decomposition = true;
    t.size_spec = { tier: "1K", ratio: "99:1", width: null, height: null };
    await expect(prepareJob(d, { board: b, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" })).rejects.toThrow(/生成尺寸不在模型尺寸表内/);
    expect(requests).toEqual([]);
  });

  it("缺失图层文件：提交前明确失败（读图失败），不回落底图", async () => {
    const { d, files, requests } = deps(() => ({ status: 200, body: "{}" }));
    d.imageCodec = passThroughCodec;
    files.set("/root/2026-09-16/task-x/result.png", PNG);
    await expect(prepareJob(d, { board: layerBoard(2), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" })).rejects.toThrow(/图层2/);
    expect(requests).toEqual([]);
  });
});

describe("Flash 普通任务", () => {
  it.each([false, true])("公开运行器转换快照链路，编码结果损坏=%s", async (invalid) => {
    const source2 = Uint8Array.from([...PNG, 2]);
    const transformed = [Uint8Array.from([...PNG, 11]), Uint8Array.from([...PNG, 12])];
    const damaged = PNG.slice(0, 8);
    const events: string[] = [];
    const { d, files, requests } = deps(() => ({ status: 200, body: JSON.stringify({ data: [{ b64_json: PNG_B64 }] }) }));
    d.schedule = (ms, fn) => { const timer = setTimeout(fn, ms); return () => clearTimeout(timer); };
    d.readFile = async (path) => path === "/root/refs/cat.png" ? PNG : path === "/root/refs/second.png" ? source2 : files.get(path)!;
    d.imageCodec = { decode: async (bytes) => {
      if (bytes.length === damaged.length) { events.push("decode:damaged"); throw new Error("truncated PNG"); }
      const source = bytes === PNG ? 0 : bytes === source2 ? 1 : -1;
      const fitted = transformed.findIndex((v) => v === bytes);
      const label = source >= 0 ? `source${source + 1}` : `fitted${fitted + 1}`;
      events.push(`decode:${label}`);
      return { width: source >= 0 ? 10000 : 6000, height: source >= 0 ? 10000 : 6000, hasAlpha: () => false,
        encode: async (width, height, format) => { events.push(`encode:${label}:${width}x${height}:${format}`); return invalid ? damaged : transformed[source]; },
        close: () => { events.push(`close:${label}`); } };
    } };
    // Output is decoded independently from the two reference sources.
    const decode = d.imageCodec.decode;
    d.imageCodec.decode = async (bytes) => bytes !== PNG && bytes.length === PNG.length
      ? { width: 1024, height: 1024, hasAlpha: () => false, encode: async () => { throw new Error("output must not encode"); }, close: () => { events.push("close:output"); } }
      : decode(bytes);
    const b = board(true);
    const task = b.nodes.find((n) => n.type === "task") as TaskNode;
    task.model = "doubao-seedream-5-0-flash-260915";
    task.image_ports = 2;
    b.nodes.push({ id: "r2", type: "reference", pos: [0, 400], size: [100, 100], extra: {}, path: "refs/second.png", sha256: "b".repeat(64), display_name: "second.png" });
    b.edges.push({ from: ["r2", "out"], to: ["t", "image:1"], source_layer: null, region: null, system: false, extra: {} });
    const changes: string[] = [];
    const runner = createRunner({ deps: d, concurrency: 3, apply: (_key, change) => { changes.push(change.kind); }, log: () => undefined });
    const problems = await runner.submit({ boardKey: "A", boardFile: "A.ugcboard", table: BUILTIN_TABLE, userRoot: "/root", baseUrl: "http://gw", apiKey: "k" }, b, ["t"]);
    await settle();
    if (invalid) {
      expect(problems).toHaveLength(1);
      expect(events).toEqual(["decode:source1", "encode:source1:6000x6000:png", "close:source1", "decode:damaged"]);
      expect(files.size).toBe(0);
      expect(requests).toEqual([]);
      expect(changes).toEqual([]);
      return;
    }
    expect(problems).toEqual([]);
    expect([...runner.getSnapshot().board("A").nodes]).toEqual([]);
    expect(changes).toEqual(["submitted", "runResult"]);
    expect(events.slice(0, 8)).toEqual([
      "decode:source1", "encode:source1:6000x6000:png", "close:source1", "decode:fitted1", "close:fitted1",
      "decode:source2", "encode:source2:6000x6000:png", "close:source2",
    ]);
    expect(events.slice(8)).toEqual(["decode:fitted2", "close:fitted2", "close:output"]);
    expect(JSON.parse(String(requests[0].init.body)).image).toEqual(transformed.map((bytes) => `data:image/png;base64,${btoa(String.fromCharCode(...bytes))}`));
    const snapshots = [...files.entries()].filter(([path]) => /\/reference-\d+\.png$/.test(path));
    expect(snapshots.map(([, bytes]) => bytes)).toEqual(transformed);
    expect(changes).toEqual(["submitted", "runResult"]);
  });
  it("实际输入边界逐项校验，合法 15px 边长和比例边界可提交", async () => {
    const { d } = deps(ok);
    const b = board(true);
    (b.nodes.find((n) => n.type === "task") as TaskNode).model = "doubao-seedream-5-0-flash-260915";
    const args = { board: b, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" };
    for (const [width, height, allowed] of [[15, 15, true], [15, 240, true], [240, 15, true], [14, 100, false], [241, 15, false], [15, 241, false]] as const) {
      d.imageCodec = { decode: async () => ({ width, height, hasAlpha: () => false, encode: async () => { throw new Error("不应处理"); }, close: () => undefined }) };
      if (allowed) expect((await prepareJob(d, args)).job.plan.references).toHaveLength(1);
      else await expect(prepareJob(d, args)).rejects.toThrow(/参考图/);
    }
  });
  it("实际 Flash 快照不合规或处理失败时拒绝提交，不发送原字节", async () => {
    const { d, requests } = deps(ok);
    const b = board(true);
    (b.nodes.find((n) => n.type === "task") as TaskNode).model = "doubao-seedream-5-0-flash-260915";
    const args = { board: b, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" };
    d.imageCodec = { decode: async () => ({ width: 14, height: 100, hasAlpha: () => false, encode: async () => PNG, close: () => undefined }) };
    await expect(prepareJob(d, args)).rejects.toThrow(/参考图/);
    d.imageCodec = { decode: async () => ({ width: 10000, height: 10000, hasAlpha: () => false, encode: async () => { throw new Error("编码失败"); }, close: () => undefined }) };
    await expect(prepareJob(d, args)).rejects.toThrow(/参考图/);
    expect(requests).toEqual([]);
  });
  it("输出选项写入任务目录，重新生成沿用历史选项", async () => {
    const { d, files } = deps(ok);
    const b = board(false);
    const task = b.nodes.find((n) => n.type === "task") as TaskNode;
    task.model = "doubao-seedream-5-0-flash-260915";
    task.output_options = { output_format: "jpeg", response_format: "b64_json", watermark: true };
    const prepared = await prepare(d, { board: b, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    const written = await writeJob(d, "/root", prepared.job);
    expect(JSON.parse(new TextDecoder().decode(files.get(`/root/${written.relDir}/task.json`))).output_options).toEqual(task.output_options);
    task.output_options = { output_format: "png", response_format: "url", watermark: false };
    const again = await regen(d, { board: prepared.board, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    expect(again.job.input.outputOptions).toEqual({ output_format: "jpeg", response_format: "b64_json", watermark: true });
  });

  it("实验 B/C：裸发提示词、Seedream 5.0 pro 水印与 5.5 关闭提示词优化透传网关、落 task.json 并在重新生成时保持", async () => {
    const pngLatin1 = Array.from(PNG, (b) => String.fromCharCode(b)).join("");
    const { d, files, requests } = deps((url) =>
      url.endsWith("/images/generations")
        ? { status: 200, body: JSON.stringify({ data: [{ url: "http://img.test/out.png" }] }) }
        : { status: 200, body: pngLatin1 },
    );
    const b = board(true);
    const task = b.nodes.find((n) => n.type === "task") as TaskNode;
    task.model = "doubao-seedream-5-0-pro-260628";
    task.size_spec = { tier: "2K", ratio: "1:1", width: null, height: null };
    task.prompt_options = RAW_PROMPT_OPTIONS;
    task.output_options = { output_format: "jpeg", response_format: "url", watermark: true };
    task.optimize_prompt_mode = "fast";

    const prepared = await prepare(d, { board: b, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    const written = await writeJob(d, "/root", prepared.job);
    const taskJson = JSON.parse(new TextDecoder().decode(files.get(`/root/${written.relDir}/task.json`)));
    expect(taskJson).toMatchObject({
      send_text: "一只橘猫",
      prompt_options: RAW_PROMPT_OPTIONS,
      output_options: { output_format: "jpeg", response_format: "url", watermark: true },
      optimize_prompt_mode: "fast",
    });

    await executeJob(d, { job: written, userRoot: "/root", baseUrl: "http://gw", apiKey: "sk-test" });
    const sentBody = JSON.parse(requests[0].init.body!);
    expect(sentBody).toMatchObject({
      model: "doubao-seedream-5-0-pro-260628",
      prompt: "一只橘猫",
      output_format: "jpeg",
      watermark: true,
      optimize_prompt_options: { mode: "fast" },
    });

    const again = await regen(d, { board: prepared.board, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    expect(again.job.input.text).toBe("一只橘猫");
    expect(again.job.input.outputOptions).toEqual({ output_format: "jpeg", response_format: "url", watermark: true });
    expect(again.job.input.optimizePromptMode).toBe("fast");
    expect(again.job.input.chainedOpaqueBackground).toBe(false);
  });
});

describe("单任务端到端", () => {
  it("图片编辑：提交只改 last_submitted；派发时写任务目录，调网关，存结果并加结果节点", async () => {
    const { d, files, requests } = deps(ok);
    const b0 = board(true);
    const { job: prepared, board: b1 } = await prepare(d, { board: b0, table: BUILTIN_TABLE, tableSha256: "f".repeat(64), userRoot: "/root", taskNodeId: "t" });
    expect((b1.nodes.find((n) => n.id === "t") as TaskNode).last_submitted?.task_id).toBe(prepared.taskId);
    expect(files.size).toBe(0);

    const job = await writeJob(d, "/root", prepared);
    expect(job.relDir).toMatch(/^2026-09-16\/20260916T091500Z-[0-9a-f]{8}$/);
    const dir = `/root/${job.relDir}`;
    expect(files.get(`${dir}/reference-1.png`)).toEqual(PNG);
    const taskJson = JSON.parse(new TextDecoder().decode(files.get(`${dir}/task.json`)));
    expect(taskJson).toMatchObject({ task_id: job.taskId, model: "qwen-image-3.0-pro", capability_table_sha256: "f".repeat(64), send_text: `${SINGLE_NOTE_ZH}\n一只橘猫` });
    expect(requests).toHaveLength(0);

    const result = await executeJob(d, { job, userRoot: "/root", baseUrl: "http://gw", apiKey: "sk-test" });
    expect(requests.map((r) => r.url)).toEqual(["http://gw/v1/images/generations"]);
    expect(files.get(`${dir}/result.png`)).toEqual(PNG);
    const b2 = addResultNode(b1, { ...result, id: "res" });
    expect(b2.nodes.find((n) => n.id === "res")).toMatchObject({ type: "result", task_id: job.taskId, path: `${job.relDir}/result.png` } satisfies Partial<ResultNode>);
    expect(b2.edges.at(-1)).toMatchObject({ from: ["t", "result"], to: ["res", "in"], system: true });
  });

  it("自动宽高比：任务记录与结果记录存算出的具体宽高比和像素，不存「自动」；请求按换算像素发", async () => {
    const { d, files, requests } = deps(ok);
    const b0 = board(true);
    const t = b0.nodes.find((n) => n.id === "t") as TaskNode;
    t.size_spec = { tier: "1K", ratio: "10:7", width: null, height: null, auto_ratio: { ratio: "10:7", image: 1, source: [1000, 700] } };
    const { job: prepared, board: b1 } = await prepare(d, { board: b0, table: BUILTIN_TABLE, tableSha256: "f".repeat(64), userRoot: "/root", taskNodeId: "t" });
    const job = await writeJob(d, "/root", prepared);
    const taskJson = JSON.parse(new TextDecoder().decode(files.get(`/root/${job.relDir}/task.json`)));
    expect(taskJson.size_spec).toEqual({ tier: "1K", ratio: "10:7", width: null, height: null });
    expect(taskJson.size.width % 16).toBe(0);
    expect(taskJson.size.height % 16).toBe(0);
    const result = await executeJob(d, { job, userRoot: "/root", baseUrl: "http://gw", apiKey: "sk-test" });
    expect(JSON.parse(String(requests[0].init?.body)).size).toBe(`${taskJson.size.width}x${taskJson.size.height}`);
    expect((addResultNode(b1, { ...result, id: "res" }).nodes.find((n) => n.id === "res") as ResultNode).record.size_spec).toEqual({ tier: "1K", ratio: "10:7", width: null, height: null });
  });

  it("结果图下载成功 / 失败都回调下载事件，失败带网关错误", async () => {
    const byUrl = (url: string) =>
      url.startsWith("https://oss") ? { status: 403, body: "denied" } : { status: 200, body: JSON.stringify({ metadata: { output: { choices: [{ message: { content: [{ image: "https://oss/x.png?sig=1" }] } }] } } }) };
    for (const [respond, expected] of [[ok, { ok: true, images: 1 }], [byUrl, { ok: false }]] as const) {
      const { d } = deps(respond);
      const { job: prepared } = await prepare(d, { board: board(false), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
      const job = await writeJob(d, "/root", prepared);
      const events: { ok: boolean; error?: unknown }[] = [];
      await executeJob(d, { job, userRoot: "/root", baseUrl: "http://gw", apiKey: "k", onDownload: (e) => events.push(e) }).catch(() => undefined);
      expect(events).toEqual([expect.objectContaining(expected)]);
      if (!expected.ok) expect(events[0].error).toMatchObject({ status: 403 });
    }
  });

  it("重新生成：按上次任务目录的 task.json 与参考图快照，同参数新任务", async () => {
    const { d, files, requests } = deps(ok);
    const { job: first, board: b1 } = await prepare(d, { board: board(true), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    await writeJob(d, "/root", first);
    // 用户之后改了提示词：重新生成仍按上次提交的参数。
    const edited = { ...b1, nodes: b1.nodes.map((n) => (n.type === "prompt" ? { ...n, text: "一只黑猫" } : n)) };
    d.now = () => new Date("2026-09-17T01:00:00Z");
    const { job: again, board: b2 } = await regen(d, { board: edited, table: BUILTIN_TABLE, tableSha256: "y", userRoot: "/root", taskNodeId: "t" });
    expect(again.taskId).not.toBe(first.taskId);
    const task = b2.nodes.find((n) => n.id === "t") as TaskNode;
    expect(task.last_submitted).toMatchObject({ task_id: again.taskId, prompt: "一只橘猫" });

    const job = await writeJob(d, "/root", again);
    expect(job.relDir.startsWith("2026-09-17/")).toBe(true);
    const taskJson = JSON.parse(new TextDecoder().decode(files.get(`/root/${job.relDir}/task.json`)));
    expect(taskJson).toMatchObject({ prompt: "一只橘猫", send_text: `${SINGLE_NOTE_ZH}\n一只橘猫`, capability_table_sha256: "y" });
    expect(files.get(`/root/${job.relDir}/reference-1.png`)).toEqual(PNG);
    await executeJob(d, { job, userRoot: "/root", baseUrl: "http://gw", apiKey: "k" });
    expect(requests.map((r) => r.url)).toEqual(["http://gw/v1/images/generations"]);
  });

  it("重新生成：上次提交的任务编号不是本工具生成的，按没有可重新生成的提交报本地错误", async () => {
    const { d } = deps(ok);
    const b = board(true);
    const bogus = { ...b, nodes: b.nodes.map((n) => (n.type === "task" ? { ...n, last_submitted: { task_id: "not-a-task", prompt: "一只橘猫", negative_prompt: "", images: [], size_spec: n.size_spec, layer_decomposition: false, transparent_background: false } } : n)) } as Board;
    const err = await prepareRegenerate(d, { board: bogus, table: BUILTIN_TABLE, tableSha256: "y", userRoot: "/root", taskNodeId: "t" }).catch((e) => e);
    expect(err.message).toBe("任务节点没有可重新生成的提交");
  });

  it("重新生成：任务节点当前是自动宽高比时按节点当前算出的值，手动时仍按上次提交；生成变体始终按那次提交", async () => {
    const { d, files } = deps(ok);
    const { job: first, board: b1 } = await prepare(d, { board: board(true), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    await writeJob(d, "/root", first);
    const withSpec = (size_spec: TaskNode["size_spec"]) => ({ ...b1, nodes: b1.nodes.map((n) => (n.type === "task" ? { ...n, size_spec } : n)) });
    const sizeOf = async (b: Board, fromTaskId?: string) => {
      const at = new Date(d.now().getTime() + 1000);
      d.now = () => at;
      const { job, board: next } = await regen(d, { board: b, table: BUILTIN_TABLE, tableSha256: "y", userRoot: "/root", taskNodeId: "t", fromTaskId });
      const written = await writeJob(d, "/root", job);
      const json = JSON.parse(new TextDecoder().decode(files.get(`/root/${written.relDir}/task.json`)));
      return { size_spec: json.size_spec, size: json.size, submitted: (next.nodes.find((n) => n.id === "t") as TaskNode).last_submitted?.size_spec };
    };

    const auto = withSpec({ tier: "2K", ratio: "16:9", width: null, height: null, auto_ratio: { ratio: "16:9", image: 1, source: [1920, 1080] } });
    const concrete = { tier: "2K", ratio: "16:9", width: null, height: null };
    expect(await sizeOf(auto)).toEqual({ size_spec: concrete, size: { width: 1920, height: 1080 }, submitted: concrete });
    expect(await sizeOf(auto, first.taskId)).toMatchObject({ size_spec: { tier: "1K", ratio: "1:1" }, size: { width: 1024, height: 1024 } });
    expect(await sizeOf(withSpec(concrete))).toMatchObject({ size_spec: { tier: "1K", ratio: "1:1" }, size: { width: 1024, height: 1024 } });
  });

  it("生成变体：按该结果的任务目录重跑，即使父任务之后又提交过别的参数", async () => {
    const { d } = deps(ok);
    const { job: older, board: b1 } = await prepare(d, { board: board(true), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    await writeJob(d, "/root", older);
    const edited = { ...b1, nodes: b1.nodes.map((n) => (n.type === "prompt" ? { ...n, text: "一只黑猫" } : n)) };
    d.now = () => new Date("2026-09-17T01:00:00Z");
    const { job: newer, board: b2 } = await prepare(d, { board: edited, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    await writeJob(d, "/root", newer);

    d.now = () => new Date("2026-09-18T01:00:00Z");
    const { job: variant, board: b3 } = await regen(d, { board: b2, table: BUILTIN_TABLE, tableSha256: "y", userRoot: "/root", taskNodeId: "t", fromTaskId: older.taskId });
    expect(variant.taskNodeId).toBe("t");
    expect(variant.record.prompt).toBe("一只橘猫");
    expect(variant.taskId).not.toBe(older.taskId);
    // 任务节点的上次提交仍是 newer：之后「重新生成」重跑的是最近一次提交，不是变体。
    expect(b3).toBe(b2);
  });

  it("401 → 鉴权失败，错误信息不含密钥；不存结果、不重发", async () => {
    const { d, files, requests } = deps(() => ({ status: 401, body: '{"error":{"message":"bad key sk-secret"}}' }));
    const { job } = await prepare(d, { board: board(false), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    const err = await executeJob(d, { job: await writeJob(d, "/root", job), userRoot: "/root", baseUrl: "http://gw", apiKey: "sk-secret" }).catch((e) => e);
    expect(failureLabel(err)).toBe("鉴权失败");
    expect(String(err.message)).not.toContain("sk-secret");
    expect(requests).toHaveLength(1);
    expect([...files.keys()].some((k) => k.includes("result"))).toBe(false);
  });
});

describe("Seedream：执行", () => {
  function seedreamBoard(withSecondReference = false): Board {
    const b = board(true);
    b.nodes = b.nodes.map((n) =>
      n.type === "task" ? { ...n, model: "doubao-seedream-5-0-pro-260628", size_spec: { tier: "2K", ratio: "1:1", width: null, height: null }, image_ports: withSecondReference ? 2 : 1, transparent_background: true } : n,
    );
    if (withSecondReference) {
      b.nodes.push({ id: "r2", type: "reference", pos: [0, 400], size: [100, 100], extra: {}, path: "refs/second.png", sha256: "b".repeat(64), display_name: "second.png" });
      b.edges.push({ from: ["r2", "out"], to: ["t", "image:1"], source_layer: null, region: null, system: false, extra: {} });
    }
    return b;
  }
  const respond = (url: string) =>
    url.startsWith("https://oss/") ? { status: 200, body: "" } : { status: 200, body: JSON.stringify({ data: [{ url: "https://oss/r.png", size: "2048x2048" }] }) };
  /** 壳层 canvas 替身：透明度按字节区分，便于同一份依赖里给参考图与结果不同的答案。 */
  const alphaCodec = (alphaOf: (bytes: Uint8Array) => boolean): NonNullable<RunDeps["imageCodec"]> => ({
    decode: async (bytes) => ({ width: 1024, height: 1024, hasAlpha: () => alphaOf(bytes), encode: async () => PNG, close: () => undefined }),
  });
  const downloadAs = (bytes: Uint8Array) => (d: RunDeps) => {
    d.fetch = ((inner) => async (url, init) => {
      const r = await inner(url, init);
      return url.startsWith("https://oss/") ? { ...r, arrayBuffer: async () => bytes.slice().buffer } : r;
    })(d.fetch);
  };

  it("走 generations 顶层 image，透明背景开关带 background；下载 data[].url 落盘；重新生成沿用开关", async () => {
    const { d, files, requests } = deps(respond);
    d.imageCodec = alphaCodec(() => true);
    downloadAs(PNG)(d);
    const { job: prepared, board: b1 } = await prepare(d, { board: seedreamBoard(), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    const job = await writeJob(d, "/root", prepared);
    await executeJob(d, { job, userRoot: "/root", baseUrl: "http://gw", apiKey: "k" });
    expect(requests.map((r) => r.url)).toEqual(["http://gw/v1/images/generations", "https://oss/r.png"]);
    const body = JSON.parse(requests[0].init.body!);
    expect(body).toMatchObject({ model: "doubao-seedream-5-0-pro-260628", size: "2048x2048", response_format: "url", background: "transparent", image: [`data:image/png;base64,${PNG_B64}`] });
    expect(files.get(`/root/${job.relDir}/result.png`)).toEqual(PNG);

    const { job: again } = await regen(d, { board: b1, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    expect(again.input.transparentBackground).toBe(true);
  });

  it("透明背景提交前按实际快照确认 alpha：未知、不带 alpha 与多张参考图都不发请求", async () => {
    const unknown = deps(respond);
    await expect(prepareJob(unknown.d, { board: seedreamBoard(), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" })).rejects.toThrow(/参考图透明通道尚未确认/);
    expect(unknown.requests).toEqual([]);

    const opaque = deps(respond);
    opaque.d.imageCodec = alphaCodec(() => false);
    await expect(prepareJob(opaque.d, { board: seedreamBoard(), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" })).rejects.toThrow(/透明背景需要已确认带透明通道的参考图快照/);
    expect(opaque.requests).toEqual([]);

    const two = deps(respond);
    const read = two.d.readFile;
    two.d.imageCodec = alphaCodec(() => true);
    two.d.readFile = async (path) => (path === "/root/refs/cat.png" || path === "/root/refs/second.png" ? PNG : read(path));
    await expect(prepareJob(two.d, { board: seedreamBoard(true), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" })).rejects.toThrow(/透明背景需要恰好一张实际参考图/);
    expect(two.requests).toEqual([]);

    const broken = deps(respond);
    broken.d.imageCodec = { decode: async () => { throw new Error("canvas decode failed"); } };
    await expect(prepareJob(broken.d, { board: seedreamBoard(), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" })).rejects.toThrow(/参考图透明通道尚未确认/);
    expect(broken.requests).toEqual([]);
  });

  it("透明背景结果不带 alpha 或不是 PNG：明确失败，不把不透明结果落成成功", async () => {
    const opaque = Uint8Array.from([...PNG, 9]);
    const notAlpha = deps(respond);
    notAlpha.d.imageCodec = alphaCodec((bytes) => bytes.length === PNG.length);
    downloadAs(opaque)(notAlpha.d);
    const { job: prepared } = await prepare(notAlpha.d, { board: seedreamBoard(), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    const job = await writeJob(notAlpha.d, "/root", prepared);
    const err = await executeJob(notAlpha.d, { job, userRoot: "/root", baseUrl: "http://gw", apiKey: "k" }).catch((e) => e);
    expect(failureLabel(err)).toBe("响应无效");
    expect(String(err.message)).toContain("透明背景结果未包含透明像素");
    expect([...notAlpha.files.keys()].some((key) => key.endsWith("result.png"))).toBe(false);

    const jpeg = Uint8Array.from([0xff, 0xd8, 0xff, 0xe0, 0, 16, 0x4a, 0x46]);
    const wrongFormat = deps(respond);
    wrongFormat.d.imageCodec = alphaCodec(() => true);
    downloadAs(jpeg)(wrongFormat.d);
    const { job: prepared2 } = await prepare(wrongFormat.d, { board: seedreamBoard(), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    const err2 = await executeJob(wrongFormat.d, { job: await writeJob(wrongFormat.d, "/root", prepared2), userRoot: "/root", baseUrl: "http://gw", apiKey: "k" }).catch((e) => e);
    expect(String(err2.message)).toContain("透明背景结果必须为带透明通道的 PNG");
    expect([...wrongFormat.files.keys()].some((key) => key.endsWith("result.png"))).toBe(false);
  });

  it("5.5 原生透明文生图无需参考图即可准备、执行与重新生成；非 PNG 输出或带不透明参考图仍拦截", async () => {
    const t2i55 = (): Board => {
      const b = board(false);
      b.nodes = b.nodes.map((n) => (n.type === "task" ? { ...n, model: "doubao-seedream-5-5-261028", size_spec: { tier: "2K", ratio: "1:1", width: null, height: null }, transparent_background: true } : n));
      return b;
    };
    const native = deps(respond);
    native.d.imageCodec = alphaCodec(() => true);
    downloadAs(PNG)(native.d);
    const { job: prepared, board: b1 } = await prepare(native.d, { board: t2i55(), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    expect(prepared.plan.references).toEqual([]);
    const written = await writeJob(native.d, "/root", prepared);
    await executeJob(native.d, { job: written, userRoot: "/root", baseUrl: "http://gw", apiKey: "k" });
    const body = JSON.parse(native.requests[0].init.body!);
    expect(body).toMatchObject({ model: "doubao-seedream-5-5-261028", background: "transparent", output_format: "png" });
    expect(body).not.toHaveProperty("image");

    const { job: again } = await regen(native.d, { board: b1, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    expect(again.plan.transparentBackground).toBe(true);
    expect(again.plan.references).toEqual([]);

    // 重新生成遇到历史记录为 jpeg 输出时仍在提交准备阶段拦下
    const recordPath = `/root/${written.relDir}/task.json`;
    const tampered = JSON.parse(new TextDecoder().decode(native.files.get(recordPath)!));
    tampered.output_options = { output_format: "jpeg", response_format: "url", watermark: false };
    native.files.set(recordPath, new TextEncoder().encode(JSON.stringify(tampered)));
    await expect(prepareRegenerate(native.d, { board: b1, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" })).rejects.toThrow("透明背景输出必须为 PNG");

    // 能力表不支持透明背景的模型在提交准备阶段拦下
    tampered.model = "qwen-image-3.0-pro";
    delete tampered.output_options;
    native.files.set(recordPath, new TextEncoder().encode(JSON.stringify(tampered)));
    await expect(prepareRegenerate(native.d, { board: b1, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" })).rejects.toThrow("模型不支持透明背景");

    // 5.5 带参考图时进入图片编辑工作流（非 native），仍要求带透明通道的快照
    const edit55 = board(true);
    edit55.nodes = edit55.nodes.map((n) => (n.type === "task" ? { ...n, model: "doubao-seedream-5-5-261028", size_spec: { tier: "2K", ratio: "1:1", width: null, height: null }, transparent_background: true } : n));
    const opaqueEdit = deps(respond);
    opaqueEdit.d.imageCodec = alphaCodec(() => false);
    await expect(prepareJob(opaqueEdit.d, { board: edit55, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" })).rejects.toThrow("透明背景需要已确认带透明通道的参考图快照");
  });
});

describe("区域指示：提交链路", () => {
  const REGION = { rects: [[0.1, 0.1, 0.5, 0.5] as [number, number, number, number]], render: "highlight_overlay" as const };

  function regionBoard(): Board {
    const b = board(true);
    b.edges = b.edges.map((e) => (e.to[1] === "image:0" ? { ...e, region: REGION } : e));
    return b;
  }

  const withOverlay = (d: RunDeps, composed: Uint8Array) => {
    const calls: { bytes: Uint8Array; rects: unknown }[] = [];
    d.composeOverlay = async (image, rects) => {
      calls.push({ bytes: image, rects });
      return composed;
    };
    return calls;
  };

  it("叠加图紧随原图作参考图；task.json 记端口序号 + 矩形 + 渲染方式；固定句进发送文本与请求", async () => {
    const { d, files, requests } = deps(ok);
    const calls = withOverlay(d, PNG);
    const { job: prepared, board: b1 } = await prepare(d, { board: regionBoard(), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    expect(calls).toHaveLength(1);
    expect(calls[0].bytes).toEqual(PNG);
    expect(calls[0].rects).toEqual(REGION.rects);
    expect(prepared.input.text).toContain("图2 是图1 的标注版");

    const job = await writeJob(d, "/root", prepared);
    const dir = `/root/${job.relDir}`;
    const taskJson = JSON.parse(new TextDecoder().decode(files.get(`${dir}/task.json`)));
    expect(taskJson.references).toHaveLength(2);
    expect(taskJson.references[1]).toMatchObject({
      source: { kind: "overlay", of: 1 },
      region: { rects: REGION.rects, render: "highlight_overlay", source_port: 1 },
    });
    expect(taskJson.send_text).toContain(SINGLE_NOTE_ZH);
    expect(taskJson.send_text).toContain("紫色半透明高亮标出的是要修改的区域");

    await executeJob(d, { job, userRoot: "/root", baseUrl: "http://gw", apiKey: "k" });
    const body = JSON.parse(String(requests[0].init.body));
    expect(body.image).toHaveLength(2);
    expect(body.prompt).toContain("图2 是图1 的标注版");
    void b1;
  });

  it("重新生成：按 task.json 的 region 记录重建固定句，参考图原样重发", async () => {
    const { d, files } = deps(ok);
    withOverlay(d, PNG);
    const { job: first, board: b1 } = await prepare(d, { board: regionBoard(), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    await writeJob(d, "/root", first);
    d.now = () => new Date("2026-09-17T01:00:00Z");
    const { job: again } = await regen(d, { board: b1, table: BUILTIN_TABLE, tableSha256: "y", userRoot: "/root", taskNodeId: "t" });
    expect(again.plan.references[1]).toMatchObject({ source: { kind: "overlay", of: 1 }, region: { source_port: 1 } });
    expect(again.input.text).toContain("图2 是图1 的标注版");
    const job = await writeJob(d, "/root", again);
    expect(files.get(`/root/${job.relDir}/reference-2.png`)).toEqual(PNG);
  });

  /** 图1（带区域）+ 图2，提示词按用户序号引用图2。 */
  function twoImageBoard(): Board {
    const b = regionBoard();
    b.nodes = b.nodes.map((n) => (n.type === "prompt" ? { ...n, text: "把@图2的少女放入图1" } : n.type === "task" ? { ...n, image_ports: 2 } : n));
    b.nodes.push({ id: "r2", type: "reference", pos: [0, 400], size: [100, 100], extra: {}, path: "refs/cat.png", sha256: "a".repeat(64), display_name: "girl.png" });
    b.edges.push({ from: ["r2", "out"], to: ["t", "image:1"], source_layer: null, region: null, system: false, extra: {} });
    return b;
  }

  it("用户序号换算：task.json 存用户原文与换算后的发送文本，请求文本与之一致", async () => {
    const { d, files, requests } = deps(ok);
    withOverlay(d, PNG);
    const { job: prepared } = await prepare(d, { board: twoImageBoard(), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    expect(prepared.plan.references.map((r) => r.source.kind)).toEqual(["reference", "overlay", "reference"]);
    const job = await writeJob(d, "/root", prepared);
    const taskJson = JSON.parse(new TextDecoder().decode(files.get(`/root/${job.relDir}/task.json`)));
    expect(taskJson.prompt).toBe("把@图2的少女放入图1");
    expect(taskJson.send_text).toContain("本次提供 3 张参考图，按顺序为图1、图2、图3。\n把图3的少女放入图1\n图2 是图1 的标注版");

    await executeJob(d, { job, userRoot: "/root", baseUrl: "http://gw", apiKey: "k" });
    // 提交路径：task.json 的 send_text 与请求体里的提示文本是同一字符串。
    const body = JSON.parse(String(requests[0].init.body));
    expect(body.prompt).toBe(taskJson.send_text);
  });

  it("重新生成旧 task.json（按旧口径存的 send_text）：按 references[] 还原用户序号，发送文本与新规则一致", async () => {
    const { d, files, requests } = deps(ok);
    withOverlay(d, PNG);
    const { job: first, board: b1 } = await prepare(d, { board: twoImageBoard(), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    const written = await writeJob(d, "/root", first);
    const path = `/root/${written.relDir}/task.json`;
    const expected = JSON.parse(new TextDecoder().decode(files.get(path))).send_text;
    const old = JSON.parse(new TextDecoder().decode(files.get(path)));
    old.send_text = old.send_text.replace("图3的少女", "图2的少女");
    files.set(path, new TextEncoder().encode(JSON.stringify(old)));

    d.now = () => new Date("2026-09-17T01:00:00Z");
    const { job: again } = await regen(d, { board: b1, table: BUILTIN_TABLE, tableSha256: "y", userRoot: "/root", taskNodeId: "t" });
    expect(again.plan.send.text).toBe(expected);
    const job = await writeJob(d, "/root", again);
    await executeJob(d, { job, userRoot: "/root", baseUrl: "http://gw", apiKey: "k" });
    // 重新生成路径：新 task.json 的 send_text 与请求体里的提示文本是同一字符串。
    const regenerated = JSON.parse(new TextDecoder().decode(files.get(`/root/${job.relDir}/task.json`)));
    const body = JSON.parse(String(requests[0].init.body));
    expect(regenerated.send_text).toBe(expected);
    expect(body.prompt).toBe(regenerated.send_text);
  });

  it("有区域但没注入叠加合成能力：本地错误", async () => {
    const { d } = deps(ok);
    const err = await prepare(d, { board: regionBoard(), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" }).catch((e) => e);
    expect(failureLabel(err)).toBe("本地文件错误");
  });
});

describe("图层拆分：执行", () => {
  const multi = () => ({
    status: 200,
    body: JSON.stringify({
      metadata: {
        output: {
          choices: [
            {
              message: {
                content: [
                  { image: PNG_B64 },
                  { image: PNG_B64, z_index: 2, bounding_box: [0, 0, 10, 10] },
                  { image: PNG_B64, z_index: 1, bounding_box: [5, 5, 20, 20] },
                ],
              },
            },
          ],
        },
      },
    }),
  });

  it("拆分开关下多张返回：首张 result.png，其余按 z_index 落盘 layers/NN，结果节点记 layer_count 与 layers", async () => {
    const { d, files } = deps(multi);
    const b = board(false);
    (b.nodes[1] as TaskNode).layer_decomposition = true;
    const { job: prepared, board: b1 } = await prepare(d, { board: b, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    const job = await writeJob(d, "/root", prepared);
    const result = await executeJob(d, { job, userRoot: "/root", baseUrl: "http://gw", apiKey: "k" });
    const dir = `/root/${job.relDir}`;
    expect(files.get(`${dir}/result.png`)).toEqual(PNG);
    expect(files.get(`${dir}/layers/01.png`)).toEqual(PNG);
    expect(files.get(`${dir}/layers/02.png`)).toEqual(PNG);
    const b2 = addResultNode(b1, { ...result, id: "res" });
    const res = b2.nodes.find((n) => n.id === "res") as ResultNode;
    expect(res.layer_count).toBe(2);
    expect(res.record.layers).toEqual([
      { file: "layers/01.png", z_index: 1, bounding_box: [5, 5, 20, 20] },
      { file: "layers/02.png", z_index: 2, bounding_box: [0, 0, 10, 10] },
    ]);
  });

  it("图层分两批写入时第二批失败：明确本地文件错误，不留下完整结果文件", async () => {
    const { d, files } = deps(multi);
    const write = d.writeNewFile;
    d.writeNewFile = async (...args) => {
      if (String(args[0]).endsWith("layers/02.png")) throw new Error("写不进去");
      return write(...args);
    };
    const b = board(false);
    (b.nodes[1] as TaskNode).layer_decomposition = true;
    const { job: prepared } = await prepare(d, { board: b, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    const job = await writeJob(d, "/root", prepared);
    const err = await executeJob(d, { job, userRoot: "/root", baseUrl: "http://gw", apiKey: "k" }).catch((e) => e);
    expect(failureLabel(err)).toBe("本地文件错误");
    const dir = `/root/${job.relDir}`;
    expect(files.has(`${dir}/layers/01.png`)).toBe(true);
    expect(files.has(`${dir}/layers/02.png`)).toBe(false);
    expect(files.has(`${dir}/layers.json`)).toBe(false);
    expect(files.has(`${dir}/result.png`)).toBe(false);
  });

  it("拆分只返回一张：按普通结果处理，无图层", async () => {
    const { d, files } = deps(ok);
    const b = board(false);
    (b.nodes[1] as TaskNode).layer_decomposition = true;
    const { job: prepared, board: b1 } = await prepare(d, { board: b, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    const job = await writeJob(d, "/root", prepared);
    const result = await executeJob(d, { job, userRoot: "/root", baseUrl: "http://gw", apiKey: "k" });
    const b2 = addResultNode(b1, { ...result, id: "res" });
    expect((b2.nodes.find((n) => n.id === "res") as ResultNode).layer_count).toBe(0);
    expect([...files.keys()].some((k) => k.includes("layers/"))).toBe(false);
  });
});

describe("参考图快照按模型规则缩放 / 转码（#116）", () => {
  /** 缩放后的快照：PNG 签名 + 标记字节。 */
  const FITTED = Uint8Array.from([...PNG.slice(0, 8), 0xf1]);
  /** 假解码：源图 PNG 视作 4096×4096，其他（缩放后的快照、叠加图）视作 2048×2048。 */
  function withCodec(d: RunDeps, opts: { failDecode?: boolean } = {}) {
    const encoded: { width: number; height: number; format: string }[] = [];
    const decoded: Uint8Array[] = [];
    d.imageCodec = {
      decode: async (bytes) => {
        decoded.push(bytes);
        if (opts.failDecode) throw new Error("decode failed");
        const side = bytes.length === PNG.length ? 4096 : 2048;
        return {
          width: side,
          height: side,
          hasAlpha: () => false,
          encode: async (width, height, format) => {
            encoded.push({ width, height, format });
            return FITTED;
          },
          close: () => undefined,
        };
      },
    };
    return { encoded, decoded };
  }

  const readTaskJson = (files: Map<string, Uint8Array>, relDir: string) => JSON.parse(new TextDecoder().decode(files.get(`/root/${relDir}/task.json`)));

  it("qwen（4MP 上限）：快照缩到上限内，task.json 记 fitted；来源仍指向原文件", async () => {
    const { d, files, requests } = deps(ok);
    const { encoded } = withCodec(d);
    const { job: prepared } = await prepare(d, { board: board(true), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    expect(encoded).toEqual([{ width: 2048, height: 2048, format: "png" }]);
    const job = await writeJob(d, "/root", prepared);
    expect(files.get(`/root/${job.relDir}/reference-1.png`)).toEqual(FITTED);
    const ref = readTaskJson(files, job.relDir).references[0];
    expect(ref.source).toEqual({ kind: "reference", path: "refs/cat.png", sha256: "a".repeat(64) });
    expect(ref.fitted).toEqual({ from: { width: 4096, height: 4096, format: "png", bytes: PNG.length }, to: { width: 2048, height: 2048, format: "png", bytes: FITTED.length } });
    await executeJob(d, { job, userRoot: "/root", baseUrl: "http://gw", apiKey: "k" });
    expect(JSON.parse(String(requests[0].init.body)).image[0]).toContain(btoa(String.fromCharCode(...FITTED)));
  });

  it("同一张图接 seedream（36MP 上限）：不缩放、不重新编码，没有 fitted", async () => {
    const { d, files } = deps(ok);
    const { encoded } = withCodec(d);
    const b = board(true);
    b.nodes = b.nodes.map((n) => (n.type === "task" ? { ...n, model: "doubao-seedream-5-0-pro-260628" } : n));
    const job = await writeJob(d, "/root", (await prepare(d, { board: b, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" })).job);
    expect(encoded).toEqual([]);
    expect(files.get(`/root/${job.relDir}/reference-1.png`)).toEqual(PNG);
    expect(readTaskJson(files, job.relDir).references[0]).not.toHaveProperty("fitted");
  });

  it("带区域：叠加图由缩放后的参考图快照合成，两者尺寸一致", async () => {
    const { d } = deps(ok);
    withCodec(d);
    const calls: Uint8Array[] = [];
    d.composeOverlay = async (image) => {
      calls.push(image);
      return Uint8Array.from([...PNG.slice(0, 8), 0xaa]);
    };
    const b = board(true);
    b.edges = b.edges.map((e) => (e.to[1] === "image:0" ? { ...e, region: { rects: [[0.1, 0.1, 0.5, 0.5]], render: "highlight_overlay" } } : e));
    const { job } = await prepare(d, { board: b, table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    expect(calls).toEqual([FITTED]);
    expect(job.plan.references[0].fitted?.to).toMatchObject({ width: 2048, height: 2048 });
    // 叠加图本身已合规（2048×2048、PNG、体积小），不再处理。
    expect(job.plan.references[1]).not.toHaveProperty("fitted");
  });

  it("解码失败：退回原图原样发送，提交不报错", async () => {
    const { d } = deps(ok);
    withCodec(d, { failDecode: true });
    const { job } = await prepare(d, { board: board(true), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    expect(job.plan.references[0].bytes).toEqual(PNG);
    expect(job.plan.references[0]).not.toHaveProperty("fitted");
  });

  it("重新生成：直接用已处理的快照，不再解码；本次没处理，不带 fitted", async () => {
    const { d, files } = deps(ok);
    const { decoded } = withCodec(d);
    const { job: prepared, board: b1 } = await prepare(d, { board: board(true), table: BUILTIN_TABLE, tableSha256: "x", userRoot: "/root", taskNodeId: "t" });
    const first = await writeJob(d, "/root", prepared);
    decoded.length = 0;
    d.now = () => new Date("2026-09-17T01:00:00Z");
    const job = await writeJob(d, "/root", (await regen(d, { board: b1, table: BUILTIN_TABLE, tableSha256: "y", userRoot: "/root", taskNodeId: "t" })).job);
    expect(decoded).toEqual([]);
    expect(files.get(`/root/${job.relDir}/reference-1.png`)).toEqual(FITTED);
    expect(readTaskJson(files, first.relDir).references[0]).toHaveProperty("fitted");
    expect(readTaskJson(files, job.relDir).references[0]).not.toHaveProperty("fitted");
  });
});
