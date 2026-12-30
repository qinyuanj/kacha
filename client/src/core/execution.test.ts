import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { deflateSync } from "node:zlib";
import { describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type BoardEdge, type TaskNode } from "./board";
import { BUILTIN_TABLE, effectiveTable, findModel, inputImageRuleOf, QWEN_IMAGE_35_SHAPE } from "./capabilities";
import { encodeWithin, inputImageAdvice, JPEG_QUALITIES, planFit, type ImageCodec } from "./fitImage";
import { buildGenerationRequest, categoryForStatus, defaultOutputOptions, effectiveOutputOptions, GatewayError, generate, isLayerSize, isQwenImage35Shape, isRequestShapeImplemented, LAYER_SIZES, outputOptions, supportsWatermarkParam, type GenerationInput } from "./gateway";
import { imageEdges, imageRuleViolations, taskPorts } from "./graph";
import { applyHighlightOverlay, denormalizeRect, REGION_COLORS } from "./overlay";
import { effectiveRegionRender, expandImageEdges, setEdgeRegion } from "./region";
import { executeJob, failureLabel, prepareJob, prepareRegenerate, writeJob } from "./run";
import { createRunner, nodeCopyDetail, nodeStatus, nodeSummary, summaryTone } from "./runner";
import { planSend } from "./sendPlan";
import { activePromptToggles, applicablePromptKeys, hasCustomDebugOptions, rawPromptOptionsFor, recordParamsSummary, taskParamsSummary } from "./sendSummary";
import { DEFAULT_SETTINGS, discoveryFromSourceCache, isPlainHttp, modelsCacheFor, normalizeSourceBaseUrl, parseModelsCaches, parseSettings, serializeSettings } from "./settings";
import { validateSourceBaseUrl } from "./modelSources";
import { buildConfirmItems, collectRunFacts, copiesByNode, isDirty, regenerateDispatch, runDispatch, runScope, snapshotOf } from "./submission";
import { newTaskId, parseLayersFile, readLayers, readSubmission, saveLayers, saveResult, sniffImage, taskDirOfTaskId, writeSubmission } from "./taskDir";
import { requestPreviewOf, submissionBlockers, taskView } from "./taskView";
import { JPEG_1X1, PNG_11X1_RATIO, PNG_1X1_OPAQUE, PNG_1X1_RGBA_ALPHA, PNG_1X1_RGBA_OPAQUE, realTestImageCodec } from "./testing/imageFixtures";
import { PNG_1X1 } from "./testing/png";

const MODEL = "qwen-image-3.0-pro";
const DISCOVERY = { source: "live" as const, ids: [MODEL], fetchedAt: "2026-01-01T00:00:00Z" };

