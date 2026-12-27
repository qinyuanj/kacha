import { describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type TaskNode } from "./board";
import { BUILTIN_TABLE } from "./capabilities";
import { createRunner, type RunTarget } from "./runner";
import type { RunDeps } from "./run";
import { PNG_1X1_OPAQUE, realTestImageCodec } from "./testing/imageFixtures";
import { taskFilePath } from "./taskDir";
import { taskView, type TaskFacts } from "./taskView";
import type { SourceState } from "./settings";

const OPENAI = "openai/gpt-image-2.6-sunburst";
const TEAM = "lzxsvn/gpt-image-2.6-sunburst";

function boardWith(models: string[]): Board {
  return {
    ...newBoard("多来源"),
    nodes: [
      { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "猫" },
      ...models.map((model, i): TaskNode => ({
        id: `t${i + 1}`, type: "task", model, pos: [300, i * 280], size: [280, 260], extra: {},
        size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: 0,
        layer_decomposition: false, transparent_background: false, last_submitted: null,
      })),
    ],
    edges: models.map((_, i) => ({ from: ["p1", "out"] as [string, string], to: [`t${i + 1}`, "positive"] as [string, string], source_layer: null, region: null, system: false, extra: {} })),
  };
}

function response(): Awaited<ReturnType<RunDeps["fetch"]>> {
  const text = JSON.stringify({ data: [{ b64_json: Buffer.from(PNG_1X1_OPAQUE).toString("base64") }] });
  return { status: 200, headers: { get: () => null }, text: async () => text, arrayBuffer: async () => PNG_1X1_OPAQUE.slice().buffer as ArrayBuffer };
}

function sourceStatesFor(
  sources: NonNullable<RunTarget["sources"]>,
  keys: NonNullable<RunTarget["sourceKeys"]>,
  ids: string[] = ["gpt-image-2.6-sunburst"],
): Record<string, SourceState> {
  return Object.fromEntries(sources.map((source) => [source.prefix, {
    source: { ...source },
    keyConfigured: keys[source.prefix] === true,
    discovery: { source: "live" as const, ids: [...ids], fetchedAt: "2026-12-26T00:00:00Z" },
  }]));
}

