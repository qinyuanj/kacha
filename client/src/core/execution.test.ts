import { describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type TaskNode } from "./board";
import { BUILTIN_TABLE, findModel, inputImageRuleOf } from "./capabilities";
import { inputImageAdvice, planFit } from "./fitImage";
import { categoryForStatus, defaultOutputOptions, effectiveOutputOptions, GatewayError, isLayerSize, LAYER_SIZES, outputOptions } from "./gateway";
import { applyHighlightOverlay, denormalizeRect, REGION_COLORS } from "./overlay";
import { effectiveRegionRender, expandImageEdges, setEdgeRegion } from "./region";
import { executeJob, failureLabel, prepareJob } from "./run";
import { createRunner, nodeStatus, nodeSummary } from "./runner";
import { planSend } from "./sendPlan";
import { activePromptToggles, recordParamsSummary, taskParamsSummary } from "./sendSummary";
import { DEFAULT_SETTINGS, discoveryFromCache, isPlainHttp, normalizeBaseUrl, parseModelsCache, parseSettings, serializeSettings, settingsFromForm, validateBaseUrl } from "./settings";
import { buildConfirmItems, collectRunFacts, copiesByNode, isDirty, regenerateDispatch, runDispatch, runScope, snapshotOf } from "./submission";
import { newTaskId, parseLayersFile, readSubmission, saveResult, sniffImage, taskDirOfTaskId, writeSubmission } from "./taskDir";
import { requestPreviewOf, submissionBlockers, taskView } from "./taskView";
import { PNG_1X1 } from "./testing/png";

const MODEL = "qwen-image-3.0-pro";
const DISCOVERY = { source: "live" as const, ids: [MODEL], fetchedAt: "2026-01-01T00:00:00Z" };

function simpleBoard(): Board {
  return {
    ...newBoard("执行"),
    nodes: [
      { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "一只橘猫" },
      { id: "t1", type: "task", pos: [300, 0], size: [240, 240], extra: {}, model: MODEL, size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: 0, layer_decomposition: false, transparent_background: false, last_submitted: null },
    ],
    edges: [{ from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} }],
  };
}

