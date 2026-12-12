import { describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type TaskNode } from "./board";
import { BUILTIN_TABLE, findModel, inputImageRuleOf } from "./capabilities";
import { inputImageAdvice, planFit } from "./fitImage";
import { categoryForStatus, defaultOutputOptions, effectiveOutputOptions, GatewayError, isLayerSize, LAYER_SIZES, outputOptions } from "./gateway";
import { applyHighlightOverlay, denormalizeRect, REGION_COLORS } from "./overlay";
import { effectiveRegionRender, expandImageEdges, setEdgeRegion } from "./region";
import { executeJob, failureLabel, prepareJob, prepareRegenerate, writeJob } from "./run";
import { createRunner, nodeCopyDetail, nodeStatus, nodeSummary, summaryTone } from "./runner";
import { planSend } from "./sendPlan";
import { activePromptToggles, applicablePromptKeys, hasCustomDebugOptions, rawPromptOptionsFor, recordParamsSummary, taskParamsSummary } from "./sendSummary";
import { DEFAULT_SETTINGS, discoveryFromCache, isPlainHttp, normalizeBaseUrl, parseModelsCache, parseSettings, serializeSettings, settingsFromForm, validateBaseUrl } from "./settings";
import { buildConfirmItems, collectRunFacts, copiesByNode, isDirty, regenerateDispatch, runDispatch, runScope, snapshotOf } from "./submission";
import { newTaskId, parseLayersFile, readLayers, readSubmission, saveLayers, saveResult, sniffImage, taskDirOfTaskId, writeSubmission } from "./taskDir";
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

  it("taskDir 嗅探全格式与图层读写、sendPlan/sendSummary/taskView 透明与图层约束", async () => {
    // sniffImage / sniffHeif / sniffBitmap
    const asciiBytes = (s: string, pad = 0) => new Uint8Array([...new Array(pad).fill(0), ...[...s].map((c) => c.charCodeAt(0))]);
    expect(sniffImage(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))?.ext).toBe("jpg");
    expect(sniffImage(new Uint8Array([...asciiBytes("RIFF"), 0, 0, 0, 0, ...asciiBytes("WEBP")]))?.ext).toBe("webp");
    expect(sniffImage(asciiBytes("GIF89a"))?.ext).toBe("gif");
    expect(sniffImage(new Uint8Array([0, 0, 0, 24, ...asciiBytes("ftypheic")]))?.ext).toBe("heic");
    expect(sniffImage(new Uint8Array([0, 0, 0, 24, ...asciiBytes("ftypmif1")]))?.ext).toBe("heif");
    expect(sniffImage(new Uint8Array([0x42, 0x4d, 0, 0]))?.ext).toBe("bmp");
    expect(sniffImage(new Uint8Array([0x49, 0x49, 0x2a, 0x00]))?.ext).toBe("tiff");
    expect(sniffImage(new Uint8Array([1, 2, 3]))).toBeNull();

    // saveLayers / readLayers / parseLayersFile / validLayerRecord
    const files = new Map<string, Uint8Array>();
    const tfs = {
      readFile: async (p: string) => { const v = files.get(p); if (!v) throw new Error("ENOENT"); return v; },
      writeNewFile: async (p: string, b: Uint8Array) => { files.set(p, b); },
    };
    const tid = newTaskId(new Date("2026-01-02T00:00:00Z"));
    const relDir = taskDirOfTaskId(tid)!;
    const savedLayers = await saveLayers(tfs, "/root", relDir, [{
      bytes: PNG_1X1,
      zIndex: 1,
      boundingBox: { absolute: [0, 0, 10, 10], normalized: [0, 0, 1, 1] },
      name: "前景",
      description: "主体",
    }], { base: { z_index: 0, name: "底图" } });
    expect(savedLayers).toHaveLength(1);
    expect((await readLayers(tfs, "/root", tid))?.[0].file).toBe("layers/01.png");
    expect(await readLayers(tfs, "/root", "bad-id")).toBeNull();
    expect(await readLayers(tfs, "/root", newTaskId(new Date("2026-01-03T00:00:00Z")))).toBeNull();
    expect(() => parseLayersFile(new TextEncoder().encode('{"layers":[{"z_index":9,"file":"bad"}]}'))).toThrow();

    // sendPlan: planNote / referenceNote (zh & en) / regionRectInvalid
    const seed5 = findModel(BUILTIN_TABLE, "doubao-seedream-5-0-pro-260628")!;
    const flash = findModel(BUILTIN_TABLE, "doubao-seedream-5-5-261028")!;
    const slots2 = [
      { kind: "image" as const, port: 1, userPort: 1, sourcePort: 1, regionCount: 0 },
      { kind: "image" as const, port: 2, userPort: 2, sourcePort: 2, regionCount: 0 },
    ];
    expect(planSend(seed5, slots2, "把图1放进图2", "").text).toContain("按顺序为图1、图2");
    expect(planSend(seed5, slots2, "Put Image 1 into Image 2", "").text).toContain("Image 1, Image 2");
    const badRegionSlot = [{ kind: "image" as const, port: 1, userPort: 1, sourcePort: 1, regionCount: 1, coordinateRegion: { rects: [[0.8, 0.2, 0.2, 0.9]] as [number, number, number, number][], render: "bbox_tag" as const, coordinate_kind: "bbox" as const } }];
    expect(planSend(seed5, badRegionSlot, "改区域1", "").referenceProblems.issues[0]).toContain("区域坐标无效");
    const badKindSlot = [{ kind: "image" as const, port: 1, userPort: 1, sourcePort: 1, regionCount: 1, coordinateRegion: { rects: [[0.1, 0.1, 0.5, 0.5]] as [number, number, number, number][], render: "bbox_tag" as const, coordinate_kind: "weird" as never } }];
    expect(planSend(seed5, badKindSlot, "改区域1", "").referenceProblems.issues[0]).toContain("区域坐标无效");

    // sendSummary: hasCustomDebugOptions / applicablePromptKeys / rawPromptOptionsFor / recordOutputParts
    const seedTask: TaskNode = {
      id: "t1", type: "task", pos: [0, 0], size: [200, 200], extra: {}, model: seed5.model_id,
      size_spec: { tier: "2K", ratio: "1:1", width: null, height: null }, image_ports: 0,
      layer_decomposition: false, transparent_background: false,
      prompt_options: { reference_note: true, chain_phrase: true, region_phrases: true, chained_opaque_background: false, normalize_image_ref: true },
      last_submitted: null,
    };
    expect(hasCustomDebugOptions(seedTask, seed5, true)).toBe(true);
    expect(hasCustomDebugOptions(seedTask, seed5, false)).toBe(false);
    expect(hasCustomDebugOptions({ ...seedTask, model: flash.model_id, output_options: { output_format: "png", response_format: "b64_json", watermark: false } }, flash, false)).toBe(true);
    expect(applicablePromptKeys(seed5)).toContain("chained_opaque_background");
    expect(applicablePromptKeys(flash)).toContain("normalize_image_ref");
    expect(rawPromptOptionsFor(flash).normalize_image_ref).toBe(false);
    expect(rawPromptOptionsFor(seed5).chained_opaque_background).toBe(false);
    expect(recordParamsSummary({
      model: seed5.model_id, prompt: "p", negative_prompt: "", size_spec: { tier: "2K", ratio: "1:1", width: null, height: null },
      output_options: { output_format: "jpeg", response_format: "url", watermark: true },
      optimize_prompt_mode: "fast",
      submitted_at: "2026-01-01T00:00:00Z",
    })).toContain("JPEG");

    // taskView: transparentBlock / transparentNeedsPng / layerCountReasons / layerOcrReasons / unsupportedSizeText / slotImageLabel
    const flashFacts = { discovery: { source: "live" as const, ids: [flash.model_id, seed5.model_id, MODEL], fetchedAt: "2026-01-01T00:00:00Z" }, missingNodes: new Set<string>(), alphaByNode: new Map<string, boolean>([["r1", false]]), concurrency: 3 };
    const tb: Board = {
      ...newBoard("视图"),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "改图1" },
        { id: "r1", type: "reference", pos: [0, 120], size: [200, 100], extra: {}, path: "a.png", sha256: "s", display_name: "a.png" },
        { id: "res1", type: "result", pos: [0, 240], size: [200, 100], extra: {}, task_id: tid, file: "result.png", path: `${relDir}/result.png`, layer_count: 1, record: { model: flash.model_id, prompt: "p", negative_prompt: "", size_spec: { tier: "2K", ratio: "1:1", width: null, height: null }, submitted_at: "2026-01-01T00:00:00Z", layers: savedLayers } },
        { id: "t_trans", type: "task", pos: [300, 0], size: [220, 200], extra: {}, model: flash.model_id, size_spec: { tier: "2K", ratio: "99:1", width: null, height: null }, image_ports: 1, layer_decomposition: false, transparent_background: true, output_options: { output_format: "jpeg", response_format: "url", watermark: false }, last_submitted: null },
        { id: "t_layer", type: "task", pos: [300, 240], size: [220, 200], extra: {}, model: flash.model_id, size_spec: { tier: null, ratio: null, width: 10, height: 10 }, image_ports: 1, layer_decomposition: true, layer_max_images: 999, layer_text_recognition: true, transparent_background: false, last_submitted: null },
      ],
      edges: [
        { from: ["p1", "out"], to: ["t_trans", "positive"], source_layer: null, region: null, system: false, extra: {} },
        { from: ["r1", "out"], to: ["t_trans", "image:0"], source_layer: null, region: null, system: false, extra: {} },
        { from: ["res1", "out"], to: ["t_layer", "image:0"], source_layer: 1, region: null, system: false, extra: {} },
      ],
    };
    const vTrans = taskView(tb, BUILTIN_TABLE, "t_trans", flashFacts)!;
    expect(vTrans.reasons.some((r) => r.kind === "transparentNeedsPng")).toBe(true);
    expect(vTrans.reasons.some((r) => r.kind === "sizeUnsupported")).toBe(true);
    const tbWithOverlay: Board = {
      ...tb,
      edges: tb.edges.map((e) => (e.to[0] === "t_trans" && e.to[1] === "image:0" ? { ...e, region: { rects: [[0.1, 0.1, 0.4, 0.4]] as [number, number, number, number][], render: "highlight_overlay" as const } } : e)),
    };
    expect(taskView(tbWithOverlay, BUILTIN_TABLE, "t_trans", flashFacts)!.reasons.some((r) => r.kind === "transparentNeedsOneImage")).toBe(true);
    const vNoAlpha = taskView({ ...tb, nodes: tb.nodes.map((n) => (n.id === "t_trans" ? { ...n, output_options: undefined } : n)) }, BUILTIN_TABLE, "t_trans", flashFacts)!;
    expect(vNoAlpha.reasons.some((r) => r.kind === "transparentNoAlpha")).toBe(true);
    const vNativeTrans = taskView({ ...tb, edges: [{ from: ["p1", "out"], to: ["t_trans", "positive"], source_layer: null, region: null, system: false, extra: {} }] }, BUILTIN_TABLE, "t_trans", flashFacts)!;
    expect(vNativeTrans.reasons.some((r) => r.kind === "transparentNeedsPng")).toBe(true);
    const vLayer = taskView(tb, BUILTIN_TABLE, "t_layer", flashFacts)!;
    expect(vLayer.reasons.some((r) => r.kind === "layerMaxImagesRange")).toBe(true);
    expect(requestPreviewOf(tb, BUILTIN_TABLE, "t_layer")?.error).toBeTruthy();
    const previewLayerOk = requestPreviewOf({ ...tb, nodes: tb.nodes.map((n) => (n.id === "t_layer" ? { ...n, layer_max_images: 4 } : n)) }, BUILTIN_TABLE, "t_layer");
    expect(previewLayerOk?.body).toBeTruthy();
    const previewRef = requestPreviewOf({ ...tbWithOverlay, nodes: tbWithOverlay.nodes.map((n) => (n.id === "t_trans" ? { ...n, size_spec: { tier: "2K", ratio: "1:1", width: null, height: null }, transparent_background: false } : n)) }, BUILTIN_TABLE, "t_trans");
    expect(Array.isArray(previewRef?.body?.image)).toBe(true);
    expect(snapshotOf(tb, BUILTIN_TABLE, "t_trans")?.output_options?.output_format).toBe("jpeg");
    const seedBoardDefault: Board = {
      ...tb,
      nodes: tb.nodes.map((n) => (n.id === "t_trans" ? { ...n, model: seed5.model_id, output_options: { output_format: "png", response_format: "url", watermark: false } } : n)),
    };
    const seedBoardCustom: Board = {
      ...tb,
      nodes: tb.nodes.map((n) => (n.id === "t_trans" ? { ...n, model: seed5.model_id, output_options: { output_format: "jpeg", response_format: "url", watermark: true } } : n)),
    };
    expect(snapshotOf(seedBoardDefault, BUILTIN_TABLE, "t_trans")?.output_options).toBeUndefined();
    expect(snapshotOf(seedBoardCustom, BUILTIN_TABLE, "t_trans")?.output_options?.output_format).toBe("jpeg");
  });

  it("run Flash/透明/图层/重新生成校验 与 runner 多份摘要/退避/取消/错误分支", async () => {
    const flashId = "doubao-seedream-5-5-261028";
    const files = new Map<string, Uint8Array>([["/root/ref.png", PNG_1X1]]);
    const codec = (hasAlpha: boolean, w = 800, h = 800) => ({
      decode: async () => ({ width: w, height: h, hasAlpha: () => hasAlpha, toRgba: () => new Uint8Array(w * h * 4), encode: async () => PNG_1X1, close: () => undefined }),
      encode: async () => PNG_1X1,
      drawOverlay: async () => PNG_1X1,
    });
    const baseDeps = (hasAlpha = true, w = 800, h = 800) => ({
      readFile: async (p: string) => { const v = files.get(p); if (!v) throw new Error("ENOENT"); return v; },
      writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
      isFile: async (p: string) => files.has(p),
      imageCodec: codec(hasAlpha, w, h),
      fetch: (async () => ({
        status: 200,
        headers: { get: () => "application/json" },
        text: async () => JSON.stringify({
          data: [
            { b64_json: Buffer.from(PNG_1X1).toString("base64"), z_index: 0, name: "base" },
            { b64_json: Buffer.from(PNG_1X1).toString("base64"), z_index: 1, name: "fg", bounding_box: { absolute: [0, 0, 100, 100], normalized: [0, 0, 0.125, 0.125] } },
          ],
        }),
        arrayBuffer: async () => PNG_1X1.buffer as ArrayBuffer,
      })) as Parameters<typeof executeJob>[0]["fetch"],
      now: () => new Date("2026-01-05T00:00:00Z"),
      schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    });

    const flashBoard: Board = {
      ...newBoard("Flash"),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "编辑图1" },
        { id: "r1", type: "reference", pos: [0, 120], size: [200, 100], extra: {}, path: "ref.png", sha256: "s", display_name: "ref.png" },
        { id: "t1", type: "task", pos: [300, 0], size: [240, 240], extra: {}, model: flashId, size_spec: { tier: "2K", ratio: "1:1", width: null, height: null }, image_ports: 1, layer_decomposition: true, transparent_background: false, last_submitted: null },
        { id: "t2", type: "task", pos: [300, 260], size: [240, 240], extra: {}, model: flashId, size_spec: { tier: "2K", ratio: "1:1", width: null, height: null }, image_ports: 1, layer_decomposition: false, transparent_background: true, last_submitted: null },
      ],
      edges: [
        { from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} },
        { from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null, region: null, system: false, extra: {} },
        { from: ["p1", "out"], to: ["t2", "positive"], source_layer: null, region: null, system: false, extra: {} },
        { from: ["r1", "out"], to: ["t2", "image:0"], source_layer: null, region: null, system: false, extra: {} },
      ],
    };
    const deps = baseDeps(true);
    const prepLayer = await prepareJob(deps, { board: flashBoard, table: BUILTIN_TABLE, tableSha256: "d", userRoot: "/root", taskNodeId: "t1" });
    const writtenLayer = await writeJob(deps, "/root", prepLayer.job);
    const resLayer = await executeJob(deps, { job: writtenLayer, userRoot: "/root", baseUrl: "https://gw.test", apiKey: "sk" });
    expect(resLayer.layers?.length).toBe(1);

    // 重新生成（走 validateRegeneratedReferences / regenerateSize）
    const boardWithSubmitted: Board = {
      ...flashBoard,
      nodes: flashBoard.nodes.map((n) => (n.id === "t1" ? { ...n, last_submitted: prepLayer.lastSubmitted! } : n)),
    };
    const regen = await prepareRegenerate(deps, { board: boardWithSubmitted, table: BUILTIN_TABLE, tableSha256: "d", userRoot: "/root", taskNodeId: "t1" });
    expect(regen.job.plan.layerDecomposition).toBe(true);

    // 透明参考图（有 alpha 成功 / 无 alpha 拒绝）与 Flash 普通参考图校验
    const singleImageDeps = {
      ...deps,
      fetch: (async () => ({
        status: 200,
        headers: { get: () => "application/json" },
        text: async () => JSON.stringify({ data: [{ b64_json: Buffer.from(PNG_1X1).toString("base64") }] }),
        arrayBuffer: async () => PNG_1X1.buffer as ArrayBuffer,
      })) as Parameters<typeof executeJob>[0]["fetch"],
    };
    const prepTrans = await prepareJob(singleImageDeps, { board: flashBoard, table: BUILTIN_TABLE, tableSha256: "d", userRoot: "/root", taskNodeId: "t2" });
    const writtenTrans = await writeJob(singleImageDeps, "/root", prepTrans.job);
    await executeJob(singleImageDeps, { job: writtenTrans, userRoot: "/root", baseUrl: "https://gw.test", apiKey: "sk" });
    await expect(prepareJob(baseDeps(false), { board: flashBoard, table: BUILTIN_TABLE, tableSha256: "d", userRoot: "/root", taskNodeId: "t2" })).rejects.toThrow("透明通道");
    await expect(prepareJob(baseDeps(true, 0, 0), { board: flashBoard, table: BUILTIN_TABLE, tableSha256: "d", userRoot: "/root", taskNodeId: "t2" })).rejects.toThrow("尺寸无效");
    // validateLayerReference 非法尺寸与非法格式分支
    await expect(prepareJob(baseDeps(true, 0, 0), { board: flashBoard, table: BUILTIN_TABLE, tableSha256: "d", userRoot: "/root", taskNodeId: "t1" })).rejects.toThrow("尺寸无效");
    await expect(prepareJob({ ...baseDeps(true), readFile: async () => new Uint8Array([1, 2, 3, 4]) }, { board: flashBoard, table: BUILTIN_TABLE, tableSha256: "d", userRoot: "/root", taskNodeId: "t1" })).rejects.toThrow("图层拆分参考图只接受");

    // validateFlashOrdinaryOutput：普通 Flash 生成（正常 + 尺寸无效）
    const flashPlainBoard: Board = {
      ...flashBoard,
      nodes: flashBoard.nodes.map((n) => (n.id === "t2" ? { ...n, transparent_background: false } : n)),
    };
    const prepPlain = await prepareJob(singleImageDeps, { board: flashPlainBoard, table: BUILTIN_TABLE, tableSha256: "d", userRoot: "/root", taskNodeId: "t2" });
    const writtenPlain = await writeJob(singleImageDeps, "/root", prepPlain.job);
    await executeJob(singleImageDeps, { job: writtenPlain, userRoot: "/root", baseUrl: "https://gw.test", apiKey: "sk" });
    await expect(executeJob({ ...singleImageDeps, imageCodec: codec(true, 0, 0) }, { job: writtenPlain, userRoot: "/root", baseUrl: "https://gw.test", apiKey: "sk" })).rejects.toThrow("尺寸无效");

    // runner 摘要、悬停明细、色调与 429 退避/取消
    const multiState = {
      total: 3,
      counts: { queued: 1, running: 1, failed: 1 },
      copies: [
        { taskId: "a", status: { kind: "queued" as const } },
        { taskId: "b", status: { kind: "running" as const, startedAt: 1000 } },
        { taskId: "c", status: { kind: "backoff" as const, retryAt: 1000 } },
        { taskId: "d", status: { kind: "failed" as const, label: "超时", detail: "504" } },
        { taskId: "e", status: { kind: "cancelled" as const, gatewayMayContinue: false } },
        { taskId: "f", status: { kind: "interrupted" as const } },
        { taskId: "g", status: { kind: "awaiting_resume" as const, detail: "等待网关" } },
      ],
    };
    expect(nodeSummary(multiState)).toContain("执行中 1");
    expect(nodeCopyDetail(multiState)).toContain("网关限流");
    expect(summaryTone({ failed: 1, running: 1 })).toEqual({ tone: "failed", spinning: true });
    expect(summaryTone({ running: 1 })).toEqual({ tone: "running", spinning: true });
    expect(summaryTone({ queued: 1 })).toEqual({ tone: "queued", spinning: false });

    // 429 退避重试 + cancel(task/copy/all)
    let calls = 0;
    let clock = Date.parse("2026-01-05T00:00:00Z");
    const timers: (() => void)[] = [];
    const retryDeps = {
      ...baseDeps(true),
      now: () => new Date(clock),
      fetch: (async () => {
        calls++;
        if (calls === 1) return { status: 429, headers: { get: () => "application/json" }, text: async () => "rate limit", arrayBuffer: async () => new ArrayBuffer(0) };
        return { status: 500, headers: { get: () => "application/json" }, text: async () => "boom", arrayBuffer: async () => new ArrayBuffer(0) };
      }) as Parameters<typeof executeJob>[0]["fetch"],
      schedule: (_ms: number, fn: () => void) => { timers.push(fn); return () => undefined; },
    };
    const runner = createRunner({ deps: retryDeps, apply: vi.fn(), log: vi.fn(), concurrency: 1 });
    const target = { boardKey: "k2", boardFile: "b.ugcboard.json", userRoot: "/root", table: BUILTIN_TABLE, baseUrl: "https://gw.test", apiKey: "sk" };
    await runner.submit(target, simpleBoard(), ["t1"], { t1: 2 });
    await vi.waitFor(() => expect(timers.length).toBeGreaterThan(0));
    clock += 60_000;
    timers.shift()!();
    await vi.waitFor(() => expect(calls).toBeGreaterThanOrEqual(2));
    runner.cancel({ kind: "copy", taskId: "nonexistent" });
    runner.cancel({ kind: "waiting" });
    runner.cancel({ kind: "board", boardKey: "k2" });
    runner.cancel({ kind: "task", boardKey: "k2", taskNodeId: "t1" });
    runner.cancel({ kind: "all" });

    // dropIfStopped + matchesCancel（在仍有活跃任务时覆盖全部 CancelFilter 分支）
    let releaseRead!: () => void;
    const slowDeps = {
      ...baseDeps(true),
      readFile: async () => {
        await new Promise<void>((r) => { releaseRead = r; });
        return PNG_1X1;
      },
    };
    const dropRunner = createRunner({ deps: slowDeps, apply: vi.fn(), log: vi.fn(), concurrency: 1 });
    const dropTarget = { ...target, boardKey: "k-drop" };
    const submitPromise = dropRunner.submit(dropTarget, flashBoard, ["t2"], { t2: 2 });
    await vi.waitFor(() => expect(releaseRead).toBeTypeOf("function"));
    dropRunner.cancel({ kind: "copy", taskId: "nonexistent" });
    dropRunner.cancel({ kind: "task", boardKey: "other", taskNodeId: "t2" });
    dropRunner.cancel({ kind: "board", boardKey: "other" });
    dropRunner.cancel({ kind: "waiting" });
    dropRunner.closeBoard("k-drop");
    releaseRead();
    await submitPromise;
    expect(dropRunner.getSnapshot().pending("k-drop")).toBe(0);
  });
});