function makeHarness(initial: Board, targetOverrides: Partial<RunTarget> = {}) {
  let board = initial;
  const files = new Map<string, Uint8Array>();
  const calls: { url: string; init: Parameters<RunDeps["fetch"]>[1] }[] = [];
  const deps: RunDeps = {
    readFile: async (p) => { const b = files.get(p); if (!b) throw new Error("missing"); return b; },
    writeNewFile: async (p, b) => { files.set(p, b); },
    fetch: async (url, init) => { calls.push({ url, init }); return response(); },
    imageCodec: realTestImageCodec,
    now: () => new Date("2026-12-26T00:00:00Z"),
    schedule: () => () => undefined,
  };
  const runner = createRunner({
    deps,
    apply: (_key, change) => {
      if (change.kind === "submitted") board = { ...board, nodes: board.nodes.map((n) => n.id === change.taskId ? { ...n, last_submitted: change.lastSubmitted } : n) };
      if (change.kind === "runResult") board = { ...board, nodes: [...board.nodes, { id: `r-${change.result.taskId}`, type: "result", pos: [600, 0], size: [200, 200], extra: {}, task_id: change.result.submittedTaskId, file: change.result.file, path: change.result.path, layer_count: 0, record: change.result.record }] };
    },
    log: vi.fn(),
    concurrency: 2,
  });
  const sources: NonNullable<RunTarget["sources"]> = targetOverrides.sources ?? [
    { prefix: "lzxsvn", base_url: "https://team.example/v1", protocol: "openai-compatible" },
    { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" },
  ];
  const sourceKeys = targetOverrides.sourceKeys ?? { lzxsvn: true, openai: true };
  const target: RunTarget = {
    boardKey: "b1", boardFile: "a.ugcboard.json", table: BUILTIN_TABLE, userRoot: "/root",
    baseUrl: "https://legacy.invalid", apiKey: "legacy-key",
    sources, sourceKeys,
    sourceStates: sourceStatesFor(sources, sourceKeys),
    ...targetOverrides,
  };
  return { runner, deps, target, board: () => board, files, calls };
}

describe("多来源每个任务独立路由", () => {
  it("同一批次按 plan.model 路由各自来源，/v1 不重复；托管凭据不带 Authorization；任务/结果保真且请求体为裸 ID", async () => {
    const h = makeHarness(boardWith([OPENAI, TEAM]));
    expect(await h.runner.submit(h.target, h.board(), ["t1", "t2"], { t1: 1, t2: 1 })).toEqual([]);
    await vi.waitFor(() => expect(h.calls).toHaveLength(2), { timeout: 2000 });
    const openai = h.calls.find((c) => c.init.source?.prefix === "openai")!;
    const team = h.calls.find((c) => c.init.source?.prefix === "lzxsvn")!;
    expect(openai.url).toBe("https://api.openai.com/v1/images/generations");
    expect(team.url).toBe("https://team.example/v1/images/generations");
    expect(openai.init.headers.Authorization).toBeUndefined();
    expect(team.init.headers.Authorization).toBeUndefined();
    expect(openai.init.source).toEqual({
      prefix: "openai",
      baseUrl: "https://api.openai.com/v1",
      expectedBaseUrl: "https://api.openai.com/v1",
    });
    expect(JSON.parse(openai.init.body!).model).toBe("gpt-image-2.6-sunburst");
    expect(JSON.parse(team.init.body!).model).toBe("gpt-image-2.6-sunburst");
    const results = h.board().nodes.filter((n) => n.type === "result");
    expect(results).toHaveLength(2);
    expect(new Set(results.flatMap((r) => r.type === "result" ? [r.record.model] : []))).toEqual(new Set([OPENAI, TEAM]));
    for (const r of results) if (r.type === "result") {
      const record = JSON.parse(new TextDecoder().decode(h.files.get(taskFilePath("/root", r.task_id, "task.json")!)!));
      expect(record.model).toBe(r.record.model);
    }
  });

  it("提交时冻结来源配置：排队后改 base_url 不影响正在排队的任务", async () => {
    const h = makeHarness(boardWith([OPENAI]), { sourceCredentials: { lzxsvn: "rev-team-1", openai: "rev-openai-1" } });
    await h.runner.submit(h.target, h.board(), ["t1"], { t1: 1 });
    h.target.sources![1].base_url = "https://changed.invalid/v1";
    h.target.sourceCredentials!.openai = "rev-openai-2";
    await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 2000 });
    expect(h.calls[0].url).toBe("https://api.openai.com/v1/images/generations");
    expect(h.calls[0].init.source).toEqual({
      prefix: "openai",
      baseUrl: "https://api.openai.com/v1",
      expectedBaseUrl: "https://api.openai.com/v1",
      expectedCredentialRevision: "rev-openai-1",
    });
  });

  it("来源缺失或未配密钥明确失败，绝不落到 legacy/团队网关", async () => {
    for (const [sources, keys] of [
      [[{ prefix: "lzxsvn", base_url: "https://team.example/v1", protocol: "openai-compatible" as const }], { lzxsvn: true }],
      [[{ prefix: "lzxsvn", base_url: "https://team.example/v1", protocol: "openai-compatible" as const }, { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" as const }], { lzxsvn: true, openai: false }],
    ] as const) {
      const h = makeHarness(boardWith([OPENAI]), { sources: [...sources], sourceKeys: { ...keys } });
      await h.runner.submit(h.target, h.board(), ["t1"], { t1: 1 });
      await vi.waitFor(() => expect(h.runner.getSnapshot().activity.busy).toBe(false), { timeout: 2000 });
      expect(h.calls).toHaveLength(0);
      expect(h.runner.getSnapshot().board("b1").nodes.get("t1")?.copies[0].status).toMatchObject({ kind: "failed", label: "未配置网关" });
    }
  });

  it("重新生成继承旧 task.json 的来源，即使节点现在选了别的来源", async () => {
    const h = makeHarness(boardWith([OPENAI]));
    await h.runner.submit(h.target, h.board(), ["t1"], { t1: 1 });
    await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 2000 });
    await vi.waitFor(() => expect(h.runner.getSnapshot().activity.busy).toBe(false), { timeout: 2000 });
    const changed: Board = { ...h.board(), nodes: h.board().nodes.map((n) => n.id === "t1" ? { ...n, model: TEAM } : n) };
    expect(await h.runner.regenerate(h.target, changed, "t1")).toBeNull();
    await vi.waitFor(() => expect(h.calls).toHaveLength(2), { timeout: 2000 });
    expect(h.calls[1].init.source?.prefix).toBe("openai");
    expect(h.calls[1].url).toBe("https://api.openai.com/v1/images/generations");
  });
});