describe("任务执行、网关、提交、运行器与设置契约", () => {
  it("taskDir / fitImage / overlay / region / gateway 工具", async () => {
    const id = newTaskId(new Date("2026-01-01T00:00:00Z"));
    expect(taskDirOfTaskId(id)).toBe(`2026-01-01/${id}`);
    expect(sniffImage(PNG_1X1)?.ext).toBe("png");
    const files = new Map<string, Uint8Array>();
    const tfs = {
      readFile: async (p: string) => { const v = files.get(p); if (!v) throw new Error("ENOENT"); return v; },
      writeNewFile: async (p: string, b: Uint8Array) => { files.set(p, b); },
    };
    const m = findModel(BUILTIN_TABLE, MODEL)!;
    const send = planSend(m, [], "cat", "", {});
    const written = await writeSubmission(tfs, "/root", {
      taskId: id, submittedAt: new Date("2026-01-01T00:00:00Z"), model: MODEL, prompt: "cat", negativePrompt: "", send,
      sizeSpec: { tier: "1K", ratio: "1:1", width: null, height: null }, size: { width: 1024, height: 1024 },
      references: [], capabilityVersion: 1, capabilityDigest: "d", boardFile: "a.ugcboard.json", taskNodeId: "t1",
      layerDecomposition: false, transparentBackground: false,
    } as never);
    expect((await readSubmission(tfs, "/root", id))?.record.task_id).toBe(id);
    expect((await saveResult(tfs, "/root", written.relDir, PNG_1X1)).file).toBe("result.png");
    expect(parseLayersFile(new TextEncoder().encode('{"format_version":1,"layers":[]}'))).toEqual({ layers: [] });

    const rule = inputImageRuleOf(m, "image_edit")!;
    expect(planFit({ width: 8000, height: 6000, hasAlpha: false, bytes: 100, format: "png" }, rule)?.width).toBeLessThan(8000);
    expect(inputImageAdvice({ width: 8000, height: 6000, has_alpha: false, bytes: 100, format: "png" }, rule).notes.length).toBeGreaterThan(0);
    expect(denormalizeRect([0, 0, 1, 1], 100, 100)).toEqual([0, 0, 100, 100]);
    const px = applyHighlightOverlay(new Uint8Array(4 * 4 * 4), 4, 4, [[0, 0, 1, 1]]);
    expect(px[0]).toBeGreaterThan(0);
    expect(REGION_COLORS.length).toBeGreaterThan(0);

    const b = simpleBoard();
    expect(effectiveRegionRender(m)).toBeTruthy();
    expect(expandImageEdges(b.edges, m)).toHaveLength(1);
    expect(setEdgeRegion(b, { from: ["p1", "out"], to: ["t1", "positive"] }, null).edges).toHaveLength(1);
    expect(categoryForStatus(401)).toBe("auth");
    expect(categoryForStatus(429)).toBe("rate_limited");
    expect(new GatewayError("network", "err").category).toBe("network");
    expect(isLayerSize(LAYER_SIZES[0])).toBe(true);
    expect(isLayerSize("nope")).toBe(false);
    expect(outputOptions(defaultOutputOptions(m))).toBeDefined();
    expect(effectiveOutputOptions(m, undefined)).toBeDefined();
  });

  it("taskView / sendPlan / sendSummary / submission", async () => {
    const b = simpleBoard();
    const m = findModel(BUILTIN_TABLE, MODEL)!;
    expect(submissionBlockers(b, BUILTIN_TABLE, "t1")).toEqual([]);
    expect(taskView(b, BUILTIN_TABLE, "t1", { discovery: DISCOVERY, missingNodes: new Set(), alphaByNode: new Map(), concurrency: 3 })?.reasons).toEqual([]);
    expect(planSend(m, [], "一只橘猫", "", {}).text).toContain("橘猫");
    expect(requestPreviewOf(b, BUILTIN_TABLE, "t1")).toBeTruthy();
    expect(activePromptToggles({ hasImages: false, chained: false, hasRegions: false })).toBeDefined();
    expect(taskParamsSummary(b.nodes[1] as TaskNode, m)).toBeDefined();
    expect(recordParamsSummary({ model: MODEL, prompt: "hi", negative_prompt: "", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, submitted_at: "2026-01-01T00:00:00Z" })).toBeNull();

    expect(isDirty(b, BUILTIN_TABLE, "t1")).toBe(true);
    expect(snapshotOf(b, BUILTIN_TABLE, "t1")?.model).toBe(MODEL);
    expect(runScope(b, BUILTIN_TABLE, [])).toEqual(["t1"]);
    const facts = await collectRunFacts({ inspectImage: vi.fn() }, b, ["t1"], "/root");
    const items = buildConfirmItems(b, BUILTIN_TABLE, ["t1"], { discovery: DISCOVERY, concurrency: 3, ...facts });
    expect(runDispatch(items)).toEqual({ kind: "submit", taskId: "t1" });
    expect(regenerateDispatch(b, BUILTIN_TABLE, "t1", 3)).toEqual({ kind: "submit", copies: 1 });
    expect(copiesByNode(b, ["t1"], 3)).toEqual({ t1: 1 });
  });

  it("run / runner 完整提交与完成生命周期", async () => {
    const b = simpleBoard();
    const files = new Map<string, Uint8Array>();
    const fetch: Parameters<typeof executeJob>[0]["fetch"] = async (url) => ({
      status: 200,
      headers: { get: () => (url.endsWith(".png") ? "image/png" : "application/json") },
      text: async () => JSON.stringify({ metadata: { output: { choices: [{ message: { content: [{ image: "https://gw.test/out.png" }] } }] } } }),
      arrayBuffer: async () => PNG_1X1.buffer as ArrayBuffer,
    });
    const deps = {
      readFile: async (p: string) => { const v = files.get(p); if (!v) throw new Error("ENOENT"); return v; },
      writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
      isFile: async (p: string) => files.has(p),
      fetch,
      now: () => new Date("2026-01-01T00:00:00Z"),
      schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    };
    const prepared = await prepareJob(deps, { board: b, table: BUILTIN_TABLE, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
    expect(prepared.job.taskNodeId).toBe("t1");
    expect(failureLabel(new GatewayError("auth", "bad"))).toBeTruthy();

    const changes: unknown[] = [];
    const runner = createRunner({ deps, apply: (_k, c) => { changes.push(c); }, log: vi.fn(), concurrency: 2 });
    const target = { boardKey: "k1", boardFile: "a.ugcboard.json", userRoot: "/root", table: BUILTIN_TABLE, baseUrl: "https://gw.test", apiKey: "sk-1" };
    await runner.submit(target, b, ["t1"], { t1: 1 });
    await vi.waitFor(() => expect(changes.some((c: any) => c.kind === "runResult")).toBe(true));
    expect(changes.some((c: any) => c.kind === "submitted")).toBe(true);
    expect(nodeStatus(undefined)).toBeNull();
    expect(nodeSummary(undefined)).toBeNull();
    runner.closeBoard("k1");
  });

  it("settings 解析、校验、表单写回与缓存发现", () => {
    expect(parseSettings(serializeSettings(DEFAULT_SETTINGS)).kind).toBe("ok");
    expect(parseSettings('{"format_version":99}').kind).toBe("newer");
    expect(parseSettings("{bad").kind).toBe("corrupt");
    expect(validateBaseUrl("https://gw.example")).toBeNull();
    expect(validateBaseUrl("ftp://bad")).toBeTruthy();
    expect(isPlainHttp("http://127.0.0.1")).toBe(true);
    expect(normalizeBaseUrl("https://gw.example/")).toBe("https://gw.example");
    expect(settingsFromForm(DEFAULT_SETTINGS, { baseUrl: "https://a.test/", concurrencyDraft: "4" }).concurrency).toBe(4);
    expect(discoveryFromCache(parseModelsCache(JSON.stringify({ base_url: "https://gw.example", fetched_at: "2026-01-01T00:00:00Z", model_ids: [MODEL] })), "https://gw.example").source).toBe("cached");
  });
});