function encodeSolidPng(width: number, height: number): Uint8Array {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    crcTable[n] = c >>> 0;
  }
  const crc32 = (bytes: Uint8Array) => {
    let c = 0xffffffff;
    for (const byte of bytes) c = (crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8)) >>> 0;
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type: string, data: Uint8Array) => {
    const out = new Uint8Array(12 + data.length);
    const view = new DataView(out.buffer);
    view.setUint32(0, data.length);
    out.set(new TextEncoder().encode(type), 4);
    out.set(data, 8);
    view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
    return out;
  };
  const ihdr = new Uint8Array(13);
  const header = new DataView(ihdr.buffer);
  header.setUint32(0, width);
  header.setUint32(4, height);
  ihdr[8] = 8;
  ihdr[9] = 0;
  const raw = Buffer.alloc((width + 1) * height);
  const parts = [Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array(0))];
  const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
  let offset = 0;
  for (const part of parts) { out.set(part, offset); offset += part.length; }
  return out;
}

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

  it("settings 解析、校验与按来源缓存发现", () => {
    expect(parseSettings(serializeSettings(DEFAULT_SETTINGS)).kind).toBe("ok");
    expect(parseSettings('{"format_version":99}').kind).toBe("newer");
    expect(parseSettings("{bad").kind).toBe("corrupt");
    expect(validateSourceBaseUrl("https://gw.example")).toBeNull();
    expect(validateSourceBaseUrl("ftp://bad")).toBeTruthy();
    expect(isPlainHttp("http://127.0.0.1")).toBe(true);
    expect(normalizeSourceBaseUrl("https://gw.example/")).toBe("https://gw.example");
    const book = parseModelsCaches(JSON.stringify({ base_url: "https://gw.example", fetched_at: "2026-01-01T00:00:00Z", model_ids: [MODEL] }));
    const teamSource = { prefix: "lzxsvn", base_url: "https://gw.example" };
    expect(discoveryFromSourceCache(modelsCacheFor(book, teamSource), teamSource).source).toBe("cached");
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

    // OCR 可选，但写了就必须是完整形状（#178）：正负例只差 text_recognition，撤掉 validTextRecognition 守卫即变红
    const validOcr = { text: "标题", lines: [{ bounding_box: [0, 0, 10, 10], runs: [{ text: "标", style: { bold: true } }] }] };
    const layerWith = (textRecognition?: unknown, includeKey = true) => ({
      file: "layers/01.png", z_index: 1, bounding_box: { absolute: [0, 0, 10, 10], normalized: [0, 0, 1, 1] },
      ...(includeKey ? { text_recognition: textRecognition } : {}),
    });
    const layersJson = (layers: unknown[]) => new TextEncoder().encode(JSON.stringify({ layers }));
    expect(parseLayersFile(layersJson([layerWith(undefined, false)])).layers).toHaveLength(1);
    expect(parseLayersFile(layersJson([layerWith(validOcr)])).layers[0].text_recognition).toEqual(validOcr);
    for (const badOcr of [null, "not-an-object", {}, { lines: [] }, { text: 42, lines: [] }, { text: "", lines: [] }, { text: "   ", lines: [] }]) {
      expect(() => parseLayersFile(layersJson([layerWith(badOcr)]))).toThrow();
    }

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

  // 恢复 #277 收口 gateway.test.ts 时漏掉的网关契约覆盖（quality.py 对改动文件内所有函数跑 CRAP<=10）：
  // OCR 仓库内无独立真实夹具（见 team-gateway-contract.md），按契约文档记录的形状验证公开 generate 接缝行为。
  it("Flash 图层 text_recognition 逐行局部丢弃、样式白名单与完整形状回传契约", async () => {
    const flashModel = findModel(BUILTIN_TABLE, "doubao-seedream-5-5-261028")!;
    const b64 = Buffer.from(PNG_1X1).toString("base64");
    const box = (i: number) => ({ absolute: [0, 0, 100, 100], normalized: [0, 0, 0.1 * i, 0.1 * i] });
    const richBox = { absolute: [0, 0, 10, 10], normalized: [0, 0, 1, 1] };

    const richOcr = {
      text: "海报标题",
      lines: [
        {
          bounding_box: richBox,
          runs: [
            { text: "A", style: { similar_font_family: "Inter", foreground_color: "#111111", bold: true, italic: false, underline: true, strikethrough: false, shadow: true, translucent: false, extra_ignored: 1 } },
            { text: "B" },
          ],
        },
        { bounding_box: [1, 2, 3, 4], runs: [{ text: "C", style: { bold: true, italic: "not-bool", similar_font_family: 123 } }] },
        { bounding_box: { absolute: [5, 6, 7, 8], normalized: "bad" }, runs: [{ text: "D", style: {} }] },
        { runs: [{ text: "无框" }] },
        // 以下 8 行各自命中不同的局部丢弃分支，均只丢本行、不连累整段 OCR
        "not-an-object",
        { runs: "not-array" },
        { bounding_box: "bad-box", runs: [{ text: "x" }] },
        { bounding_box: [0, 1, 2], runs: [{ text: "x" }] },
        { bounding_box: [0, 0, "NaN", 4], runs: [{ text: "x" }] },
        { bounding_box: [0, 0, 4, 4], runs: ["plain"] },
        { bounding_box: [0, 0, 4, 4], runs: [{ text: 5 }] },
        { bounding_box: [0, 0, 4, 4], runs: [{ text: "s", style: [] }] },
      ],
    };

    const layerBodies = [
      { b64_json: b64, z_index: 0, name: "base" },
      { b64_json: b64, z_index: 1, name: "l1", bounding_box: box(1), text_recognition: richOcr },
      { b64_json: b64, z_index: 2, name: "l2", bounding_box: box(2), text_recognition: { text: "   ", lines: [] } },
      { b64_json: b64, z_index: 3, name: "l3", bounding_box: box(3), text_recognition: { text: "  ", lines: [{ runs: [{ text: "字" }] }] } },
      { b64_json: b64, z_index: 4, name: "l4", bounding_box: box(4), text_recognition: { text: "仅文本", lines: "bad-lines-type" } },
      { b64_json: b64, z_index: 5, name: "l5", bounding_box: box(5), text_recognition: { text: "" } },
      { b64_json: b64, z_index: 6, name: "l6", bounding_box: box(6), text_recognition: { text: 123, lines: [] } },
      { b64_json: b64, z_index: 7, name: "l7", bounding_box: box(7), text_recognition: "not-an-object" },
    ];
    const fetch = async () => ({
      status: 200,
      headers: { get: () => "application/json" },
      text: async () => JSON.stringify({ data: layerBodies }),
      arrayBuffer: async () => PNG_1X1.buffer as ArrayBuffer,
    });
    const res = await generate(
      { baseUrl: "https://gw.test", apiKey: "sk", fetch },
      {
        model: flashModel, text: "拆分", nativeNegativePrompt: null, size: { width: 1024, height: 1024 },
        references: [{ mediaType: "image/png", bytes: PNG_1X1 }],
        layerDecomposition: true, layerSize: "1K", textRecognition: true,
      },
    );
    expect(res.images).toHaveLength(8);
    expect(res.images[0].layer && "text_recognition" in res.images[0].layer).toBe(false);
    expect(res.images.slice(1).map((i) => i.layer?.text_recognition)).toEqual([
      {
        text: "海报标题",
        lines: [
          {
            bounding_box: richBox,
            runs: [
              { text: "A", style: { similar_font_family: "Inter", foreground_color: "#111111", bold: true, italic: false, underline: true, strikethrough: false, shadow: true, translucent: false } },
              { text: "B" },
            ],
          },
          { bounding_box: [1, 2, 3, 4], runs: [{ text: "C", style: { bold: true } }] },
          { bounding_box: [5, 6, 7, 8], runs: [{ text: "D" }] },
          { runs: [{ text: "无框" }] },
        ],
      },
      undefined,
      { text: "  ", lines: [{ runs: [{ text: "字" }] }] },
      { text: "仅文本", lines: [] },
      undefined,
      undefined,
      undefined,
    ]);
    // 被丢弃 text_recognition 的图层记录里不出现该键；保留的 OCR 全部满足存储层校验器
    for (const i of [2, 5, 6, 7]) {
      expect(res.images[i].layer && "text_recognition" in res.images[i].layer).toBe(false);
    }
    // OCR 存储层校验负例放在下方 parseLayersFile / validLayerRecord 守卫测试（不做解析器输出自验证）
  });

  it("seedream_images_generations 请求构造与 parseImageUrls 解析契约（含 #83 真实夹具回放）", async () => {
    const pro = findModel(BUILTIN_TABLE, "doubao-seedream-5-0-pro-260628")!;
    expect(pro.request_shape).toBe("seedream_images_generations");
    const baseInput = (extra: Partial<GenerationInput> = {}): GenerationInput => ({
      model: pro, text: "几何图案", nativeNegativePrompt: "bad", size: { width: 1024, height: 1024 }, references: [], ...extra,
    });

    expect(buildGenerationRequest(baseInput())).toEqual({
      path: "/v1/images/generations",
      body: {
        model: "doubao-seedream-5-0-pro-260628", prompt: "几何图案", size: "1024x1024",
        response_format: "url", watermark: false, output_format: "png",
      },
    });
    // outputOptions 覆盖 fixed_params 的格式/水印；非默认 optimize 模式与链式 opaque 背景显式发送；负向不发自生字段
    expect(buildGenerationRequest(baseInput({
      outputOptions: { output_format: "jpeg", response_format: "url", watermark: true }, optimizePromptMode: "fast", chainedEdit: true,
    })).body).toEqual({
      model: "doubao-seedream-5-0-pro-260628", prompt: "几何图案", size: "1024x1024",
      response_format: "url", watermark: true, output_format: "jpeg",
      optimize_prompt_options: { mode: "fast" }, background: "opaque",
    });
    // fixed_params 自带 optimize_prompt_options 时即使等于默认模式也发送，且只在嵌套键里出现一次
    const withFixedOptimize = { ...pro, fixed_params: { ...pro.fixed_params, optimize_prompt_options: { mode: "standard" } } };
    expect(buildGenerationRequest(baseInput({ model: withFixedOptimize })).body).toEqual({
      model: "doubao-seedream-5-0-pro-260628", prompt: "几何图案", size: "1024x1024",
      response_format: "url", watermark: false, output_format: "png", optimize_prompt_options: { mode: "standard" },
    });
    // 不支持润色参数时 optimizeMode 为 null，不发 optimize_prompt_options
    const noOptimize = { ...pro, optimize_prompt_modes: [], fixed_params: {} };
    expect(buildGenerationRequest(baseInput({ model: noOptimize })).body).toEqual({
      model: "doubao-seedream-5-0-pro-260628", prompt: "几何图案", size: "1024x1024", response_format: "url",
    });

    // 透明背景与链式背景开关边界
    expect(buildGenerationRequest(baseInput({ transparentBackground: true })).body.background).toBe("transparent");
    expect("background" in buildGenerationRequest(baseInput({ model: { ...pro, transparent_background: "unsupported" }, transparentBackground: true })).body).toBe(false);
    expect("background" in buildGenerationRequest(baseInput({ chainedEdit: true, chainedOpaqueBackground: false })).body).toBe(false);

    // 有序参考图编码为顶层 image data-URL 数组（独立用 Buffer 验证 base64）
    const ref1 = new Uint8Array([1, 2, 3]);
    const ref2 = PNG_1X1;
    expect(buildGenerationRequest(baseInput({ references: [{ mediaType: "image/png", bytes: ref1 }, { mediaType: "image/jpeg", bytes: ref2 }] })).body.image).toEqual([
      `data:image/png;base64,${Buffer.from(ref1).toString("base64")}`,
      `data:image/jpeg;base64,${Buffer.from(ref2).toString("base64")}`,
    ]);

    // 真实 #83 Seedream Pro 夹具回放 parseImageUrls → data[].url
    const fx = JSON.parse(readFileSync(resolve(__dirname, "../../../contracts/fixtures/2026-09-17-team-gateway-seedream/pro-probe-gen-t2i.json"), "utf-8"));
    const replay = async (body: unknown) => generate(
      {
        baseUrl: "https://gw.test", apiKey: "sk",
        fetch: async () => ({ status: 200, headers: { get: () => "application/json" }, text: async () => JSON.stringify(body), arrayBuffer: async () => PNG_1X1.buffer as ArrayBuffer }),
      },
      baseInput(),
    );
    const replayed = await replay(fx.response.body);
    expect(replayed.images).toEqual([{ kind: "url", url: "https://example.invalid/redacted" }]);

    // parseImageUrls 跳过非 http(s) 项并保留合法项；空结果或 data 非数组在 generate 层明确失败
    const mixed = await replay({ data: [{ url: "https://x.test/1.png" }, { url: "ftp://x.test/2" }, { url: 7 }, {}, null, { url: "http://x.test/3.png" }] });
    expect(mixed.images).toEqual([{ kind: "url", url: "https://x.test/1.png" }, { kind: "url", url: "http://x.test/3.png" }]);
    for (const bad of [{}, { data: "not-array" }, { data: [] }, { data: [{ url: "data:image/png;base64,AA==" }] }]) {
      await expect(replay(bad)).rejects.toMatchObject({ name: "GatewayError", category: "invalid_response" });
    }
  });

  // ---- MOSS 文生图（#300）：真实脱敏夹具为最强证据，断言不复制实现内部步骤 ----

  const MOSS_DIR = resolve(__dirname, "../../../contracts/fixtures/2026-12-23-team-gateway-moss");
  const MOSS_CASES = [
    { file: "moss-base-1k.json", modelId: "moss-image-base-1.0", tier: "1K", ratio: "1:1", size: { width: 1024, height: 1024 } },
    { file: "moss-base-2m.json", modelId: "moss-image-base-1.0", tier: "2K", ratio: "2:1", size: { width: 2048, height: 1024 } },
    { file: "moss-sft-1k.json", modelId: "moss-image-sft-1.0", tier: "1K", ratio: "1:1", size: { width: 1024, height: 1024 } },
    { file: "moss-sft-2m.json", modelId: "moss-image-sft-1.0", tier: "2K", ratio: "2:1", size: { width: 2048, height: 1024 } },
  ] as const;

  const loadMossFixture = (file: string): any => JSON.parse(readFileSync(resolve(MOSS_DIR, file), "utf-8"));

  const mossInput = (modelId: string, size: { width: number; height: number }, extra: Partial<GenerationInput> = {}): GenerationInput => ({
    model: findModel(BUILTIN_TABLE, modelId)!,
    text: "自拟几何图形提示词",
    nativeNegativePrompt: null,
    size,
    references: [],
    ...extra,
  });

  const mossBoardFor = (modelId: string, tier: string, ratio: string, withRef = false): Board => {
    const promptEdge: BoardEdge = { from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} };
    const refEdge: BoardEdge = { from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null, region: null, system: false, extra: {} };
    return {
      ...newBoard("MOSS 任务"),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "自拟几何图形提示词" },
        ...(withRef ? [{ id: "r1", type: "reference" as const, pos: [0, 140] as [number, number], size: [200, 100] as [number, number], extra: {}, path: "ref.png", sha256: "s", display_name: "ref.png" }] : []),
        {
          id: "t1", type: "task", pos: [300, 0], size: [240, 240], extra: {}, model: modelId,
          size_spec: { tier, ratio, width: null, height: null }, image_ports: withRef ? 1 : 0,
          layer_decomposition: false, transparent_background: false, last_submitted: null,
        },
      ],
      edges: withRef ? [promptEdge, refEdge] : [promptEdge],
    };
  };

  const jsonFetchResponse = (status: number, body: unknown, reqId = "req-moss-test") => {
    const raw = typeof body === "string" ? body : JSON.stringify(body);
    return {
      status,
      headers: { get: (name: string) => (name.toLowerCase() === "x-oneapi-request-id" ? reqId : "application/json") },
      text: async () => raw,
      arrayBuffer: async () => new TextEncoder().encode(raw).buffer,
    };
  };

  it("MOSS 请求构造与 4 组真实脱敏夹具逐字段一致，拒绝未证实字段与越界/非 16 倍数尺寸，并接受官方边界内 custom 像素（#300、#325）", async () => {
    for (const c of MOSS_CASES) {
      const model = findModel(BUILTIN_TABLE, c.modelId)!;
      const fx = loadMossFixture(c.file);
      expect(isRequestShapeImplemented(model)).toBe(true);
      expect(fx.request.method).toBe("POST");
      const text = "自拟几何图形提示词";
      const req = buildGenerationRequest(mossInput(c.modelId, c.size, { text }));
      expect(req.path).toBe(fx.request.path);
      expect(fx.request.path).toBe("/v1/images/generations");
      expect(req.body).toEqual({ ...fx.request.body, prompt: text });
      expect(req.body).toEqual({
        model: c.modelId,
        prompt: text,
        size: `${c.size.width}x${c.size.height}`,
        n: 1,
        response_format: "url",
        output_watermark: { enabled: false },
      });

      // 即使覆盖文件在 fixed_params 注入未证实字段，请求构造也只发白名单字段
      const poisoned = { ...model, fixed_params: { n: 4, watermark: true, response_format: "b64_json", negative_prompt: "x", image: ["data:image/png;base64,AA=="] } };
      expect(buildGenerationRequest(mossInput(c.modelId, c.size, { model: poisoned })).body).toEqual(req.body);
    }

    const fetchSpy = vi.fn(async () => jsonFetchResponse(200, {}));
    const cfg = { baseUrl: "https://gw.test", apiKey: "sk-moss-test", fetch: fetchSpy };
    const baseInput = mossInput("moss-image-base-1.0", { width: 1024, height: 1024 });
    const rejectedExtras: Partial<GenerationInput>[] = [
      { references: [{ mediaType: "image/png", bytes: PNG_1X1 }] },
      { layerDecomposition: true },
      { transparentBackground: true },
      { nativeNegativePrompt: "low quality" },
      { size: { width: 999, height: 999 } }, // 非 16 倍数
      { size: { width: 1024, height: 500 } }, // 非 16 倍数
      { size: { width: 1280, height: 240 } }, // 单边低于 256
      { size: { width: 2064, height: 512 } }, // 单边高于 2048
      { size: { width: 2048, height: 2048 } }, // 总像素超过 2,097,152
      { size: { width: 128, height: 1024 } }, // 单边低于 256（宽高比 8:1 本身未越界）
    ];
    for (const extra of rejectedExtras) {
      await expect(generate(cfg, { ...baseInput, ...extra })).rejects.toMatchObject({ name: "GatewayError", category: "config" });
    }
    expect(fetchSpy).not.toHaveBeenCalled();

    // custom 允许且符合官方边界（16 倍数、边长 256–2048、总像素 ≤ 2,097,152）的非预设像素可进入请求体（不冒充网关实测夹具）
    expect(buildGenerationRequest({ ...baseInput, size: { width: 2048, height: 256 } }).body).toMatchObject({ size: "2048x256" });
    expect(buildGenerationRequest({ ...baseInput, size: { width: 1280, height: 720 } }).body).toMatchObject({ size: "1280x720" });
  });

  it("MOSS 4 组真实脱敏夹具回放端到端：提交文生图、取单 URL、免 Bearer 下载并落盘 result.png，临时 URL 不入任务记录", async () => {
    for (const c of MOSS_CASES) {
      const fx = loadMossFixture(c.file);
      const files = new Map<string, Uint8Array>();
      const calls: { url: string; method: string; auth: string | undefined }[] = [];
      const fetch = vi.fn(async (url: string, init: { method: string; headers: Record<string, string> }) => {
        calls.push({ url, method: init.method, auth: init.headers.Authorization });
        if (init.method === "POST") return jsonFetchResponse(fx.response.status, fx.response.body, fx.response.headers["X-Oneapi-Request-Id"]);
        return {
          status: 200,
          headers: { get: () => "image/png" },
          text: async () => "",
          arrayBuffer: async () => PNG_1X1.slice().buffer,
        };
      });
      const deps = {
        readFile: async (p: string) => { const v = files.get(p); if (!v) throw new Error("ENOENT"); return v; },
        writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
        isFile: async (p: string) => files.has(p),
        fetch,
        now: () => new Date("2026-12-23T08:00:00Z"),
        schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
      };
      const board = mossBoardFor(c.modelId, c.tier, c.ratio);
      const prepared = await prepareJob(deps, { board, table: BUILTIN_TABLE, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
      const written = await writeJob(deps, "/root", prepared.job);
      const res = await executeJob(deps, { job: written, userRoot: "/root", baseUrl: "https://gw.test", apiKey: "sk-moss-test" });

      expect(res.file).toBe("result.png");
      const savedPng = [...files.entries()].find(([p]) => p.endsWith("/result.png"));
      expect(savedPng).toBeDefined();
      expect([...savedPng![1]]).toEqual([...PNG_1X1]);
      expect(calls).toHaveLength(2);
      expect(calls[0]).toMatchObject({ url: "https://gw.test/v1/images/generations", method: "POST", auth: "Bearer sk-moss-test" });
      // 夹具中脱敏后的 URL 为 https://example.invalid/redacted.png；下载请求不带网关 Authorization 头
      expect(calls[1]).toEqual({ url: fx.response.body.data[0].url, method: "GET", auth: undefined });
      expect(JSON.stringify(res.record)).not.toContain("example.invalid");
      expect(res.record.model).toBe(`lzxsvn/${c.modelId}`);
    }
  });

  it("MOSS 严格单图 URL 守卫：空/多/error/b64/非规范 URL 经执行链 invalid_response 且不下载、不落盘、不重发", async () => {
    const good = "https://cdn.example.test/a.png";
    const badBodies: unknown[] = [
      { data: [] },
      { data: [{ url: good }, { url: "https://cdn.example.test/b.png" }] },
      { data: [{ url: "ftp://cdn.example.test/a.png" }] },
      { data: [{ url: "data:image/png;base64,AAAA" }] },
      { data: [{ url: "javascript:alert(1)" }] },
      { data: [{ url: "https://" }] },
      { data: [{ url: "https://a b.test/x" }] },
      { data: [{ url: "" }] },
      { data: [{ url: 123 }] },
      { data: [{}] },
      // Standards 指定非规范地址：WHATWG 会宽容补齐或放行，但 Go 下载端收到原串会失败或请求不同资源
      { data: [{ url: "https:example.test/a.png" }] },
      { data: [{ url: "https:/example.test/a.png" }] },
      { data: [{ url: "http:example.test/a.png" }] },
      { data: [{ url: "https:///example.test/a.png" }] },
      { data: [{ url: "https://example.test/%zz" }] },
      { data: [{ url: "https://example.test/%2" }] },
      { data: [{ url: "https://example.test/%" }] },
      { data: [{ url: "https://example.test/a/../b.png" }] },
      { data: [{ url: "https://example.test\\a.png" }] },
      { data: [{ url: "  https://example.test/a.png" }] },
      { data: [{ url: "https://example.test/a\tb.png" }] },
      { data: [{ url: "HTTPS://example.test/a.png" }] },
      // error / b64_json 自有属性存在即拒（含 null/false/0/""）
      { data: [{ b64_json: "iVBORw0KGgo=" }] },
      { data: [{ url: good, b64_json: "iVBORw0KGgo=" }] },
      { data: [{ url: good, b64_json: null }] },
      { data: [{ url: good, error: { message: "partial failure" } }] },
      { data: [{ url: good, error: null }] },
      { data: [{ url: good, error: false }] },
      { data: [{ url: good, error: 0 }] },
      { data: [{ url: good, error: "" }] },
      { data: [null] },
      { data: {} },
      {},
      [],
    ];
    // 经 run.ts 的 executeJob 执行链验证：解析层失败时真实下载回调 onDownload 与 GET 下载均不得发生
    const runCase = async (body: unknown) => {
      const files = new Map<string, Uint8Array>();
      const fetch = vi.fn(async (_url: string, init: { method: string }) => init.method === "POST"
        ? jsonFetchResponse(200, body)
        : { status: 200, headers: { get: () => "image/png" }, text: async () => "", arrayBuffer: async () => PNG_1X1.slice().buffer });
      const deps = {
        readFile: async (p: string) => files.get(p)!,
        writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
        isFile: async (p: string) => files.has(p),
        fetch,
        now: () => new Date("2026-12-23T08:00:00Z"),
        schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
      };
      const board = mossBoardFor("moss-image-sft-1.0", "1K", "1:1");
      const prepared = await prepareJob(deps, { board, table: BUILTIN_TABLE, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
      const written = await writeJob(deps, "/root", prepared.job);
      const onDownload = vi.fn();
      return { deps, files, fetch, onDownload, args: { job: written, userRoot: "/root", baseUrl: "https://gw.test", apiKey: "sk-moss-test", onDownload } };
    };

    for (const body of badBodies) {
      const c = await runCase(body);
      await expect(executeJob(c.deps, c.args)).rejects.toMatchObject({ name: "GatewayError", category: "invalid_response" });
      expect(c.fetch).toHaveBeenCalledTimes(1);
      expect(c.fetch.mock.calls[0][1].method).toBe("POST");
      expect(c.onDownload).not.toHaveBeenCalled();
      expect([...c.files.keys()].some((p) => p.endsWith("/result.png"))).toBe(false);
    }

    // 正向对照（http:// 规范地址）：同一执行链确实触发下载回调并落盘 result.png
    const okC = await runCase({ data: [{ url: "http://cdn.example.test/a.png" }] });
    const okRes = await executeJob(okC.deps, okC.args);
    expect(okRes.file).toBe("result.png");
    expect(okC.fetch).toHaveBeenCalledTimes(2);
    expect(okC.fetch.mock.calls[1][0]).toBe("http://cdn.example.test/a.png");
    expect(okC.onDownload).toHaveBeenCalledTimes(1);
    expect(okC.files.has([...okC.files.keys()].find((p) => p.endsWith("/result.png"))!)).toBe(true);
  });

  it("MOSS 下载 HTTP 错误、空响应与坏图字节明确失败且不写 result.png，POST 只发一次", async () => {
    const fx = loadMossFixture("moss-base-1k.json");
    for (const dl of [
      { status: 404, bytes: new Uint8Array(0) },
      { status: 200, bytes: new Uint8Array(0) },
      { status: 200, bytes: new Uint8Array([1, 2, 3, 4]) },
    ]) {
      const files = new Map<string, Uint8Array>();
      let postCount = 0;
      const fetch = async (_url: string, init: { method: string }) => {
        if (init.method === "POST") {
          postCount++;
          return jsonFetchResponse(fx.response.status, fx.response.body);
        }
        return { status: dl.status, headers: { get: () => "image/png" }, text: async () => "", arrayBuffer: async () => dl.bytes.slice().buffer };
      };
      const deps = {
        readFile: async (p: string) => files.get(p)!,
        writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
        isFile: async () => true,
        fetch,
        now: () => new Date("2026-12-23T08:00:00Z"),
        schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
      };
      const board = mossBoardFor("moss-image-base-1.0", "1K", "1:1");
      const prepared = await prepareJob(deps, { board, table: BUILTIN_TABLE, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
      const written = await writeJob(deps, "/root", prepared.job);
      await expect(executeJob(deps, { job: written, userRoot: "/root", baseUrl: "https://gw.test", apiKey: "sk-moss-test" })).rejects.toBeInstanceOf(GatewayError);
      expect(postCount).toBe(1);
      expect([...files.keys()].some((p) => p.endsWith("/result.png"))).toBe(false);
    }
  });

  it("MOSS HTTP 错误映射与 API key 脱敏：401/429/400/503/非 JSON/网络异常（#300）", async () => {
    const authBody = loadMossFixture("models-auth-error.json").response.body;
    const apiKey = "sk-secret-moss-key-9999";
    const cases = [
      { status: 401, body: authBody, category: "auth", statusMatch: 401 },
      { status: 403, body: { error: { code: "gw.test", message: "额度不足 https://gw.test/v1" } }, category: "rejected", statusMatch: 403 },
      { status: 401, body: { error: { code: "auth", message: `bad key ${apiKey}` } }, category: "auth", statusMatch: 401, mustRedact: true },
      { status: 429, body: { error: { message: "rate limit exceeded" } }, category: "rate_limited", statusMatch: 429 },
      { status: 400, body: { error: { code: "invalid_field_value", message: "invalid size" } }, category: "rejected", statusMatch: 400 },
      { status: 503, body: { error: { message: "upstream overloaded" } }, category: "server", statusMatch: 503 },
      { status: 200, body: "<html>bad response</html>", category: "invalid_response", statusMatch: 200 },
    ] as const;
    for (const c of cases) {
      const fetch = vi.fn(async () => jsonFetchResponse(c.status, c.body));
      const err = await generate({ baseUrl: "https://gw.test", apiKey, fetch }, mossInput("moss-image-base-1.0", { width: 1024, height: 1024 })).catch((e) => e);
      expect(err).toBeInstanceOf(GatewayError);
      expect(err.category).toBe(c.category);
      expect(err.status).toBe(c.statusMatch);
      expect(err.message).not.toContain("gw.test");
      expect(err.message).not.toContain(apiKey);
      if ("mustRedact" in c && c.mustRedact) expect(err.message).toContain("[REDACTED]");
      expect(fetch).toHaveBeenCalledTimes(1); // 生成层对 429/5xx 也不自动重发（429 退避由运行器统一管）
    }

    const netFetch = vi.fn(async () => { throw new Error(`dial failed for ${apiKey}`); });
    const netErr = await generate({ baseUrl: "https://gw.test", apiKey, fetch: netFetch }, mossInput("moss-image-base-1.0", { width: 1024, height: 1024 })).catch((e) => e);
    expect(netErr.category).toBe("network");
    expect(netErr.message).not.toContain(apiKey);
  });

  it("MOSS taskView 就绪/发现交集/参考图提交前拦截与就绪原因一致（#300）", async () => {
    const discovery = { source: "live" as const, ids: ["moss-image-base-1.0", "moss-image-sft-1.0"], fetchedAt: "2026-12-23T00:00:00Z" };
    const facts = { discovery, missingNodes: new Set<string>(), alphaByNode: new Map<string, boolean>(), concurrency: 2 };
    const okBoard = mossBoardFor("moss-image-base-1.0", "1K", "1:1");
    const okView = taskView(okBoard, BUILTIN_TABLE, "t1", facts)!;
    expect(okView.reasons).toEqual([]);
    expect(okView.model).toEqual({ state: "ok", label: "MOSS Base 1.0" });
    expect(okView.size).toEqual({ width: 1024, height: 1024 });
    expect(okView.toggles).toEqual({
      transparentBackground: { canEnable: false, hint: "模型不支持透明背景" },
      layerDecomposition: { canEnable: false, hint: "模型不支持拆分图层" },
    });
    expect(submissionBlockers(okBoard, BUILTIN_TABLE, "t1")).toEqual([]);
    expect(requestPreviewOf(okBoard, BUILTIN_TABLE, "t1")?.body).toEqual({
      model: "moss-image-base-1.0",
      prompt: "自拟几何图形提示词",
      size: "1024x1024",
      n: 1,
      response_format: "url",
      output_watermark: { enabled: false },
    });

    // 网关发现列表未命中 MOSS：任务视图与就绪原因明确禁用
    const noDiscovery = { ...facts, discovery: { source: "live" as const, ids: ["doubao-seedream-5-0-flash-260915"], fetchedAt: "2026-12-23T00:00:00Z" } };
    const missingView = taskView(okBoard, BUILTIN_TABLE, "t1", noDiscovery)!;
    expect(missingView.model.state).toBe("notFromGateway");
    expect(missingView.reasons.some((r) => r.kind === "modelNotFromGateway")).toBe(true);

    // 官方支持的 16:9（预设）与 custom 范围内非预设比例不再误报尺寸原因
    for (const ratio of ["16:9", "5:4"]) {
      const okRatioBoard: Board = { ...okBoard, nodes: okBoard.nodes.map((n) => (n.id === "t1" && n.type === "task" ? { ...n, size_spec: { tier: "1K", ratio, width: null, height: null } } : n)) };
      expect(taskView(okRatioBoard, BUILTIN_TABLE, "t1", facts)!.reasons.some((r) => r.kind === "sizeUnsupported")).toBe(false);
    }
    // 超出 custom 宽高比上下限的比例仍解析不出像素：尺寸原因标红
    const badRatioBoard: Board = { ...okBoard, nodes: okBoard.nodes.map((n) => (n.id === "t1" && n.type === "task" ? { ...n, size_spec: { tier: "1K", ratio: "99:1", width: null, height: null } } : n)) };
    expect(taskView(badRatioBoard, BUILTIN_TABLE, "t1", facts)!.reasons.some((r) => r.kind === "sizeUnsupported")).toBe(true);
    expect(submissionBlockers(badRatioBoard, BUILTIN_TABLE, "t1").some((r) => r.kind === "sizeUnsupported")).toBe(true);

    // 旧画板/粘贴绕过连线守卫带入 1 张参考图：节点原因、提交前拦截与 prepareJob 三处一致拦下，且不发网络请求
    const refBoard = mossBoardFor("moss-image-sft-1.0", "1K", "1:1", true);
    const refView = taskView(refBoard, BUILTIN_TABLE, "t1", facts)!;
    expect(refView.reasons).toContainEqual(expect.objectContaining({ kind: "imageEditUnsupported", category: "error", text: "模型不支持图片编辑" }));
    expect(submissionBlockers(refBoard, BUILTIN_TABLE, "t1").some((r) => r.kind === "imageEditUnsupported")).toBe(true);
    const localDeps = {
      readFile: async () => PNG_1X1,
      writeNewFile: async () => undefined,
      isFile: async () => true,
      fetch: async () => jsonFetchResponse(200, {}),
      now: () => new Date("2026-12-23T08:00:00Z"),
      schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    };
    await expect(prepareJob(localDeps, { board: refBoard, table: BUILTIN_TABLE, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" })).rejects.toThrow("模型不支持图片编辑");

    // 真实提交执行入口 runner.submit：若参考图拦截守卫失效并入队，会进入 writeJob/executeJob 触发写盘与 POST
    // （参考文件已预置在 files 中，排除本地读图失败掩盖 fetch 的干扰），因此这里的 spy 均为有效守卫
    const files = new Map<string, Uint8Array>([["/root/ref.png", PNG_1X1]]);
    const writeNewFile = vi.fn(async (p: string, data: Uint8Array) => { files.set(p, data); });
    const runnerFetch = vi.fn(async (_url: string, init: { method: string }) => init.method === "POST"
      ? jsonFetchResponse(200, loadMossFixture("moss-sft-1k.json").response.body)
      : { status: 200, headers: { get: () => "image/png" }, text: async () => "", arrayBuffer: async () => PNG_1X1.slice().buffer });
    const runnerDeps = {
      readFile: async (p: string) => files.get(p)!,
      writeNewFile,
      isFile: async (p: string) => files.has(p),
      fetch: runnerFetch,
      now: () => new Date("2026-12-23T08:00:00Z"),
      schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    };
    const apply = vi.fn();
    const runner = createRunner({ deps: runnerDeps, apply, log: vi.fn(), concurrency: 1 });
    const target = { boardKey: "k-moss-ref", boardFile: "moss.ugcboard.json", userRoot: "/root", table: BUILTIN_TABLE, baseUrl: "https://gw.test", apiKey: "sk-moss-test" };
    const problems = await runner.submit(target, refBoard, ["t1"], { t1: 1 });
    expect(problems).toEqual(["模型不支持图片编辑"]);
    expect(runnerFetch).not.toHaveBeenCalled();
    expect(writeNewFile).not.toHaveBeenCalled();
    expect(runner.getSnapshot().pending("k-moss-ref")).toBe(0);
  });

  const QWEN35_FIXTURE_DIR = resolve(__dirname, "../../../contracts/fixtures/2026-12-30-team-gateway-qwen-image-3-5");
  const loadQwen35Fixture = (file: string): any => JSON.parse(readFileSync(resolve(QWEN35_FIXTURE_DIR, file), "utf-8"));

  // 真实 PNG 字节：1×1 RGB、1×1 RGBA(alpha=128 / 完全不透明 255)、11×1 超比例、8001×1000 超单边，以及 10 张彼此不同的真实 RGB PNG。
  const pngBase64Bytes = (text: string): Uint8Array => Uint8Array.from(Buffer.from(text, "base64"));
  const OVERSIZED_EDGE_PNG = readFileSync(resolve(__dirname, "testing/fixtures/qwen-8001x1000.png"));
  const TOO_LARGE_PNG = new Uint8Array(10_485_761);
  TOO_LARGE_PNG.set(PNG_1X1_OPAQUE);
  const TEN_DISTINCT_PNGS = [
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNgSDkBAAGUAS3P+bxAAAAAAElFTkSuQmCC",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMQSTkBAAHQAUHAZ3dkAAAAAElFTkSuQmCC",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPQSDkBAAIMAVU49sN1AAAAAElFTkSuQmCC",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOwSTkBAAJIAWnwwxvUAAAAAElFTkSuQmCC",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGMISDkBAAKEAX1NusKWAAAAAElFTkSuQmCC",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNISTkBAALAAZGBrUpAAAAAAElFTkSuQmCC",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGOoSDkBAAL8AaV79CN0AAAAAElFTkSuQmCC",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPoSTkBAAM4AblT1yVbAAAAAElFTkSuQmCC",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGNYkHICAAN0Ac3skRpdAAAAAElFTkSuQmCC",
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGPYknICAAOwAeFsn08QAAAAAElFTkSuQmCC",
  ].map(pngBase64Bytes);

  const qwen35Board = (referencePaths: string[] = [], transparent = false, modelId = "qwen-image-3.5"): Board => {
    const nodes: Board["nodes"] = [
      { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "自拟几何图形提示词" },
      ...referencePaths.map((path, i) => ({
        id: "r" + (i + 1), type: "reference" as const, pos: [0, 140] as [number, number], size: [200, 100] as [number, number],
        extra: {}, path, sha256: "s" + (i + 1), display_name: path,
      })),
      {
        id: "t1", type: "task", pos: [300, 0], size: [240, 240], extra: {}, model: modelId,
        size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: referencePaths.length,
        layer_decomposition: false, transparent_background: transparent, last_submitted: null,
      },
    ];
    const edges: BoardEdge[] = [
      { from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} },
      ...referencePaths.map((_, i) => ({
        from: ["r" + (i + 1), "out"], to: ["t1", "image:" + i], source_layer: null, region: null, system: false, extra: {},
      } as BoardEdge)),
    ];
    return { ...newBoard("Qwen 3.5"), nodes, edges };
  };

  const qwen35Input = (model: GenerationInput["model"], overrides: Partial<GenerationInput> = {}): GenerationInput => ({
    model, text: "自拟几何图形提示词", nativeNegativePrompt: null, size: { width: 1024, height: 1024 }, references: [], ...overrides,
  });

  const poisonedQwen35Table = () => {
    const model = findModel(BUILTIN_TABLE, "qwen-image-3.5")!;
    const poisoned = JSON.parse(JSON.stringify(model));
    poisoned.request_shape = "qwen_images_edits";
    poisoned.fixed_params = { watermark: true };
    poisoned.workflows.text_to_image.max_references = 1;
    poisoned.workflows.image_edit.max_references = 11;
    for (const wf of [poisoned.workflows.text_to_image, poisoned.workflows.image_edit]) {
      wf.supports_negative_prompt = "supported";
      wf.inline_negative_prompt = true;
    }
    poisoned.region_hint = { highlight_overlay: "supported", marked_image: "supported", bbox_tag: "supported" };
    poisoned.region_hint_phrasing.highlight_overlay = { zh: "区域提示", en: "region hint" };
    poisoned.workflows.image_edit.layer_decomposition = "supported";
    poisoned.workflows.text_to_image.layer_decomposition = "supported";
    poisoned.workflows.image_edit.text_recognition = "supported";
    const looseRule = {
      ...model.input_image_rule, formats: ["png", "jpeg"], max_bytes: 20_000_000,
      max_total_pixels: 100_000_000, min_aspect_ratio: 0.01, max_aspect_ratio: 20, max_edge: 9000,
    };
    poisoned.input_image_rule = looseRule;
    poisoned.workflows.image_edit.input_image_rule = { ...looseRule, formats: ["png", "jpeg", "webp"], max_edge: 9001 };
    const { table, error } = effectiveTable(JSON.stringify({ format_version: BUILTIN_TABLE.format_version, models: [poisoned] }));
    expect(error).toBeNull();
    return table;
  };

  it("qwen-image-3.5 请求构造与真实夹具逐字段一致：固定 watermark:false、负向例外、实测尺寸与 10 张互异参考图顺序（#375）", () => {
    const model = findModel(BUILTIN_TABLE, "qwen-image-3.5")!;
    expect(model.request_shape).toBe(QWEN_IMAGE_35_SHAPE);
    expect(isRequestShapeImplemented(model)).toBe(true);
    expect(isQwenImage35Shape(model)).toBe(true);
    const prompt = "自拟几何图形提示词";
    const base = qwen35Input(model);
    const t2i = loadQwen35Fixture("qwen-image-3-5-text-1k.json");
    const req = buildGenerationRequest(base);
    expect(req.path).toBe("/v1/images/generations");
    expect(req.body).toEqual({ ...t2i.request.body, prompt });
    expect(req.body).toEqual({ model: "qwen-image-3.5", prompt, n: 1, size: "1024x1024", watermark: false });
    expect("negative_prompt" in req.body).toBe(false);

    // 水印只证明 false：任务里遗留 watermark:true 或 fixed_params 注入 true 都不会改变请求体。
    const requestedWatermark = buildGenerationRequest(qwen35Input(model, { outputOptions: { ...defaultOutputOptions(model), watermark: true } }));
    expect(requestedWatermark.body.watermark).toBe(false);
    const poisoned = { ...model, fixed_params: { watermark: true, negative_prompt: "x", force_rgba: true, response_format: "b64_json", output_format: "webp" } };
    expect(buildGenerationRequest(qwen35Input(poisoned)).body).toEqual(req.body);
    const taskNode = qwen35Board().nodes.find((n): n is TaskNode => n.type === "task" && n.id === "t1")!;
    expect(taskParamsSummary({ ...taskNode, output_options: { output_format: "jpeg", response_format: "b64_json", watermark: true } }, poisoned)).toBeNull();
    expect(taskParamsSummary(taskNode, model)).toBeNull();

    // 3.5 不开放内联负向入口；构造器拒绝原生负向，3.0 系列仍走原形态。
    expect(() => buildGenerationRequest(qwen35Input(model, { nativeNegativePrompt: "x" }))).toThrowError(/不支持原生负向/);
    const legacy = findModel(BUILTIN_TABLE, "qwen-image-3.0-pro")!;
    expect(legacy.request_shape).toBe("qwen_images_edits");
    expect(buildGenerationRequest(qwen35Input(legacy, { nativeNegativePrompt: "bad" })).body).toMatchObject({ model: "qwen-image-3.0-pro", negative_prompt: "bad" });

    const tFx = loadQwen35Fixture("qwen-image-3-5-transparent-1k.json");
    const transparent = buildGenerationRequest(qwen35Input(model, { transparentBackground: true }));
    expect(transparent.body).toEqual({ ...tFx.request.body, prompt });
    expect(transparent.body).toMatchObject({ watermark: false, force_rgba: true });

    const refs = TEN_DISTINCT_PNGS.map((bytes) => ({ mediaType: "image/png", bytes }));
    expect(() => buildGenerationRequest(qwen35Input(model, { references: [{ mediaType: "image/jpeg", bytes: JPEG_1X1 }] }))).toThrowError(/参考图不合规/);
    const expectedImages = refs.map((r) => "data:image/png;base64," + Buffer.from(r.bytes).toString("base64"));
    const oneFx = loadQwen35Fixture("qwen-image-3-5-edit-1ref-1k.json");
    const oneBody = buildGenerationRequest(qwen35Input(model, { references: [refs[0]] })).body;
    expect(oneBody).toEqual({ ...oneFx.request.body, prompt, image: [expectedImages[0]] });
    const tenFx = loadQwen35Fixture("qwen-image-3-5-edit-10refs-1k.json");
    const tenBody = buildGenerationRequest(qwen35Input(model, { references: refs })).body;
    expect(tenBody.image).toEqual(expectedImages);
    expect(new Set(tenBody.image as string[]).size).toBe(10);
    expect({ ...tenBody, image: (tenBody.image as string[]).map(() => "[REDACTED_IMAGE]") }).toEqual({ ...tenFx.request.body, prompt });
    expect(() => buildGenerationRequest(qwen35Input(model, { references: [...refs, refs[0]] }))).toThrowError(/参考图最多 10 张/);

    const twoK = loadQwen35Fixture("qwen-image-3-5-text-2k.json");
    expect(buildGenerationRequest(qwen35Input(model, { size: { width: 1536, height: 1536 } })).body).toEqual({ ...twoK.request.body, prompt });
    // 只开放实测点：编辑 2K、非预设比例与文生图 4:3 都在请求构造前 config 拒绝。
    const rejectedSizes: Partial<GenerationInput>[] = [
      { references: [refs[0]], size: { width: 1536, height: 1536 } },
      { size: { width: 1152, height: 864 } },
    ];
    for (const overrides of rejectedSizes) {
      expect(() => buildGenerationRequest(qwen35Input(model, overrides))).toThrowError(GatewayError);
      try {
        buildGenerationRequest(qwen35Input(model, overrides));
      } catch (e) {
        expect((e as GatewayError).category).toBe("config");
      }
    }

    // 参考图规则：仅 PNG；单边 8000 独立约束（10000×1000 超过单边，但总像素未超 6400 万）。
    const rule = inputImageRuleOf(model, "image_edit");
    expect(rule.formats).toEqual(["png"]);
    expect(imageRuleViolations({ format: "jpeg", width: 1024, height: 1024, bytes: 100 }, rule).join("；")).toContain("格式 JPEG 不受支持");
    expect(imageRuleViolations({ format: "png", width: 10000, height: 1000, bytes: 100 }, rule).join("；")).toContain("最长边 10000 px 超过上限 8000 px");
    expect(imageRuleViolations({ format: "png", width: 1024, height: 1024, bytes: 10485761 }, rule).join("；")).toContain("超过上限 10.0 MB");
    expect(planFit({ format: "png", width: 10000, height: 1000, bytes: 100, hasAlpha: false }, rule)).toMatchObject({ width: 8000, height: 800, format: "png", resized: true });
    expect(imageRuleViolations({ format: "png", width: 8000, height: 800, bytes: 100 }, rule)).toEqual([]);
  });

  it("fitImage 整数尺寸同时满足单边、像素与比例约束：横向/纵向 10:1 边界及超体积缩放不越界（#375）", async () => {
    const rule = inputImageRuleOf(findModel(BUILTIN_TABLE, "qwen-image-3.5")!, "image_edit");
    for (const [width, height] of [[10780, 1078], [1078, 10780]] as const) {
      const plan = planFit({ format: "png", width, height, bytes: 100, hasAlpha: false }, rule);
      expect(plan).not.toBeNull();
      expect(Math.max(plan!.width, plan!.height)).toBeLessThanOrEqual(8000);
      expect(plan!.width * plan!.height).toBeLessThanOrEqual(64_000_000);
      expect(imageRuleViolations({ format: "png", bytes: 100, width: plan!.width, height: plan!.height }, rule)).toEqual([]);
    }
    const byteRule = { ...rule, max_bytes: 10_000 };
    const calls: { width: number; height: number; format: string }[] = [];
    const out = await encodeWithin({ width: 8000, height: 800, format: "png", resized: false }, byteRule, false, async (width, height, format) => {
      calls.push({ width, height, format });
      return new Uint8Array(calls.length === 1 ? 11_445 : 100);
    });
    expect(calls[0]).toEqual({ width: 8000, height: 800, format: "png" });
    expect(out.width).toBeLessThan(8000);
    expect(out.height).toBeLessThan(800);
    expect(imageRuleViolations({ format: out.format, bytes: out.bytes.length, width: out.width, height: out.height }, byteRule)).toEqual([]);
  });

  it("旧模型常规参考图仍按模型级规则拟合：Qwen 3.0/3.0 Pro 的编辑工作流收紧不改 2048×2048 快照与 POST 字节（#375）", async () => {
    const original = encodeSolidPng(2048, 2048);
    for (const id of ["qwen-image-3.0", "qwen-image-3.0-pro"] as const) {
      const override = JSON.parse(JSON.stringify(findModel(BUILTIN_TABLE, id)!));
      override.input_image_rule.max_total_pixels = 4_194_304;
      override.workflows.image_edit.input_image_rule = { ...override.input_image_rule, max_total_pixels: 1_048_576 };
      const { table, error } = effectiveTable(JSON.stringify({ format_version: BUILTIN_TABLE.format_version, models: [override] }));
      expect(error).toBeNull();
      const model = findModel(table, id)!;
      expect(model.input_image_rule.max_total_pixels).toBe(4_194_304);
      expect(inputImageRuleOf(model, "image_edit").max_total_pixels).toBe(1_048_576);

      const files = new Map<string, Uint8Array>([["/root/ref.png", original]]);
      const encodeCalls: { width: number; height: number; format: string }[] = [];
      const codec: ImageCodec = {
        async decode(bytes) {
          const decoded = await realTestImageCodec.decode(bytes);
          return {
            width: decoded.width, height: decoded.height, hasAlpha: () => decoded.hasAlpha(),
            encode: async (width, height, format) => {
              encodeCalls.push({ width, height, format });
              return encodeSolidPng(width, height);
            },
            close: () => decoded.close(),
          };
        },
      };
      const fetch = vi.fn(async (_url: string, init: { method: string; body?: string }) => {
        if (init.method === "POST") {
          return jsonFetchResponse(200, { metadata: { output: { choices: [{ message: { content: [{ image: "https://cdn.example.test/out.png" }] } }] } } });
        }
        return { status: 200, headers: { get: () => "image/png" }, text: async () => "", arrayBuffer: async () => PNG_1X1_OPAQUE.slice().buffer };
      });
      const deps = {
        readFile: async (p: string) => { const v = files.get(p); if (!v) throw new Error("ENOENT"); return v; },
        writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
        isFile: async (p: string) => files.has(p),
        imageCodec: codec,
        fetch,
        now: () => new Date("2026-12-30T08:00:00Z"),
        schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
      };
      const prepared = await prepareJob(deps, { board: qwen35Board(["ref.png"], false, id), table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
      expect(encodeCalls).toEqual([]);
      expect(prepared.job.plan.references[0].bytes).toEqual(original);
      const written = await writeJob(deps, "/root", prepared.job);
      const snapKey = [...files.keys()].find((k) => k.endsWith("/reference-1.png"))!;
      expect(files.get(snapKey)).toEqual(original);
      const executed = await executeJob(deps, { job: written, userRoot: "/root", baseUrl: "https://gw.test", apiKey: "sk-legacy-test" });
      expect(executed.file).toBe("result.png");
      const post = fetch.mock.calls.find(([, init]) => init.method === "POST");
      const { image } = JSON.parse(post![1].body!) as { image: string[] };
      expect(image).toHaveLength(1);
      const postedBytes = Uint8Array.from(Buffer.from(image[0].slice(image[0].indexOf(",") + 1), "base64"));
      expect(postedBytes).toEqual(original);
      const decoded = await realTestImageCodec.decode(postedBytes);
      try { expect([decoded.width, decoded.height]).toEqual([2048, 2048]); } finally { decoded.close(); }
    }
  });

  it("qwen-image-3.5 只读顶层 data[0].url：空/多/畸形/非法 URL、顶层与 data[0] 自有 error/b64_json 与 metadata 合法图均不能掩盖，且不下载、不落盘、不重发 POST（#375）", async () => {
    const good = "https://cdn.example.test/a.png";
    const validMetadata = { metadata: { output: { choices: [{ message: { content: [{ type: "image", image: "https://metadata.example.test/valid.png" }] } }] } } };
    const badBodies: unknown[] = [
      {}, [], { data: [] }, { data: {} }, { data: "x" }, { data: [null] },
      { data: [{ url: good }, { url: "https://cdn.example.test/b.png" }] },
      validMetadata,
      { ...validMetadata, data: [] },
      { ...validMetadata, data: [{ url: "ftp://cdn.example.test/a.png" }] },
      { data: [{ url: "https://" }] },
      { data: [{ url: "http://" }] },
      { data: [{ url: "https:///example.test/a.png" }] },
      { data: [{ url: "https:example.test/a.png" }] },
      { data: [{ url: "https:/example.test/a.png" }] },
      { data: [{ url: "ftp://cdn.example.test/a.png" }] },
      { data: [{ url: "data:image/png;base64,AAAA" }] },
      { data: [{ url: "javascript:alert(1)" }] },
      { data: [{ url: "https://a b.test/x" }] },
      { data: [{ url: "https://example.test/%zz" }] },
      { data: [{ url: "https://example.test/a/../b.png" }] },
      { data: [{ url: "  https://example.test/a.png" }] },
      { data: [{ url: "https://example.test/a\tb.png" }] },
      { data: [{ url: "" }] }, { data: [{ url: 123 }] }, { data: [{}] },
      { data: [{ b64_json: "iVBORw0KGgo=" }] },
      { data: [{ url: good, b64_json: "iVBORw0KGgo=" }] },
      { data: [{ url: good, b64_json: null }] },
      { data: [{ url: good, error: { message: "partial" } }] },
      { data: [{ url: good, error: null }] },
      { data: [{ url: good, error: false }] },
      { data: [{ url: good }], error: null },
      { data: [{ url: good }], error: { message: "partial" } },
      { data: [{ url: good }], error: false },
      { data: [{ url: good }], error: 0 },
      { data: [{ url: good }], error: "" },
      { data: [{ url: good }], b64_json: null },
      { data: [{ url: good }], b64_json: false },
      { data: [{ url: good }], b64_json: 0 },
      { data: [{ url: good }], b64_json: "" },
      { data: [{ url: good }], b64_json: "iVBORw0KGgo=" },
    ];
    const runCase = async (body: unknown, downloadBytes: Uint8Array = PNG_1X1_OPAQUE) => {
      const files = new Map<string, Uint8Array>();
      const fetch = vi.fn(async (_url: string, init: { method: string }) => init.method === "POST"
        ? jsonFetchResponse(200, body)
        : { status: 200, headers: { get: () => "image/png" }, text: async () => "", arrayBuffer: async () => downloadBytes.slice().buffer });
      const deps = {
        readFile: async (p: string) => files.get(p)!,
        writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
        isFile: async (p: string) => files.has(p),
        imageCodec: realTestImageCodec,
        fetch,
        now: () => new Date("2026-12-30T08:00:00Z"),
        schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
      };
      const prepared = await prepareJob(deps, { board: qwen35Board(), table: BUILTIN_TABLE, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
      const written = await writeJob(deps, "/root", prepared.job);
      const onDownload = vi.fn();
      return { deps, files, fetch, onDownload, args: { job: written, userRoot: "/root", baseUrl: "https://gw.test", apiKey: "sk-qwen-test", onDownload } };
    };

    for (const body of badBodies) {
      const c = await runCase(body);
      await expect(executeJob(c.deps, c.args)).rejects.toMatchObject({ name: "GatewayError", category: "invalid_response" });
      expect(c.fetch).toHaveBeenCalledTimes(1);
      expect(c.fetch.mock.calls[0][1].method).toBe("POST");
      expect(c.onDownload).not.toHaveBeenCalled();
      expect([...c.files.keys()].some((p) => p.endsWith("/result.png"))).toBe(false);
    }

    // 真实脱敏夹具回放：只读顶层 data[0].url；metadata 里的图即使被改成别的地址也不影响下载目标。
    const t2i = loadQwen35Fixture("qwen-image-3-5-text-1k.json");
    const poisoned = JSON.parse(JSON.stringify(t2i.response.body));
    poisoned.metadata.output.choices[0].message.content[0].image = "https://metadata.invalid/ignored.png";
    const files = new Map<string, Uint8Array>();
    const calls: { url: string; method: string; auth: string | undefined }[] = [];
    const fetch = vi.fn(async (url: string, init: { method: string; headers: Record<string, string> }) => {
      calls.push({ url, method: init.method, auth: init.headers?.Authorization });
      if (init.method === "POST") return jsonFetchResponse(t2i.response.status, poisoned, t2i.response.headers["X-Oneapi-Request-Id"]);
      return { status: 200, headers: { get: () => "image/png" }, text: async () => "", arrayBuffer: async () => PNG_1X1_OPAQUE.slice().buffer };
    });
    const deps = {
      readFile: async (p: string) => files.get(p)!,
      writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
      isFile: async (p: string) => files.has(p),
      imageCodec: realTestImageCodec,
      fetch,
      now: () => new Date("2026-12-30T08:00:00Z"),
      schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    };
    const prepared = await prepareJob(deps, { board: qwen35Board(), table: BUILTIN_TABLE, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
    const written = await writeJob(deps, "/root", prepared.job);
    const res = await executeJob(deps, { job: written, userRoot: "/root", baseUrl: "https://gw.test", apiKey: "sk-qwen-test" });
    expect(res.file).toBe("result.png");
    expect(calls).toHaveLength(2);
    expect(calls[0]).toMatchObject({ url: "https://gw.test/v1/images/generations", method: "POST", auth: "Bearer sk-qwen-test" });
    expect(calls[1]).toEqual({ url: t2i.response.body.data[0].url, method: "GET", auth: undefined });
    expect(JSON.stringify(res.record)).not.toContain("example.invalid");
    expect(res.record.model).toBe("lzxsvn/qwen-image-3.5");

    // data-only 成功：没有 metadata 也能下载落盘。
    const dataOnly = await runCase({ data: [{ url: good }] });
    const dataOnlyRes = await executeJob(dataOnly.deps, dataOnly.args);
    expect(dataOnlyRes.file).toBe("result.png");
    expect(dataOnly.fetch).toHaveBeenCalledTimes(2);
    expect(dataOnly.fetch.mock.calls[1][0]).toBe(good);

    // 普通输出必须经 imageCodec 真正解码：真实 8 字节 PNG 头（可过魔数嗅探）仍 invalid_response，不落盘、不重发 POST。
    const truncated = await runCase({ data: [{ url: good }] }, PNG_1X1_OPAQUE.slice(0, 8));
    await expect(executeJob(truncated.deps, truncated.args)).rejects.toMatchObject({ name: "GatewayError", category: "invalid_response" });
    expect(truncated.fetch.mock.calls.filter((c) => c[1].method === "POST")).toHaveLength(1);
    expect(truncated.fetch.mock.calls.filter((c) => c[1].method === "GET")).toHaveLength(1);
    expect([...truncated.files.keys()].some((p) => p.endsWith("/result.png"))).toBe(false);
  });

  it("qwen-image-3.5 透明范围：文生图 RGBA 成功，RGB 与 colorType=6 全不透明 RGBA 均被真实 alpha 守卫拒绝，图片编辑透明在界面与提交前关闭（#375）", async () => {
    const model = findModel(BUILTIN_TABLE, "qwen-image-3.5")!;
    const override = {
      ...model,
      request_shape: "qwen_images_edits",
      fixed_params: { watermark: true },
      workflows: {
        text_to_image: { ...model.workflows.text_to_image, transparent_max_edge: 1536 },
        image_edit: { ...model.workflows.image_edit, transparent_rule: "native" },
      },
    };
    const { table, error } = effectiveTable(JSON.stringify({ format_version: BUILTIN_TABLE.format_version, models: [override] }));
    expect(error).toBeNull();
    const overridden = findModel(table, model.model_id)!;
    expect(overridden.request_shape).toBe(QWEN_IMAGE_35_SHAPE);
    expect(supportsWatermarkParam(overridden)).toBe(false);
    expect(buildGenerationRequest(qwen35Input(overridden)).body).toMatchObject({ model: "qwen-image-3.5", size: "1024x1024", watermark: false });
    const ref = { mediaType: "image/png", bytes: PNG_1X1_OPAQUE };
    expect(() => buildGenerationRequest(qwen35Input(overridden, { references: [ref], transparentBackground: true }))).toThrowError(/当前工作流不支持透明背景/);
    expect(() => buildGenerationRequest(qwen35Input(overridden, { size: { width: 1536, height: 1536 }, transparentBackground: true }))).toThrowError(/透明背景仅支持 1024×1024 尺寸/);

    const editBoard = qwen35Board(["ref.png"], true);
    const editFacts = {
      discovery: { source: "live" as const, ids: ["qwen-image-3.5"], fetchedAt: "2026-12-30T00:00:00Z" },
      missingNodes: new Set<string>(),
      alphaByNode: new Map<string, boolean>([["r1", false]]),
      concurrency: 3,
    };
    const editView = taskView(editBoard, table, "t1", editFacts)!;
    expect(editView.reasons).toContainEqual(expect.objectContaining({ kind: "transparentUnsupported" }));
    expect(taskPorts(qwen35Board(["ref.png"], false), BUILTIN_TABLE, "t1").transparentBackground).toBe(false);
    expect(taskPorts(qwen35Board(), BUILTIN_TABLE, "t1").transparentBackground).toBe(true);

    const editFiles = new Map<string, Uint8Array>([["/root/ref.png", PNG_1X1_OPAQUE]]);
    const editFetch = vi.fn(async () => jsonFetchResponse(200, {}));
    const editDeps = {
      readFile: async (p: string) => editFiles.get(p)!,
      writeNewFile: async (p: string, data: Uint8Array) => { editFiles.set(p, data); },
      isFile: async (p: string) => editFiles.has(p),
      imageCodec: realTestImageCodec,
      fetch: editFetch,
      now: () => new Date("2026-12-30T08:00:00Z"),
      schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    };
    await expect(prepareJob(editDeps, { board: editBoard, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" })).rejects.toThrow("当前工作流不支持透明背景");
    expect(editFetch).not.toHaveBeenCalled();

    const textBoard = qwen35Board([], true);
    const textFacts = { ...editFacts, alphaByNode: new Map<string, boolean>() };
    const textView = taskView(textBoard, BUILTIN_TABLE, "t1", textFacts)!;
    expect(textView.reasons.some((r) => r.kind === "transparentUnsupported")).toBe(false);
    const largeBoard = qwen35Board([], true);
    const largeTask = largeBoard.nodes.find((n) => n.id === "t1");
    if (!largeTask || largeTask.type !== "task") throw new Error("缺少任务节点");
    largeTask.size_spec = { tier: "2K", ratio: "1:1", width: null, height: null };
    const largeView = taskView(largeBoard, table, "t1", textFacts)!;
    expect(largeView.size).toEqual({ width: 1536, height: 1536 });
    expect(largeView.reasons).toContainEqual(expect.objectContaining({ kind: "transparentUnsupported", text: "透明背景仅支持 1024×1024 尺寸" }));

    await expect(prepareJob(editDeps, { board: largeBoard, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" }))
      .rejects.toThrow("透明背景仅支持 1024×1024 尺寸");

    const transparentCase = (downloadBytes: Uint8Array) => {
      const files = new Map<string, Uint8Array>();
      const fetch = vi.fn(async (_url: string, init: { method: string; body?: string }) => init.method === "POST"
        ? jsonFetchResponse(200, { data: [{ url: "https://cdn.example.test/transparent.png" }] })
        : { status: 200, headers: { get: () => "image/png" }, text: async () => "", arrayBuffer: async () => downloadBytes.slice().buffer });
      const deps = {
        readFile: async (p: string) => files.get(p)!,
        writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
        isFile: async (p: string) => files.has(p),
        imageCodec: realTestImageCodec,
        fetch,
        now: () => new Date("2026-12-30T08:00:00Z"),
        schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
      };
      return { files, fetch, deps };
    };

    const rgba = transparentCase(PNG_1X1_RGBA_ALPHA);
    const prepared = await prepareJob(rgba.deps, { board: textBoard, table: BUILTIN_TABLE, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
    expect(prepared.job.input.transparentBackground).toBe(true);
    const written = await writeJob(rgba.deps, "/root", prepared.job);
    const res = await executeJob(rgba.deps, { job: written, userRoot: "/root", baseUrl: "https://gw.test", apiKey: "sk-qwen-test" });
    expect(res.file).toBe("result.png");
    const postCall = rgba.fetch.mock.calls.find((c) => c[1].method === "POST")!;
    const postBody = JSON.parse(postCall[1].body!);
    expect(postBody).toMatchObject({ model: "qwen-image-3.5", force_rgba: true, size: "1024x1024", n: 1, watermark: false });
    expect("negative_prompt" in postBody).toBe(false);

    for (const bytes of [PNG_1X1_OPAQUE, PNG_1X1_RGBA_OPAQUE]) {
      const opaque = transparentCase(bytes);
      const opaquePrepared = await prepareJob(opaque.deps, { board: textBoard, table: BUILTIN_TABLE, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
      const opaqueWritten = await writeJob(opaque.deps, "/root", opaquePrepared.job);
      await expect(executeJob(opaque.deps, { job: opaqueWritten, userRoot: "/root", baseUrl: "https://gw.test", apiKey: "sk-qwen-test" }))
        .rejects.toMatchObject({ name: "GatewayError", category: "invalid_response" });
      expect(opaque.fetch.mock.calls.filter((c) => c[1].method === "POST")).toHaveLength(1);
      expect(opaque.fetch.mock.calls.filter((c) => c[1].method === "GET")).toHaveLength(1);
      expect([...opaque.files.keys()].some((p) => p.endsWith("/result.png"))).toBe(false);
    }
  });

  it("qwen-image-3.5 合法覆盖只能收紧尺寸：1024×512、768×768、自定义与编辑 1536 在视图、提交、重跑、构造器均被拦（#375）", async () => {
    const model = findModel(BUILTIN_TABLE, "qwen-image-3.5")!;
    const poisonedRule = {
      tiers: { "1K": { "1:1": [1024, 1024] as [number, number], "1:2": [1024, 512] as [number, number], "3:4": [768, 768] as [number, number] }, "2K": { "1:1": [1536, 1536] as [number, number] } },
      custom: { min_total_pixels: 1, max_total_pixels: 100_000_000, min_aspect_ratio: 0.01, max_aspect_ratio: 100 },
    };
    const override = {
      ...model,
      request_shape: "qwen_images_edits",
      workflows: {
        text_to_image: { ...model.workflows.text_to_image, size_rule: poisonedRule },
        image_edit: { ...model.workflows.image_edit, size_rule: poisonedRule },
      },
    };
    const { table, error } = effectiveTable(JSON.stringify({ format_version: BUILTIN_TABLE.format_version, models: [override] }));
    expect(error).toBeNull();
    const overridden = findModel(table, model.model_id)!;
    expect(overridden.request_shape).toBe(QWEN_IMAGE_35_SHAPE);
    const ref = { mediaType: "image/png", bytes: PNG_1X1_OPAQUE };
    const textFacts = {
      discovery: { source: "live" as const, ids: ["qwen-image-3.5"], fetchedAt: "2026-12-30T00:00:00Z" },
      missingNodes: new Set<string>(), alphaByNode: new Map<string, boolean>(), concurrency: 3,
    };
    const makeDeps = (files: Map<string, Uint8Array>) => ({
      readFile: async (p: string) => { const v = files.get(p); if (!v) throw new Error("ENOENT"); return v; },
      writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
      isFile: async (p: string) => files.has(p), imageCodec: realTestImageCodec,
      fetch: vi.fn(async () => jsonFetchResponse(200, {})),
      now: () => new Date("2026-12-30T08:00:00Z"),
      schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    });
    const textSizes = [
      { spec: { tier: "1K", ratio: "1:2", width: null, height: null }, size: { width: 1024, height: 512 } },
      { spec: { tier: "1K", ratio: "3:4", width: null, height: null }, size: { width: 768, height: 768 } },
      { spec: { tier: null, ratio: null, width: 768, height: 768 }, size: { width: 768, height: 768 } },
    ];
    const emptyFiles = new Map<string, Uint8Array>();
    const textDeps = makeDeps(emptyFiles);
    for (const c of textSizes) {
      const board = qwen35Board([], false);
      const task = board.nodes.find((n): n is TaskNode => n.type === "task" && n.id === "t1")!;
      task.size_spec = c.spec;
      const view = taskView(board, table, "t1", textFacts)!;
      expect(view.size).toBeNull();
      expect(view.reasons).toContainEqual(expect.objectContaining({ kind: "sizeUnsupported" }));
      await expect(prepareJob(textDeps, { board, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" })).rejects.toThrow("生成尺寸不在模型尺寸表内");
      expect(() => buildGenerationRequest(qwen35Input(overridden, { size: c.size }))).toThrowError(`Qwen-Image-3.5 当前工作流不支持尺寸 ${c.size.width}x${c.size.height}`);
      task.transparent_background = true;
      const transparentView = taskView(board, table, "t1", textFacts)!;
      expect(transparentView.size).toBeNull();
      expect(transparentView.toggles.transparentBackground.canEnable).toBe(false);
      expect(transparentView.reasons).toContainEqual(expect.objectContaining({ kind: "transparentUnsupported", text: "透明背景仅支持 1024×1024 尺寸" }));
      await expect(prepareJob(textDeps, { board, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" })).rejects.toThrow("透明背景仅支持 1024×1024 尺寸");
      expect(() => buildGenerationRequest(qwen35Input(overridden, { size: c.size, transparentBackground: true }))).toThrowError(/透明背景仅支持 1024×1024 尺寸/);
    }
    expect(textDeps.fetch).not.toHaveBeenCalled();

    const textFiles = new Map<string, Uint8Array>();
    const textDeps2 = makeDeps(textFiles);
    const textBoard = qwen35Board([], false);
    const textPrepared = await prepareJob(textDeps2, { board: textBoard, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
    const textWritten = await writeJob(textDeps2, "/root", textPrepared.job);
    const textTaskKey = [...textFiles.keys()].find((k) => k.endsWith("/task.json"))!;
    const textRaw = JSON.parse(new TextDecoder().decode(textFiles.get(textTaskKey)!));
    for (const c of textSizes.slice(0, 2)) {
      textFiles.set(textTaskKey, new TextEncoder().encode(JSON.stringify({ ...textRaw, size: c.size, transparent_background: false })));
      await expect(prepareRegenerate(textDeps2, { board: textBoard, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root", fromTaskId: textWritten.taskId }))
        .rejects.toThrow(`Qwen-Image-3.5 当前工作流不支持尺寸 ${c.size.width}x${c.size.height}`);
      textFiles.set(textTaskKey, new TextEncoder().encode(JSON.stringify({ ...textRaw, size: c.size, transparent_background: true })));
      await expect(prepareRegenerate(textDeps2, { board: textBoard, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root", fromTaskId: textWritten.taskId }))
        .rejects.toThrow("透明背景仅支持 1024×1024 尺寸");
    }

    const editFiles = new Map<string, Uint8Array>([["/root/ref.png", PNG_1X1_OPAQUE]]);
    const editDeps = makeDeps(editFiles);
    const editBoard = qwen35Board(["ref.png"], false);
    const editTask = editBoard.nodes.find((n): n is TaskNode => n.type === "task" && n.id === "t1")!;
    editTask.size_spec = { tier: "2K", ratio: "1:1", width: null, height: null };
    const editView = taskView(editBoard, table, "t1", { ...textFacts, alphaByNode: new Map([["r1", false]]) })!;
    expect(editView.size).toBeNull();
    expect(editView.reasons).toContainEqual(expect.objectContaining({ kind: "sizeUnsupported" }));
    await expect(prepareJob(editDeps, { board: editBoard, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" })).rejects.toThrow("生成尺寸不在模型尺寸表内");
    expect(() => buildGenerationRequest(qwen35Input(overridden, { references: [ref], size: { width: 1536, height: 1536 } })))
      .toThrowError("Qwen-Image-3.5 当前工作流不支持尺寸 1536x1536");
    editTask.size_spec = { tier: "1K", ratio: "1:1", width: null, height: null };
    const editPrepared = await prepareJob(editDeps, { board: editBoard, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
    const editWritten = await writeJob(editDeps, "/root", editPrepared.job);
    const editTaskKey = [...editFiles.keys()].find((k) => k.endsWith("/task.json"))!;
    const editRaw = JSON.parse(new TextDecoder().decode(editFiles.get(editTaskKey)!));
    editFiles.set(editTaskKey, new TextEncoder().encode(JSON.stringify({ ...editRaw, size: { width: 1536, height: 1536 } })));
    await expect(prepareRegenerate(editDeps, { board: editBoard, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root", fromTaskId: editWritten.taskId }))
      .rejects.toThrow("Qwen-Image-3.5 当前工作流不支持尺寸 1536x1536");

    const legacy = findModel(BUILTIN_TABLE, "qwen-image-3.0-pro")!;
    expect(legacy.workflows.text_to_image.size_rule.custom).not.toBeNull();
    expect(buildGenerationRequest(qwen35Input(legacy, { size: { width: 1024, height: 512 } })).body)
      .toMatchObject({ model: "qwen-image-3.0-pro", size: "1024x512" });
  });
  it("qwen-image-3.5 合法恶化覆盖不能放宽参考图张数与负向边界：11 图与历史负向在视图/提交/重跑/构造器全链拒绝（#375）", async () => {
    const table = poisonedQwen35Table();
    const overridden = findModel(table, "qwen-image-3.5")!;
    const facts = {
      discovery: { source: "live" as const, ids: ["qwen-image-3.5"], fetchedAt: "2026-12-30T00:00:00Z" },
      missingNodes: new Set<string>(), alphaByNode: new Map<string, boolean>(), concurrency: 3,
    };
    const makeDeps = (files: Map<string, Uint8Array>) => ({
      readFile: async (p: string) => { const v = files.get(p); if (!v) throw new Error("ENOENT"); return v; },
      writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
      isFile: async (p: string) => files.has(p), imageCodec: realTestImageCodec,
      fetch: vi.fn(async () => jsonFetchResponse(200, {})),
      now: () => new Date("2026-12-30T08:00:00Z"),
      schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    });
    const manyPaths = Array.from({ length: 11 }, (_, i) => "ref-" + (i + 1) + ".png");
    const manyFiles = new Map<string, Uint8Array>(manyPaths.map((p) => ["/root/" + p, PNG_1X1_OPAQUE]));
    const manyBoard = qwen35Board(manyPaths);
    const manyView = taskView(manyBoard, table, "t1", facts)!;
    expect(manyView.reasons).toContainEqual(expect.objectContaining({ kind: "tooManyReferences", text: "参考图 11 张超出模型上限 10 张" }));
    const manyDeps = makeDeps(manyFiles);
    await expect(prepareJob(manyDeps, { board: manyBoard, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" }))
      .rejects.toThrow("参考图 11 张超出模型上限 10 张");
    expect(manyDeps.fetch).not.toHaveBeenCalled();
    const refImage = { mediaType: "image/png", bytes: PNG_1X1_OPAQUE };
    expect(() => buildGenerationRequest(qwen35Input(overridden, { references: Array.from({ length: 11 }, () => refImage) })))
      .toThrow("参考图最多 10 张");

    const oneFiles = new Map<string, Uint8Array>([["/root/ref.png", PNG_1X1_OPAQUE]]);
    const oneBoard = qwen35Board(["ref.png"]);
    const oneDeps = makeDeps(oneFiles);
    const prepared = await prepareJob(oneDeps, { board: oneBoard, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
    const written = await writeJob(oneDeps, "/root", prepared.job);
    const taskKey = [...oneFiles.keys()].find((k) => k.endsWith("/task.json"))!;
    const taskDir = taskKey.slice(0, -"/task.json".length);
    const raw = JSON.parse(new TextDecoder().decode(oneFiles.get(taskKey)!));
    const elevenRefs = Array.from({ length: 11 }, (_, i) => ({ ...raw.references[0], file: "reference-" + (i + 1) + ".png" }));
    for (let i = 1; i <= 11; i++) oneFiles.set(taskDir + "/reference-" + i + ".png", PNG_1X1_OPAQUE);
    oneFiles.set(taskKey, new TextEncoder().encode(JSON.stringify({ ...raw, references: elevenRefs })));
    await expect(prepareRegenerate(oneDeps, { board: oneBoard, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root", fromTaskId: written.taskId }))
      .rejects.toThrow("参考图最多 10 张");
    oneFiles.set(taskKey, new TextEncoder().encode(JSON.stringify({ ...raw, negative_prompt: "不要红色" })));
    await expect(prepareRegenerate(oneDeps, { board: oneBoard, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root", fromTaskId: written.taskId }))
      .rejects.toThrow("Qwen-Image-3.5 不支持负向提示词");

    expect(taskPorts(oneBoard, table, "t1").negative).toBe(false);
    const negativeBoard: Board = {
      ...oneBoard,
      nodes: [...oneBoard.nodes, { id: "n1", type: "prompt", pos: [0, 280], size: [200, 100], extra: {}, text: "不要红色" }],
      edges: [...oneBoard.edges, { from: ["n1", "out"], to: ["t1", "negative"], source_layer: null, region: null, system: false, extra: {} }],
    };
    expect(taskView(negativeBoard, table, "t1", facts)!.reasons)
      .toContainEqual(expect.objectContaining({ kind: "negativeUnsupported", text: "模型不支持负向提示词" }));
    const negativeDeps = makeDeps(new Map([["/root/ref.png", PNG_1X1_OPAQUE]]));
    await expect(prepareJob(negativeDeps, { board: negativeBoard, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" }))
      .rejects.toThrow("模型不支持负向提示词");
    expect(negativeDeps.fetch).not.toHaveBeenCalled();
    const sentPlans = [
      planSend(overridden, [], "猫", "不要红色"),
      planSend(overridden, [{ kind: "image", port: 1, userPort: 1, sourcePort: null, regionCount: 0 }], "猫", "不要红色"),
    ];
    for (const send of sentPlans) {
      expect(send.nativeNegativePrompt).toBeNull();
      expect(send.negativeInlined).toBe(false);
      expect(send.text).not.toContain("避免出现：");
      expect(send.text).not.toContain("Avoid:");
    }
    expect(() => buildGenerationRequest(qwen35Input(overridden, { nativeNegativePrompt: "不要红色" }))).toThrowError(/不支持原生负向/);
    const legacy = findModel(BUILTIN_TABLE, "qwen-image-3.0-pro")!;
    expect(planSend(legacy, [], "猫", "不要红色").nativeNegativePrompt).toBe("不要红色");
  });

  it("qwen-image-3.5 恶化覆盖不能启用未实测区域提示或图层拆分：视图、提交、快照与构造器拒绝（#375）", async () => {
    const table = poisonedQwen35Table();
    const overridden = findModel(table, "qwen-image-3.5")!;
    const facts = {
      discovery: { source: "live" as const, ids: ["qwen-image-3.5"], fetchedAt: "2026-12-30T00:00:00Z" },
      missingNodes: new Set<string>(), alphaByNode: new Map<string, boolean>(), concurrency: 3,
    };
    const base = qwen35Board(["ref.png"]);
    const regionBoard: Board = {
      ...base,
      edges: base.edges.map((e) => e.to[1] === "image:0"
        ? { ...e, region: { rects: [[0.1, 0.1, 0.3, 0.3]] as [number, number, number, number][], render: "highlight_overlay" as const } }
        : e),
    };
    expect(expandImageEdges(imageEdges(regionBoard, "t1"), overridden)).toHaveLength(1);
    const regionView = taskView(regionBoard, table, "t1", facts)!;
    expect(regionView.reasons).toContainEqual(expect.objectContaining({ kind: "regionUnsupported", text: "模型不支持框选修改区域" }));
    expect(regionView.toggles.layerDecomposition.canEnable).toBe(false);
    const files = new Map<string, Uint8Array>([["/root/ref.png", PNG_1X1_OPAQUE]]);
    const composeOverlay = vi.fn(async () => PNG_1X1_OPAQUE);
    const deps = {
      readFile: async (p: string) => { const v = files.get(p); if (!v) throw new Error("ENOENT"); return v; },
      writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
      isFile: async (p: string) => files.has(p), imageCodec: realTestImageCodec, composeOverlay,
      fetch: vi.fn(async () => jsonFetchResponse(200, {})),
      now: () => new Date("2026-12-30T08:00:00Z"),
      schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    };
    await expect(prepareJob(deps, { board: regionBoard, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" })).rejects.toThrow("模型不支持框选修改区域");
    expect(composeOverlay).not.toHaveBeenCalled();
    expect(deps.fetch).not.toHaveBeenCalled();
    const regionPlan = planSend(overridden, [{ kind: "overlay", port: 2, userPort: 1, sourcePort: 1, regionCount: 1 }], "猫", "");
    expect(regionPlan.text).not.toContain("区域提示");
    expect(regionPlan.text).not.toContain("区域指示");
    const layerBoard: Board = {
      ...base,
      nodes: base.nodes.map((n) => n.type === "task" && n.id === "t1" ? { ...n, layer_decomposition: true } : n),
    };
    const layerView = taskView(layerBoard, table, "t1", facts)!;
    expect(layerView.reasons).toContainEqual(expect.objectContaining({ kind: "layerUnsupported", text: "模型不支持拆分图层" }));
    expect(layerView.toggles.layerDecomposition.canEnable).toBe(false);
    expect(taskPorts(base, table, "t1").layerDecomposition).toBe(false);
    expect(taskPorts(layerBoard, table, "t1").layerDecomposition).toBe(true);
    await expect(prepareJob(deps, { board: layerBoard, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" })).rejects.toThrow("Qwen-Image-3.5 不支持图层拆分");
    expect(deps.fetch).not.toHaveBeenCalled();
    expect(() => buildGenerationRequest(qwen35Input(overridden, { references: [{ mediaType: "image/png", bytes: PNG_1X1_OPAQUE }], layerDecomposition: true }))).toThrow("Qwen-Image-3.5 不支持图层拆分");
    expect(requestPreviewOf(layerBoard, table, "t1")?.error).toBe("Qwen-Image-3.5 不支持图层拆分");
    const prepared = await prepareJob(deps, { board: base, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
    const written = await writeJob(deps, "/root", prepared.job);
    const taskKey = [...files.keys()].find((k) => k.endsWith("/task.json"))!;
    const taskDir = taskKey.slice(0, -"/task.json".length);
    const raw = JSON.parse(new TextDecoder().decode(files.get(taskKey)!));
    files.set(taskKey, new TextEncoder().encode(JSON.stringify({ ...raw, layer_decomposition: true })));
    await expect(prepareRegenerate(deps, { board: base, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root", fromTaskId: written.taskId })).rejects.toThrow("Qwen-Image-3.5 不支持图层拆分");
    // 两个反例分别只触发 run.ts 的一个 OR 分支：仅 region，或仅 kind=overlay。
    const regionOnlyRef = { ...raw.references[0], region: { rects: [[0.1, 0.1, 0.3, 0.3]], render: "highlight_overlay", source_port: 1 } };
    const overlayOnlyRef = { ...raw.references[0], file: "reference-2.png", source: { kind: "overlay", of: 1 }, region: undefined };
    const regionSnapshotCases = [
      { label: "仅 region", references: [regionOnlyRef] },
      { label: "仅 kind=overlay", references: [raw.references[0], overlayOnlyRef] },
    ];
    expect(regionOnlyRef.source.kind).toBe("reference");
    expect(regionOnlyRef.region).toBeDefined();
    expect(overlayOnlyRef.source.kind).toBe("overlay");
    expect(overlayOnlyRef.region).toBeUndefined();
    files.set(taskDir + "/reference-2.png", PNG_1X1_OPAQUE);
    for (const c of regionSnapshotCases) {
      files.set(taskKey, new TextEncoder().encode(JSON.stringify({ ...raw, references: c.references })));
      await expect(prepareRegenerate(deps, { board: base, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root", fromTaskId: written.taskId }), c.label).rejects.toThrow("Qwen-Image-3.5 不支持区域提示");
    }
  });

  it("qwen-image-3.5 合法恶化覆盖下实际发送字节仍收紧：真实 JPEG 转 PNG、8001px 缩至 8000×999，失败与篡改快照拒绝（#375）", async () => {
    const table = poisonedQwen35Table();
    const overridden = findModel(table, "qwen-image-3.5")!;
    const crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      crcTable[n] = c >>> 0;
    }
    const crc32 = (bytes: Uint8Array) => {
      let c = 0xffffffff;
      for (const byte of bytes) c = (crcTable[(c ^ byte) & 0xff]! ^ (c >>> 8)) >>> 0;
      return (c ^ 0xffffffff) >>> 0;
    };
    const chunk = (type: string, data: Uint8Array) => {
      const out = new Uint8Array(12 + data.length);
      const view = new DataView(out.buffer);
      view.setUint32(0, data.length);
      out.set(new TextEncoder().encode(type), 4);
      out.set(data, 8);
      view.setUint32(8 + data.length, crc32(out.subarray(4, 8 + data.length)));
      return out;
    };
    const encodePng = (width: number, height: number): Uint8Array => {
      const ihdr = new Uint8Array(13);
      const header = new DataView(ihdr.buffer);
      header.setUint32(0, width);
      header.setUint32(4, height);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const raw = Buffer.alloc((width * 3 + 1) * height);
      const parts = [Uint8Array.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", new Uint8Array(0))];
      const out = new Uint8Array(parts.reduce((total, part) => total + part.length, 0));
      let offset = 0;
      for (const part of parts) { out.set(part, offset); offset += part.length; }
      return out;
    };
    const encodeCalls: { width: number; height: number; format: string }[] = [];
    const pngCodec: ImageCodec = {
      async decode(bytes) {
        const decoded = await realTestImageCodec.decode(bytes);
        return {
          width: decoded.width, height: decoded.height, hasAlpha: () => decoded.hasAlpha(),
          encode: async (width, height, format) => {
            encodeCalls.push({ width, height, format });
            if (format !== "png") throw new Error("unexpected format " + format);
            return encodePng(width, height);
          },
          close: () => decoded.close(),
        };
      },
    };
    const failingCodec: ImageCodec = {
      async decode(bytes) {
        const decoded = await realTestImageCodec.decode(bytes);
        return {
          width: decoded.width, height: decoded.height, hasAlpha: () => decoded.hasAlpha(),
          encode: async () => { throw new Error("模拟转码失败"); },
          close: () => decoded.close(),
        };
      },
    };
    const makeDeps = (files: Map<string, Uint8Array>, codec: ImageCodec, fetchImpl: Parameters<typeof executeJob>[0]["fetch"] = vi.fn(async () => jsonFetchResponse(200, {}))) => ({
      readFile: async (p: string) => { const v = files.get(p); if (!v) throw new Error("ENOENT"); return v; },
      writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
      isFile: async (p: string) => files.has(p), imageCodec: codec,
      fetch: fetchImpl,
      now: () => new Date("2026-12-30T08:00:00Z"),
      schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    });
    const files = new Map<string, Uint8Array>([["/root/a.jpg", JPEG_1X1], ["/root/b.png", OVERSIZED_EDGE_PNG]]);
    const httpFetch = vi.fn(async (_url: string, init: { method: string; body?: string }) => {
      if (init.method === "POST") return jsonFetchResponse(200, { data: [{ url: "https://cdn.example.test/out.png" }] });
      return { status: 200, headers: { get: () => "image/png" }, text: async () => "", arrayBuffer: async () => PNG_1X1_OPAQUE.slice().buffer };
    });
    const deps = makeDeps(files, pngCodec, httpFetch);
    const board = qwen35Board(["a.jpg", "b.png"]);
    const prepared = await prepareJob(deps, { board, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
    const written = await writeJob(deps, "/root", prepared.job);
    expect(encodeCalls).toEqual([{ width: 1, height: 1, format: "png" }, { width: 8000, height: 999, format: "png" }]);
    const executed = await executeJob(deps, { job: written, userRoot: "/root", baseUrl: "https://gw.test", apiKey: "sk-qwen-test" });
    expect(executed.file).toBe("result.png");
    const post = httpFetch.mock.calls.find(([, init]) => init.method === "POST");
    const { image: imageUrls } = JSON.parse(post![1].body!) as { image: string[] };
    expect(imageUrls).toHaveLength(2);
    const sentBytes = imageUrls.map((url) => {
      expect(url).toMatch(/^data:image\/png;base64,/);
      return Uint8Array.from(Buffer.from(url.slice(url.indexOf(",") + 1), "base64"));
    });
    for (const [i, bytes] of sentBytes.entries()) {
      expect(bytes).toEqual(written.input.references[i].bytes);
      expect(written.input.references[i].mediaType).toBe("image/png");
      const decoded = await realTestImageCodec.decode(bytes);
      try {
        expect([decoded.width, decoded.height]).toEqual(i === 0 ? [1, 1] : [8000, 999]);
        expect(decoded.hasAlpha()).toBe(false);
      } finally { decoded.close(); }
    }
    const snapshotKeys = [...files.keys()].filter((p) => p.includes("/reference-")).sort();
    expect(snapshotKeys).toHaveLength(2);
    expect(files.get(snapshotKeys[0])).toEqual(sentBytes[0]);
    expect(files.get(snapshotKeys[1])).toEqual(sentBytes[1]);
    expect(httpFetch.mock.calls.filter((c) => c[1].method === "POST")).toHaveLength(1);
    expect(httpFetch.mock.calls.filter((c) => c[1].method === "GET")).toHaveLength(1);

    const invalid = [
      { bytes: JPEG_1X1, message: /格式 JPEG 不受支持/ },
      { bytes: OVERSIZED_EDGE_PNG, message: /最长边 8001 px 超过上限 8000 px/ },
      { bytes: PNG_11X1_RATIO, message: /宽高比/ },
      { bytes: TOO_LARGE_PNG, message: /超过上限 10.0 MB/ },
    ];
    for (const c of invalid) {
      const invalidFiles = new Map<string, Uint8Array>([["/root/ref.png", c.bytes]]);
      const invalidDeps = makeDeps(invalidFiles, failingCodec);
      await expect(prepareJob(invalidDeps, { board: qwen35Board(["ref.png"]), table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" })).rejects.toThrow(c.message);
      expect(invalidDeps.fetch).not.toHaveBeenCalled();
    }
    const tamperFiles = new Map<string, Uint8Array>([["/root/ref.png", PNG_1X1_OPAQUE]]);
    const tamperDeps = makeDeps(tamperFiles, realTestImageCodec);
    const tamperBoard = qwen35Board(["ref.png"]);
    const tamperPrepared = await prepareJob(tamperDeps, { board: tamperBoard, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
    const tamperWritten = await writeJob(tamperDeps, "/root", tamperPrepared.job);
    const snapKey = [...tamperFiles.keys()].find((k) => k.endsWith("/reference-1.png"))!;
    for (const c of invalid) {
      tamperFiles.set(snapKey, c.bytes);
      await expect(prepareRegenerate(tamperDeps, { board: tamperBoard, table, tableSha256: "d", taskNodeId: "t1", userRoot: "/root", fromTaskId: tamperWritten.taskId })).rejects.toThrow(c.message);
    }
    expect(tamperDeps.fetch).not.toHaveBeenCalled();
    expect(() => buildGenerationRequest(qwen35Input(overridden, { references: [{ mediaType: "image/jpeg", bytes: JPEG_1X1 }] }))).toThrowError(/格式 JPEG 不受支持/);
    expect(() => buildGenerationRequest(qwen35Input(overridden, { references: [{ mediaType: "image/png", bytes: TOO_LARGE_PNG }] }))).toThrowError(/超过上限 10.0 MB/);
  });

  it("qwen-image-3.5 参考图实际发送字节：有效快照重跑与尺寸/透明篡改快照拒绝（#375）", async () => {
    const makeDeps = (files: Map<string, Uint8Array>) => ({
      readFile: async (p: string) => { const v = files.get(p); if (!v) throw new Error("ENOENT"); return v; },
      writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
      isFile: async (p: string) => files.has(p),
      imageCodec: realTestImageCodec,
      fetch: vi.fn(async () => jsonFetchResponse(200, {})),
      now: () => new Date("2026-12-30T08:00:00Z"),
      schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    });
    const files = new Map<string, Uint8Array>([["/root/ref.png", PNG_1X1_OPAQUE]]);
    const deps = makeDeps(files);
    const board = qwen35Board(["ref.png"]);
    const prepared = await prepareJob(deps, { board, table: BUILTIN_TABLE, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
    const written = await writeJob(deps, "/root", prepared.job);
    const snapKey = [...files.keys()].find((k) => k.endsWith("/reference-1.png"))!;
    files.set(snapKey, PNG_1X1_OPAQUE);
    const regen = await prepareRegenerate(deps, { board, table: BUILTIN_TABLE, tableSha256: "d", taskNodeId: "t1", userRoot: "/root", fromTaskId: written.taskId });
    expect(regen.job.plan.references[0].bytes).toEqual(PNG_1X1_OPAQUE);

    const taskKey = [...files.keys()].find((k) => k.endsWith("/task.json"))!;
    const raw = JSON.parse(new TextDecoder().decode(files.get(taskKey)!));
    raw.size = { width: 1536, height: 1536 };
    files.set(taskKey, new TextEncoder().encode(JSON.stringify(raw)));
    await expect(prepareRegenerate(deps, { board, table: BUILTIN_TABLE, tableSha256: "d", taskNodeId: "t1", userRoot: "/root", fromTaskId: written.taskId }))
      .rejects.toThrow("Qwen-Image-3.5 当前工作流不支持尺寸 1536x1536");

    const textFiles = new Map<string, Uint8Array>();
    const textDeps = makeDeps(textFiles);
    const textBoard = qwen35Board([], true);
    const textPrepared = await prepareJob(textDeps, { board: textBoard, table: BUILTIN_TABLE, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
    const textWritten = await writeJob(textDeps, "/root", textPrepared.job);
    const textTaskKey = [...textFiles.keys()].find((k) => k.endsWith("/task.json"))!;
    const textRaw = JSON.parse(new TextDecoder().decode(textFiles.get(textTaskKey)!));
    textRaw.size = { width: 1536, height: 1536 };
    textFiles.set(textTaskKey, new TextEncoder().encode(JSON.stringify(textRaw)));
    await expect(prepareRegenerate(textDeps, { board: textBoard, table: BUILTIN_TABLE, tableSha256: "d", taskNodeId: "t1", userRoot: "/root", fromTaskId: textWritten.taskId }))
      .rejects.toThrow("透明背景仅支持 1024×1024 尺寸");
  });

  it("qwen-image-3.5 参考图转码成功产出合规 PNG：实际 POST 字节与任务快照一致（#375）", async () => {
    const files = new Map<string, Uint8Array>([["/root/ref.png", JPEG_1X1]]);
    const encodeCalls: { width: number; height: number; format: string }[] = [];
    const pngEncodingCodec: ImageCodec = {
      async decode(bytes) {
        const decoded = await realTestImageCodec.decode(bytes);
        return {
          width: decoded.width,
          height: decoded.height,
          hasAlpha: () => decoded.hasAlpha(),
          encode: async (width, height, format) => {
            encodeCalls.push({ width, height, format });
            if (format !== "png" || width !== 1 || height !== 1) throw new Error(`unexpected encode ${width}x${height} ${format}`);
            return PNG_1X1_OPAQUE;
          },
          close: () => decoded.close(),
        };
      },
    };
    const baseDeps = {
      readFile: async (p: string) => { const v = files.get(p); if (!v) throw new Error("ENOENT"); return v; },
      writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
      isFile: async (p: string) => files.has(p),
      imageCodec: pngEncodingCodec,
      fetch: vi.fn(async () => jsonFetchResponse(200, {})),
      now: () => new Date("2026-12-30T08:00:00Z"),
      schedule: (ms: number, fn: () => void) => { const t = setTimeout(fn, ms); return () => clearTimeout(t); },
    };
    const board = qwen35Board(["ref.png"]);
    const prepared = await prepareJob(baseDeps, { board, table: BUILTIN_TABLE, tableSha256: "d", taskNodeId: "t1", userRoot: "/root" });
    expect(encodeCalls).toEqual([{ width: 1, height: 1, format: "png" }]);
    expect(prepared.job.plan.references[0].bytes).toEqual(PNG_1X1_OPAQUE);
    const written = await writeJob(baseDeps, "/root", prepared.job);
    const snapKey = [...files.keys()].find((k) => k.endsWith("/reference-1.png"))!;
    const snapshotBytes = files.get(snapKey)!;
    expect(snapshotBytes).toEqual(PNG_1X1_OPAQUE);

    const fetch = vi.fn(async (_url: string, init: { method: string; body?: string }) => {
      if (init.method === "POST") {
        return jsonFetchResponse(200, { data: [{ url: "https://cdn.example.test/out.png" }] });
      }
      return { status: 200, headers: { get: () => "image/png" }, text: async () => "", arrayBuffer: async () => PNG_1X1_OPAQUE.slice().buffer };
    });
    const executed = await executeJob({ ...baseDeps, fetch: fetch as Parameters<typeof executeJob>[0]["fetch"] }, { job: written, userRoot: "/root", baseUrl: "https://gw.test", apiKey: "sk-qwen-test" });
    expect(executed.file).toBe("result.png");
    const post = fetch.mock.calls.find(([, init]) => init.method === "POST");
    const { image } = JSON.parse(post![1].body!) as { image: string[] };
    const [imageDataUrl] = image;
    expect(imageDataUrl).toMatch(/^data:image\/png;base64,/);
    const postedBytes = Uint8Array.from(Buffer.from(imageDataUrl.slice("data:image/png;base64,".length), "base64"));
    expect(postedBytes).toEqual(snapshotBytes);
    expect(postedBytes).toEqual(prepared.job.plan.references[0].bytes);
    const regenerated = await prepareRegenerate(baseDeps, { board, table: BUILTIN_TABLE, tableSha256: "d", taskNodeId: "t1", userRoot: "/root", fromTaskId: written.taskId });
    expect(regenerated.job.plan.references[0].bytes).toEqual(snapshotBytes);
  });

  it("运行器：Qwen-Image-3.5 结果 GET 429 直接失败，不触发付费 POST 重试（#375）", async () => {
    const files = new Map<string, Uint8Array>();
    let posts = 0;
    let gets = 0;
    const timers: (() => void)[] = [];
    const fetch = vi.fn(async (_url: string, init: { method: string }) => {
      if (init.method === "POST") {
        posts++;
        return jsonFetchResponse(200, { data: [{ url: "https://cdn.example.test/result.png" }] });
      }
      gets++;
      return { status: 429, headers: { get: () => "application/json" }, text: async () => "rate limit", arrayBuffer: async () => new ArrayBuffer(0) };
    });
    const deps = {
      readFile: async (p: string) => { const v = files.get(p); if (!v) throw new Error("ENOENT"); return v; },
      writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
      isFile: async (p: string) => files.has(p),
      imageCodec: realTestImageCodec,
      fetch: fetch as Parameters<typeof executeJob>[0]["fetch"],
      now: () => new Date("2026-12-30T08:00:00Z"),
      schedule: (_ms: number, fn: () => void) => { timers.push(fn); return () => undefined; },
    };
    const logs: { kind: string; fields: Record<string, unknown> }[] = [];
    const apply = vi.fn();
    const runner = createRunner({ deps, apply, log: (kind, fields) => { logs.push({ kind, fields }); }, concurrency: 1 });
    const target = { boardKey: "k-qwen-get", boardFile: "q.ugcboard.json", userRoot: "/root", table: BUILTIN_TABLE, baseUrl: "https://gw.test", apiKey: "sk-qwen" };
    await runner.submit(target, qwen35Board(), ["t1"], { t1: 1 });
    await vi.waitFor(() => expect(logs.some((l) => l.kind === "task" && l.fields.to_status === "failed")).toBe(true));
    expect(posts).toBe(1);
    expect(gets).toBe(1);
    expect(timers).toHaveLength(0);
    expect(logs.some((l) => l.kind === "rate_limit")).toBe(false);
    expect(apply.mock.calls.some((c) => c[1]?.kind === "runResult")).toBe(false);
    expect([...files.keys()].some((p) => p.endsWith("/result.png"))).toBe(false);
    runner.closeBoard("k-qwen-get");
  });

  it("运行器：旧模型结果 GET 429 仍保留既有退避重试行为（#375 仅限 Qwen-Image-3.5）", async () => {
    const files = new Map<string, Uint8Array>();
    let posts = 0;
    let gets = 0;
    let clock = Date.parse("2026-12-30T08:00:00Z");
    const timers: (() => void)[] = [];
    const fetch = vi.fn(async (_url: string, init: { method: string }) => {
      if (init.method === "POST") {
        posts++;
        return jsonFetchResponse(200, { metadata: { output: { choices: [{ message: { content: [{ image: "https://gw.test/out.png" }] } }] } } });
      }
      gets++;
      if (gets === 1) return { status: 429, headers: { get: () => "application/json" }, text: async () => "rate limit", arrayBuffer: async () => new ArrayBuffer(0) };
      return { status: 200, headers: { get: () => "image/png" }, text: async () => "", arrayBuffer: async () => PNG_1X1_OPAQUE.slice().buffer };
    });
    const deps = {
      readFile: async (p: string) => { const v = files.get(p); if (!v) throw new Error("ENOENT"); return v; },
      writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
      isFile: async (p: string) => files.has(p),
      imageCodec: realTestImageCodec,
      fetch: fetch as Parameters<typeof executeJob>[0]["fetch"],
      now: () => new Date(clock),
      schedule: (_ms: number, fn: () => void) => { timers.push(fn); return () => undefined; },
    };
    const logs: { kind: string; fields: Record<string, unknown> }[] = [];
    const apply = vi.fn();
    const runner = createRunner({ deps, apply, log: (kind, fields) => { logs.push({ kind, fields }); }, concurrency: 1 });
    const target = { boardKey: "k-legacy-get", boardFile: "legacy.ugcboard.json", userRoot: "/root", table: BUILTIN_TABLE, baseUrl: "https://gw.test", apiKey: "sk-legacy" };
    await runner.submit(target, simpleBoard(), ["t1"], { t1: 1 });
    await vi.waitFor(() => expect(timers).toHaveLength(1));
    expect(posts).toBe(1);
    expect(gets).toBe(1);
    expect(logs.some((l) => l.kind === "rate_limit" && l.fields.outcome === "retry")).toBe(true);
    clock += 60_000;
    timers.shift()!();
    await vi.waitFor(() => expect(apply.mock.calls.some((c) => c[1]?.kind === "runResult")).toBe(true));
    expect(posts).toBe(2);
    expect(gets).toBe(2);
    expect(logs.some((l) => l.kind === "task" && l.fields.to_status === "failed")).toBe(false);
    expect([...files.keys()].some((p) => p.endsWith("/result.png"))).toBe(true);
    runner.closeBoard("k-legacy-get");
  });

  it("运行器：Qwen-Image-3.5 生成 POST 429 仍保留退避重试并成功（#375）", async () => {
    const files = new Map<string, Uint8Array>();
    let posts = 0;
    let gets = 0;
    let clock = Date.parse("2026-12-30T08:00:00Z");
    const timers: (() => void)[] = [];
    const fetch = vi.fn(async (_url: string, init: { method: string }) => {
      if (init.method === "POST") {
        posts++;
        if (posts === 1) return { status: 429, headers: { get: () => "application/json" }, text: async () => JSON.stringify({ error: { message: "rate limit" } }), arrayBuffer: async () => new ArrayBuffer(0) };
        return jsonFetchResponse(200, { data: [{ url: "https://cdn.example.test/result.png" }] });
      }
      gets++;
      return { status: 200, headers: { get: () => "image/png" }, text: async () => "", arrayBuffer: async () => PNG_1X1_OPAQUE.slice().buffer };
    });
    const deps = {
      readFile: async (p: string) => { const v = files.get(p); if (!v) throw new Error("ENOENT"); return v; },
      writeNewFile: async (p: string, data: Uint8Array) => { files.set(p, data); },
      isFile: async (p: string) => files.has(p),
      imageCodec: realTestImageCodec,
      fetch: fetch as Parameters<typeof executeJob>[0]["fetch"],
      now: () => new Date(clock),
      schedule: (_ms: number, fn: () => void) => { timers.push(fn); return () => undefined; },
    };
    const logs: { kind: string; fields: Record<string, unknown> }[] = [];
    const apply = vi.fn();
    const runner = createRunner({ deps, apply, log: (kind, fields) => { logs.push({ kind, fields }); }, concurrency: 1 });
    const target = { boardKey: "k-qwen-post", boardFile: "q.ugcboard.json", userRoot: "/root", table: BUILTIN_TABLE, baseUrl: "https://gw.test", apiKey: "sk-qwen" };
    await runner.submit(target, qwen35Board(), ["t1"], { t1: 1 });
    await vi.waitFor(() => expect(timers).toHaveLength(1));
    expect(posts).toBe(1);
    expect(logs.some((l) => l.kind === "rate_limit" && l.fields.outcome === "retry")).toBe(true);
    clock += 60_000;
    timers.shift()!();
    await vi.waitFor(() => expect(apply.mock.calls.some((c) => c[1]?.kind === "runResult")).toBe(true));
    expect(posts).toBe(2);
    expect(gets).toBe(1);
    expect(logs.some((l) => l.kind === "task" && l.fields.to_status === "failed")).toBe(false);
    expect([...files.keys()].some((p) => p.endsWith("/result.png"))).toBe(true);
    runner.closeBoard("k-qwen-post");
  });

  it("encodeWithin 体积循环：超限时 PNG→JPEG、逐级降质量、等比缩小，1×1 仍超限报错", async () => {
    const rule = {
      formats: ["png", "jpeg"], max_bytes: 100, min_total_pixels: null, max_total_pixels: null,
      min_short_edge: null, min_aspect_ratio: null, max_aspect_ratio: null,
    };
    const calls: { format: string; quality?: number; width: number; height: number }[] = [];
    const encode = async (width: number, height: number, format: "png" | "jpeg", quality?: number) => {
      calls.push({ width, height, format, quality });
      const size = format === "png" ? 200 : quality === JPEG_QUALITIES[0] ? 200 : 50;
      return new Uint8Array(size);
    };
    const out = await encodeWithin({ width: 100, height: 50, format: "png", resized: true }, rule, false, encode);
    expect(out).toMatchObject({ width: 100, height: 50, format: "jpeg" });
    expect(out.bytes.length).toBe(50);
    expect(calls.map((c) => [c.format, c.quality])).toEqual([
      ["png", undefined],
      ["jpeg", JPEG_QUALITIES[0]],
      ["jpeg", JPEG_QUALITIES[1]],
    ]);

    // max_bytes 为空直接返回；等于上限也不缩小
    const unlimited = await encodeWithin({ width: 10, height: 10, format: "png", resized: false }, { ...rule, max_bytes: null }, false, async () => new Uint8Array(1000));
    expect(unlimited).toMatchObject({ format: "png", width: 10, height: 10 });
    const atLimit = await encodeWithin({ width: 10, height: 10, format: "png", resized: false }, rule, false, async () => new Uint8Array(100));
    expect(atLimit.format).toBe("png");
    expect(atLimit.bytes.length).toBe(100);

    // 透明 PNG 不能改 JPEG → 保持 PNG 等比缩小
    let shrinkCalls = 0;
    const shrink = await encodeWithin({ width: 100, height: 100, format: "png", resized: true }, rule, true, async () => {
      shrinkCalls++;
      return new Uint8Array(shrinkCalls === 1 ? 200 : 50);
    });
    expect(shrink.format).toBe("png");
    expect(shrink.width).toBeLessThan(100);
    expect(shrink.height).toBeLessThan(100);
    expect(shrinkCalls).toBe(2);

    // 规则不允许 JPEG 时，无透明 PNG 也只能等比缩小
    let noJpegCalls = 0;
    const noJpeg = await encodeWithin({ width: 100, height: 100, format: "png", resized: true }, { ...rule, formats: ["png"] }, false, async () => {
      noJpegCalls++;
      return new Uint8Array(noJpegCalls === 1 ? 200 : 50);
    });
    expect(noJpeg.format).toBe("png");
    expect(noJpeg.width).toBeLessThan(100);

    // JPEG 质量降到最低仍超限 → 继续等比缩小；1×1 仍超限则明确失败
    const qCalls: { width: number; quality?: number }[] = [];
    const qOut = await encodeWithin({ width: 100, height: 100, format: "jpeg", resized: true }, rule, false, async (width, _height, format, quality) => {
      qCalls.push({ width, quality });
      const tooBig = width === 100 && quality !== JPEG_QUALITIES[JPEG_QUALITIES.length - 1] ? 200 : width === 100 ? 150 : 50;
      return new Uint8Array(format === "jpeg" ? tooBig : 200);
    });
    expect(qOut.width).toBeLessThan(100);
    expect(qOut.format).toBe("jpeg");
    expect(qCalls[qCalls.length - 1].quality).toBe(JPEG_QUALITIES[JPEG_QUALITIES.length - 1]);

    await expect(encodeWithin({ width: 1, height: 1, format: "png", resized: false }, { ...rule, formats: ["png"] }, true, async () => new Uint8Array(1000)))
      .rejects.toThrow("无法压缩到体积上限内");
  });
});