describe("付费提交统一核验当前来源、同址缓存及协议", () => {
  it("首次刷新未返回且无同址缓存：首次运行不发付费请求、不写任务目录", async () => {
    const h = makeHarness(boardWith([OPENAI]), { sourceStates: { openai: { source: { prefix: "openai", base_url: "https://openai.example/v1", protocol: "openai-compatible" }, keyConfigured: true, discovery: { source: "none" } } } });
    h.target.sources![1].base_url = "https://openai.example/v1";
    const problems = await h.runner.submit(h.target, h.board(), ["t1"], { t1: 1 });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("尚未取得模型列表");
    expect(h.calls).toEqual([]);
    expect(h.files.size).toBe(0);
    expect(h.runner.getSnapshot().board("b1").nodes.get("t1")?.copies[0].status).toMatchObject({ kind: "failed", label: "未配置网关" });
  });

  it("同来源同地址的缓存命中允许提交；快照地址与冻结来源不一致仍阻断", async () => {
    const cached = makeHarness(boardWith([OPENAI]));
    cached.target.sourceStates!.openai.discovery = { source: "cached", ids: ["gpt-image-2.6-sunburst"], fetchedAt: "2026-12-26T00:00:00Z" };
    expect(await cached.runner.submit(cached.target, cached.board(), ["t1"], { t1: 1 })).toEqual([]);
    await vi.waitFor(() => expect(cached.calls).toHaveLength(1), { timeout: 2000 });

    const stale = makeHarness(boardWith([OPENAI]));
    stale.target.sourceStates!.openai.source.base_url = "https://old-openai.example/v1";
    const problems = await stale.runner.submit(stale.target, stale.board(), ["t1"], { t1: 1 });
    expect(problems[0]).toContain("与当前来源地址不匹配");
    expect(stale.calls).toEqual([]);
    expect(stale.files.size).toBe(0);
  });

  it("来源最新清单不再提供模型：重新生成与生成变体都以历史 task.json 的模型和来源核验并阻断", async () => {
    const h = makeHarness(boardWith([OPENAI]));
    expect(await h.runner.submit(h.target, h.board(), ["t1"], { t1: 1 })).toEqual([]);
    await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 2000 });
    await vi.waitFor(() => expect(h.board().nodes.some((n) => n.type === "result")).toBe(true), { timeout: 2000 });
    const result = h.board().nodes.find((n) => n.type === "result")!;
    const originalFiles = h.files.size;
    // 设置页已刷新为最新发现结果：模型下架，但节点和历史记录仍保留旧值。
    h.target.sourceStates!.openai.discovery = { source: "live", ids: ["gpt-image-2.6-flare"], fetchedAt: "2026-12-26T01:00:00Z" };
    expect(await h.runner.regenerate(h.target, h.board(), "t1")).toContain("openai 未提供模型 GPT Image 2.6 Sunburst");
    expect(await h.runner.regenerate(h.target, h.board(), "t1", { kind: "variant", fromTaskId: result.type === "result" ? result.task_id : "" })).toContain("openai 未提供模型 GPT Image 2.6 Sunburst");
    expect(h.calls).toHaveLength(1);
    expect(h.files.size).toBe(originalFiles);
    expect(h.board().nodes.filter((n) => n.type === "result")).toHaveLength(1);
  });

  it("来源协议不再承载历史任务的请求形态时重新生成同样阻断", async () => {
    const h = makeHarness(boardWith([OPENAI]));
    expect(await h.runner.submit(h.target, h.board(), ["t1"], { t1: 1 })).toEqual([]);
    await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 2000 });
    await vi.waitFor(() => expect(h.board().nodes.some((n) => n.type === "result")).toBe(true), { timeout: 2000 });
    const originalFiles = h.files.size;
    h.target.sources![1].protocol = "other" as never;
    h.target.sourceStates!.openai.source.protocol = "other" as never;
    const problem = await h.runner.regenerate(h.target, h.board(), "t1");
    expect(problem).toContain("协议不支持该模型请求形态");
    expect(h.calls).toHaveLength(1);
    expect(h.files.size).toBe(originalFiles);
  });

  it("停用来源后已有任务保留模型标识并标红，重新生成、变体与新任务均不写目录不发付费请求也不换源", async () => {
    const h = makeHarness(boardWith([OPENAI]));
    expect(await h.runner.submit(h.target, h.board(), ["t1"], { t1: 1 })).toEqual([]);
    await vi.waitFor(() => expect(h.board().nodes.some((n) => n.type === "result")).toBe(true), { timeout: 2000 });
    const result = h.board().nodes.find((n) => n.type === "result")!;
    const originalFiles = h.files.size;
    h.target.sources![1].enabled = false;
    h.target.sourceStates!.openai.source.enabled = false;
    const existingTask = h.board().nodes.find((node) => node.id === "t1");
    expect(existingTask?.type === "task" ? existingTask.model : null).toBe(OPENAI);
    expect(await h.runner.submit(h.target, boardWith([OPENAI]), ["t1"], { t1: 1 })).toEqual([expect.stringContaining("已停用")]);
    expect(await h.runner.regenerate(h.target, h.board(), "t1")).toContain("已停用");
    expect(await h.runner.regenerate(h.target, h.board(), "t1", { kind: "variant", fromTaskId: result.type === "result" ? result.task_id : "" })).toContain("已停用");
    expect(h.calls).toHaveLength(1);
    expect(h.files.size).toBe(originalFiles);
    expect(h.board().nodes.filter((n) => n.type === "result")).toHaveLength(1);
  });

  it("提交后立即停用来源不改变已冻结的排队目标，仍按原提交来源完成", async () => {
    const h = makeHarness(boardWith([OPENAI]));
    expect(await h.runner.submit(h.target, h.board(), ["t1"], { t1: 1 })).toEqual([]);
    h.target.sources![1].enabled = false;
    h.target.sourceStates!.openai.source.enabled = false;
    await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 2000 });
    expect(h.calls[0].init.source?.prefix).toBe("openai");
    expect(h.calls[0].url).toBe("https://api.openai.com/v1/images/generations");
  });

  it("参考图探测延迟期间停用来源不改变已冻结提交，仍按原来源完成", async () => {
    const base = boardWith([OPENAI]);
    const board: Board = {
      ...base,
      nodes: [
        ...base.nodes.map((node) => node.id === "t1" && node.type === "task" ? { ...node, image_ports: 1 } : node),
        { id: "ref1", type: "reference", pos: [0, 300], size: [120, 120], extra: {}, path: "ref.png", sha256: "ref-sha", display_name: "ref.png" },
      ],
      edges: [...base.edges, { from: ["ref1", "out"], to: ["t1", "image:0"], source_layer: null, region: null, system: false, extra: {} }],
    };
    const h = makeHarness(board);
    h.files.set("/root/ref.png", PNG_1X1_OPAQUE);
    let captured = false;
    let signalStarted!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { signalStarted = resolve; });
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const readFile = h.deps.readFile;
    h.deps.readFile = async (path) => {
      if (!captured && path.endsWith("/ref.png")) {
        captured = true;
        signalStarted();
        await gate;
      }
      return readFile(path);
    };
    const pending = h.runner.submit(h.target, h.board(), ["t1"], { t1: 1 });
    await started;
    // submit 入口已冻结来源，此时停用现场设置不会改写已冻结目标。
    h.target.sources![1].enabled = false;
    h.target.sourceStates!.openai.source.enabled = false;
    release();
    expect(await pending).toEqual([]);
    await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 2000 });
    expect(h.calls[0].init.source?.prefix).toBe("openai");
  });

  it("来源从有缓存退回到无发现且无缓存：重新生成与生成变体同样在付费前阻断", async () => {
    const h = makeHarness(boardWith([OPENAI]));
    expect(await h.runner.submit(h.target, h.board(), ["t1"], { t1: 1 })).toEqual([]);
    await vi.waitFor(() => expect(h.board().nodes.some((n) => n.type === "result")).toBe(true), { timeout: 2000 });
    const result = h.board().nodes.find((n) => n.type === "result")!;
    const originalFiles = h.files.size;
    h.target.sourceStates!.openai.discovery = { source: "none" };
    expect(await h.runner.regenerate(h.target, h.board(), "t1")).toContain("尚未取得模型列表");
    expect(await h.runner.regenerate(h.target, h.board(), "t1", { kind: "variant", fromTaskId: result.type === "result" ? result.task_id : "" })).toContain("尚未取得模型列表");
    expect(h.calls).toHaveLength(1);
    expect(h.files.size).toBe(originalFiles);
    expect(h.board().nodes.filter((n) => n.type === "result")).toHaveLength(1);
  });

  it("ADR 0005：模型仍可被发现但已下架（tier=null）时，首次运行、重新生成与生成变体均拒绝写任务目录及发请求", async () => {
    const h = makeHarness(boardWith([OPENAI]));
    expect(await h.runner.submit(h.target, h.board(), ["t1"], { t1: 1 })).toEqual([]);
    await vi.waitFor(() => expect(h.board().nodes.some((n) => n.type === "result")).toBe(true), { timeout: 2000 });
    const result = h.board().nodes.find((n) => n.type === "result")!;
    const originalFiles = h.files.size;

    const unshelvedTable = {
      ...BUILTIN_TABLE,
      models: BUILTIN_TABLE.models.map((m) => (m.model_id === "gpt-image-2.6-sunburst" ? { ...m, tier: null } : m)),
    };
    const unshelvedTarget: RunTarget = { ...h.target, table: unshelvedTable };

    // 1) 首次提交被拦，不写新任务目录、不发请求
    const submitProblems = await h.runner.submit(unshelvedTarget, h.board(), ["t1"], { t1: 1 });
    expect(submitProblems).toHaveLength(1);
    expect(submitProblems[0]).toContain("未上架");
    expect(h.calls).toHaveLength(1);
    expect(h.files.size).toBe(originalFiles);

    // 2) 重新生成被拦，不写新任务目录、不发请求
    const regenProblem = await h.runner.regenerate(unshelvedTarget, h.board(), "t1");
    expect(regenProblem).toContain("未上架");
    expect(h.calls).toHaveLength(1);
    expect(h.files.size).toBe(originalFiles);

    // 3) 生成变体被拦，不写新任务目录、不发请求
    const variantProblem = await h.runner.regenerate(unshelvedTarget, h.board(), "t1", {
      kind: "variant",
      fromTaskId: result.type === "result" ? result.task_id : "",
    });
    expect(variantProblem).toContain("未上架");
    expect(h.calls).toHaveLength(1);
    expect(h.files.size).toBe(originalFiles);
  });

  it("合法前缀 constructor 缺失时只读自有键：不把 Object.prototype.constructor 当已配置来源", async () => {
    const ctorModel = "constructor/gpt-image-2.6-sunburst";
    const ctorBoard = boardWith([ctorModel]);
    const view = taskView(ctorBoard, BUILTIN_TABLE, "t1", facts(sourcesState()))!;
    expect(view.reasons.some((r) => r.kind === "sourceMissing" && r.text.includes("constructor"))).toBe(true);
    expect(view.model).toEqual({ state: "notFromGateway", label: "GPT Image 2.6 Sunburst · constructor（来源不可用）" });

    const h = makeHarness(ctorBoard);
    const problems = await h.runner.submit(h.target, h.board(), ["t1"], { t1: 1 });
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("模型来源 constructor 已不存在");
    expect(h.calls).toEqual([]);
    expect(h.files.size).toBe(0);
  });
});

