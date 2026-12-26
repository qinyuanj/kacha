import { describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type TaskNode } from "./board";
import { BUILTIN_TABLE } from "./capabilities";
import { createRunner, type RunTarget } from "./runner";
import type { RunDeps } from "./run";
import { PNG_1X1 } from "./testing/png";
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
  const text = JSON.stringify({ data: [{ b64_json: Buffer.from(PNG_1X1).toString("base64") }] });
  return { status: 200, headers: { get: () => null }, text: async () => text, arrayBuffer: async () => PNG_1X1.slice().buffer as ArrayBuffer };
}

function makeHarness(initial: Board, targetOverrides: Partial<RunTarget> = {}) {
  let board = initial;
  const files = new Map<string, Uint8Array>();
  const calls: { url: string; init: Parameters<RunDeps["fetch"]>[1] }[] = [];
  const deps: RunDeps = {
    readFile: async (p) => { const b = files.get(p); if (!b) throw new Error("missing"); return b; },
    writeNewFile: async (p, b) => { files.set(p, b); },
    fetch: async (url, init) => { calls.push({ url, init }); return response(); },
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
  const target: RunTarget = {
    boardKey: "b1", boardFile: "a.ugcboard.json", table: BUILTIN_TABLE, userRoot: "/root",
    baseUrl: "https://legacy.invalid", apiKey: "legacy-key",
    sources: [
      { prefix: "lzxsvn", base_url: "https://team.example/v1", protocol: "openai-compatible" },
      { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" },
    ],
    sourceKeys: { lzxsvn: true, openai: true },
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
    expect(openai.init.source).toEqual({ prefix: "openai", baseUrl: "https://api.openai.com/v1" });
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
    const h = makeHarness(boardWith([OPENAI]));
    await h.runner.submit(h.target, h.board(), ["t1"], { t1: 1 });
    h.target.sources![1].base_url = "https://changed.invalid/v1";
    await vi.waitFor(() => expect(h.calls).toHaveLength(1), { timeout: 2000 });
    expect(h.calls[0].url).toBe("https://api.openai.com/v1/images/generations");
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

  it("来源尚未发现且未报错时不由发现结果阻塞，未上架模型仍单独标记且标签保留来源", () => {
    const pending = taskView(board, BUILTIN_TABLE, "t1", facts(sourcesState({ discovery: { source: "none" } })))!;
    expect(pending.reasons.filter((r) => r.kind.startsWith("source"))).toEqual([]);
    expect(pending.model.state).toBe("ok");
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
});