function sourcesState(overrides: Partial<SourceState> = {}): Record<string, SourceState> {
  return { openai: { source: { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" }, keyConfigured: true, discovery: { source: "live", ids: ["gpt-image-2.6-sunburst"], fetchedAt: "2026-12-26T00:00:00Z" }, ...overrides } };
}

function facts(sources: Record<string, SourceState>): TaskFacts {
  return { missingNodes: new Set(), alphaByNode: new Map(), discovery: { source: "none" }, concurrency: 4, sources };
}

describe("TaskView 按任务来源给原因与显示来源", () => {
  const board = boardWith([OPENAI]);
  it("已配置已发现时正常，标签标明来源（不改变能力表 ID）", () => {
    const v = taskView(board, BUILTIN_TABLE, "t1", facts(sourcesState()))!;
    expect(v.reasons).toEqual([]);
    expect(v.model).toEqual({ state: "ok", label: "GPT Image 2.6 Sunburst · openai" });
  });

  it.each([
    ["未配置密钥", sourcesState({ keyConfigured: false }), "sourceKeyMissing", "openai 未配置 API 密钥"],
    ["未发现", sourcesState({ discovery: { source: "live", ids: [], fetchedAt: "x" } }), "sourceModelMissing", "openai 未提供模型"],
    ["发现失败", sourcesState({ discovery: { source: "none", failed: true } }), "sourceDiscoveryFailed", "来源 openai 模型发现失败"],
    ["协议不兼容", sourcesState({ source: { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "other" as never } }), "sourceProtocolIncompatible", "来源 openai 的协议不支持该模型请求形态"],
  ] as const)("%s 明确标红而不换源", (_name, states, kind, text) => {
    const v = taskView(board, BUILTIN_TABLE, "t1", facts(states))!;
    expect(v.reasons.some((r) => r.kind === kind && r.text.includes(text))).toBe(true);
    expect(v.model.state).not.toBe("ok");
    expect(v.model.label).toContain("openai");
  });

  it("来源已被删除明确报告，不回退旧 discovery 放行", () => {
    const v = taskView(board, BUILTIN_TABLE, "t1", facts({}))!;
    expect(v.reasons.some((r) => r.kind === "sourceMissing" && r.text.includes("openai"))).toBe(true);
    expect(v.model.state).not.toBe("ok");
  });

  it("无发现且无缓存时来源尚未就绪并阻断；未上架模型仍单独标记且标签保留来源", () => {
    const pending = taskView(board, BUILTIN_TABLE, "t1", facts(sourcesState({ discovery: { source: "none" } })))!;
    expect(pending.reasons).toContainEqual({ kind: "sourceDiscoveryPending", category: "error", text: "来源 openai 尚未取得模型列表" });
    expect(pending.model).toEqual({ state: "notFromGateway", label: "GPT Image 2.6 Sunburst · openai（模型列表尚未就绪）" });
    const unshelvedTable = { ...BUILTIN_TABLE, models: BUILTIN_TABLE.models.map((m) => m.model_id === "gpt-image-2.6-sunburst" ? { ...m, tier: null } : m) };
    const unshelved = taskView(board, unshelvedTable, "t1", facts(sourcesState()))!;
    expect(unshelved.reasons.some((r) => r.kind === "modelUnshelved" && r.text.includes("未上架"))).toBe(true);
    expect(unshelved.model).toEqual({ state: "unshelved", label: "GPT Image 2.6 Sunburst · openai（未上架）" });
  });

  it("有 sources 时裸旧模型 ID 归 lzxsvn 来源检查；没有 sources 保持旧单来源 discovery 路径", () => {
    const legacyBoard = boardWith(["gpt-image-2.6-sunburst"]);
    const lzxState = sourcesState({ keyConfigured: false, source: { prefix: "lzxsvn", base_url: "https://team.example/v1", protocol: "openai-compatible" } }).openai;
    const check = taskView(legacyBoard, BUILTIN_TABLE, "t1", facts({ lzxsvn: lzxState }))!;
    expect(check.reasons.some((r) => r.kind === "sourceKeyMissing" && r.text.includes("lzxsvn 未配置 API 密钥"))).toBe(true);
    expect(check.model).toEqual({ state: "notFromGateway", label: "GPT Image 2.6 Sunburst · lzxsvn（未配置密钥）" });

    const oldPath = taskView(legacyBoard, BUILTIN_TABLE, "t1", { missingNodes: new Set(), alphaByNode: new Map(), concurrency: 4, discovery: { source: "live", ids: [], fetchedAt: "x" } })!;
    expect(oldPath.reasons.some((r) => r.kind === "modelNotFromGateway")).toBe(true);
    expect(oldPath.reasons.some((r) => r.kind.startsWith("source"))).toBe(false);
    expect(oldPath.model).toEqual({ state: "notFromGateway", label: "GPT Image 2.6 Sunburst（网关未提供）" });
  });

  it.each(["Bad/gpt-image-2.6-sunburst", "openai/", "/gpt-image-2.6-sunburst", ""])("不可解析的已存模型标识 %j 只标为未知/无效，不使任务视图抛错", (modelId) => {
    const broken = boardWith([modelId]);
    expect(() => taskView(broken, BUILTIN_TABLE, "t1", facts(sourcesState()))).not.toThrow();
    const view = taskView(broken, BUILTIN_TABLE, "t1", facts(sourcesState()))!;
    expect(view.model).toEqual({ state: "unknown", label: `${modelId || "（空模型标识）"}（模型标识无效）` });
    expect(view.reasons.some((r) => r.kind === "modelUnknown")).toBe(true);
  });
});
