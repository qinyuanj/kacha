import { describe, expect, it, vi } from "vitest";
import { BUILTIN_TABLE, findModel } from "./capabilities";
import { newBoard, parseBoard, serializeBoard, type Board } from "./board";
import {
  GatewayError,
  buildGenerationRequest,
  defaultOutputOptions,
  effectiveOutputOptions,
  generate,
  outputOptions,
  type FetchLike,
  type GenerationInput,
  type OutputOptions,
} from "./gateway";
import { PNG_1X1 } from "./testing/png";
import {
  JPEG_1X1, PNG_1X1_OPAQUE, WEBP_1X1_ALPHA, WEBP_1X1_ALPHA_HINT_CLEARED, WEBP_1X1_ALPHA_HINT_ONLY,
  WEBP_1X1_OPAQUE, realTestImageCodec,
} from "./testing/imageFixtures";
import { decodeVp8l } from "./testing/vp8l";
import { prepareJob, writeJob, executeJob, type RunDeps } from "./run";
import { readTaskRecord, taskFilePath } from "./taskDir";

const SUNBURST = "gpt-image-2.6-sunburst";
const FLARE = "gpt-image-2.6-flare";
const PNG = PNG_1X1;
const CORRUPT_WEBP = new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x0c, 0, 0, 0, 0x57, 0x45, 0x42, 0x50, 0x56, 0x50, 0x38, 0x20]);
const CORRUPT_PNG = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const CORRUPT_JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

function input(overrides: Partial<GenerationInput> = {}): GenerationInput {
  const model = findModel(BUILTIN_TABLE, SUNBURST)!;
  return { model, text: "一只猫", nativeNegativePrompt: null, size: { width: 1024, height: 1024 }, references: [], ...overrides };
}

function response(body: unknown, status = 200): Awaited<ReturnType<FetchLike>> {
  return { status, headers: { get: () => null }, text: async () => JSON.stringify(body), arrayBuffer: async () => new ArrayBuffer(0) };
}

describe("GPT Image 2.6 能力与请求", () => {
  it("内置旗舰 Sunburst 与经济 Flare，无人民币 pricing，独立 gpt_image_2_6 形态", () => {
    for (const [id, tier] of [[SUNBURST, "flagship"], [FLARE, "economy"]] as const) {
      const m = findModel(BUILTIN_TABLE, id)!;
      expect(m.tier).toBe(tier);
      expect(m.request_shape).toBe("gpt_image_2_6");
      expect(m.pricing ?? null).toBeNull();
      expect(m.native_mask).toBe("unsupported");
      expect(m.transparent_background).toBe("supported");
      expect(m.workflows.text_to_image).toMatchObject({ min_references: 0, max_references: 16, transparent_rule: "native", layer_decomposition: "unsupported", supports_negative_prompt: "unsupported", inline_negative_prompt: true });
      expect(m.workflows.image_edit).toMatchObject({ min_references: 1, max_references: 16, transparent_rule: "native", layer_decomposition: "unsupported", supports_negative_prompt: "unsupported", inline_negative_prompt: true });
      expect(m.workflows.text_to_image.size_rule.tiers["1K"]).toMatchObject({ "1:1": [1024, 1024], "3:2": [1536, 1024], "2:3": [1024, 1536] });
      expect(m.workflows.text_to_image.size_rule.custom).toMatchObject({ min_total_pixels: 655360, max_total_pixels: 8294400, min_aspect_ratio: 1 / 3, max_aspect_ratio: 3, max_edge: 3840 });
    }
  });

  it("文生图走 JSON generations，发 quality/complexity/background/output_format，永不发水印、蒙版、response_format 或多轮状态", () => {
    const options: OutputOptions = { output_format: "webp", response_format: "url", watermark: true, quality: "xhigh", complexity: "medium" };
    const req = buildGenerationRequest(input({ size: { width: 1536, height: 1024 }, transparentBackground: true, chainedEdit: true, chainedOpaqueBackground: true, outputOptions: options }));
    expect(req).toEqual({
      path: "/v1/images/generations",
      body: { model: SUNBURST, prompt: "一只猫", n: 1, size: "1536x1024", output_format: "webp", quality: "xhigh", complexity: "medium", background: "transparent" },
    });
    expect(req.body.n).toBe(1);
    expect(req.body).not.toHaveProperty("response_format");
    expect(req.body).not.toHaveProperty("watermark");
  });

  it("编辑走 JSON edits，images[{image_url}] 保序，store:false，不把负向或蒙版塞进原生字段", () => {
    const refs = [{ mediaType: "image/png", bytes: PNG }, { mediaType: "image/jpeg", bytes: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]) }];
    const req = buildGenerationRequest(input({ references: refs, size: { width: 1024, height: 1536 } }));
    expect(req.path).toBe("/v1/images/edits");
    expect(req.body).toEqual({
      model: SUNBURST,
      prompt: "一只猫",
      n: 1,
      size: "1024x1536",
      output_format: "png",
      quality: "auto",
      complexity: "high",
      images: refs.map((r) => ({ image_url: `data:${r.mediaType};base64,${Buffer.from(r.bytes).toString("base64")}` })),
      store: false,
    });
    expect(req.body.n).toBe(1);
    expect(() => buildGenerationRequest(input({ references: refs.slice(0, 1), nativeNegativePrompt: "blur" }))).toThrow(GatewayError);
  });

  it("默认 auto/high/png，支持五种输出格式参数校验与透明仅 PNG/WebP", () => {
    const m = findModel(BUILTIN_TABLE, FLARE)!;
    expect(defaultOutputOptions(m)).toEqual({ output_format: "png", response_format: "b64_json", watermark: false, quality: "auto", complexity: "high" });
    expect(effectiveOutputOptions(m, { output_format: "webp", response_format: "url", watermark: true, quality: "max", complexity: "low" })).toEqual({
      output_format: "webp", response_format: "b64_json", watermark: false, quality: "max", complexity: "low",
    });
    for (const format of ["png", "jpeg", "webp"] as const) expect(outputOptions({ output_format: format, response_format: "url", watermark: false }).output_format).toBe(format);
    expect(() => outputOptions({ output_format: "png", response_format: "url", watermark: false, quality: "ultra" as never })).toThrow(GatewayError);
    expect(() => outputOptions({ output_format: "png", response_format: "url", watermark: false, complexity: "extreme" as never })).toThrow(GatewayError);
    expect(() => buildGenerationRequest(input({ outputOptions: { output_format: "jpeg", response_format: "url", watermark: false }, transparentBackground: true }))).toThrow(GatewayError);
    expect(buildGenerationRequest(input({ outputOptions: { output_format: "webp", response_format: "url", watermark: false }, transparentBackground: true })).body.background).toBe("transparent");
  });

  it("参考图严格最多 16 张，尺寸必须符合能力约束", () => {
    const refs = Array.from({ length: 17 }, () => ({ mediaType: "image/png", bytes: PNG }));
    expect(() => buildGenerationRequest(input({ references: refs }))).toThrow(GatewayError);
    expect(() => buildGenerationRequest(input({ size: { width: 1000, height: 1000 } }))).toThrow(GatewayError);
    expect(buildGenerationRequest(input({ references: refs.slice(0, 16) })).path).toBe("/v1/images/edits");
  });

  it("严格单图响应优先合法 b64_json，其次规范 URL；坏/空/多项均 invalid_response", async () => {
    const fetch = vi.fn(async () => response({ data: [{ b64_json: Buffer.from(PNG).toString("base64"), url: "https://cdn.example.invalid/a.png" }] }));
    const b64 = await generate({ baseUrl: "https://api.example.test", apiKey: "k", fetch }, input());
    expect(b64.images).toEqual([{ kind: "bytes", bytes: PNG }]);
    fetch.mockResolvedValue(response({ data: [{ url: "https://cdn.example.invalid/a.png" }] }));
    expect((await generate({ baseUrl: "https://api.example.test", apiKey: "k", fetch }, input())).images).toEqual([{ kind: "url", url: "https://cdn.example.invalid/a.png" }]);
    for (const bad of [
      {},
      { data: [] },
      { data: [{ b64_json: "%%%" }] },
      { data: [{ b64_json: "%%%", url: "https://cdn.example.invalid/a.png" }] },
      { data: [{ b64_json: null, url: "https://cdn.example.invalid/a.png" }] },
      { data: [{ b64_json: "", url: "https://cdn.example.invalid/a.png" }] },
      { data: [{ url: "https:cdn.example.invalid/a.png" }] },
      { data: [{ b64_json: Buffer.from(PNG).toString("base64"), error: { message: "bad" } }] },
      { data: [{ b64_json: Buffer.from(PNG).toString("base64") }, { url: "https://cdn.example.invalid/b.png" }] },
    ]) {
      fetch.mockResolvedValue(response(bad));
      await expect(generate({ baseUrl: "https://api.example.test", apiKey: "k", fetch }, input()), JSON.stringify(bad)).rejects.toMatchObject({ category: "invalid_response" });
    }
  });

  it("画板与 task.json roundtrip 保留 webp、quality、complexity，非法枚举判损坏", async () => {
    const board: Board = {
      ...newBoard("GPT 参数"),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "猫" },
        {
          id: "t1", type: "task", pos: [300, 0], size: [280, 260], extra: {}, model: SUNBURST,
          size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: 0,
          layer_decomposition: false, transparent_background: false, last_submitted: null,
          output_options: { output_format: "webp", response_format: "url", watermark: true, quality: "max", complexity: "low" },
        },
      ],
      edges: [{ from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} }],
    };
    const parsed = parseBoard(serializeBoard(board));
    expect(parsed.kind).toBe("ok");
    if (parsed.kind !== "ok") return;
    expect((parsed.board.nodes[1] as Extract<Board["nodes"][number], { type: "task" }>).output_options).toEqual({
      output_format: "webp", response_format: "url", watermark: true, quality: "max", complexity: "low",
    });
    const bad = structuredClone(board) as Board;
    (bad.nodes[1] as Extract<Board["nodes"][number], { type: "task" }>).output_options!.quality = "ultra" as never;
    expect(parseBoard(JSON.stringify(bad)).kind).toBe("corrupt");

    const files = new Map<string, Uint8Array>();
    const deps: RunDeps = {
      readFile: async (p) => { const b = files.get(p); if (!b) throw new Error("missing"); return b; },
      writeNewFile: async (p, b) => { files.set(p, b); },
      fetch: async () => response({}),
      now: () => new Date("2026-12-26T00:00:00Z"),
      schedule: () => () => undefined,
    };
    const prepared = await prepareJob(deps, { board, table: BUILTIN_TABLE, tableSha256: "digest", taskNodeId: "t1", userRoot: "/root" });
    const written = await writeJob(deps, "/root", prepared.job);
    expect(written.plan.model).toBe(`lzxsvn/${SUNBURST}`);
    const record = await readTaskRecord(deps, "/root", written.taskId);
    expect(record.output_options).toEqual({ output_format: "webp", response_format: "b64_json", watermark: false, quality: "max", complexity: "low" });
    expect(files.has(taskFilePath("/root", written.taskId, "task.json")!)).toBe(true);
  });

  it.each([
    ["普通 WebP", "webp", WEBP_1X1_OPAQUE, false],
    ["头标志为 0 但实际像素半透明的 WebP", "webp", WEBP_1X1_ALPHA_HINT_CLEARED, true],
    ["普通 PNG", "png", PNG_1X1_OPAQUE, false],
    ["普通 JPEG", "jpeg", JPEG_1X1, false],
    ["原生透明 WebP", "webp", WEBP_1X1_ALPHA, true],
    ["原生透明 PNG", "png", PNG, true],
  ] as const)("%s 经完整 executeJob 真实解码后落盘，透明通道由像素解码确认", async (_name, format, bytes, transparent) => {
    const board: Board = {
      ...newBoard("GPT 输出"),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "猫" },
        {
          id: "t1", type: "task", pos: [300, 0], size: [280, 260], extra: {}, model: FLARE,
          size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: 0,
          layer_decomposition: false, transparent_background: transparent, last_submitted: null,
          output_options: { output_format: format, response_format: "url", watermark: false },
        },
      ],
      edges: [{ from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} }],
    };
    const files = new Map<string, Uint8Array>();
    const deps: RunDeps = {
      readFile: async (p) => { const b = files.get(p); if (!b) throw new Error("missing"); return b; },
      writeNewFile: async (p, b) => { files.set(p, b); },
      fetch: async () => response({ data: [{ b64_json: Buffer.from(bytes).toString("base64") }] }),
      imageCodec: realTestImageCodec,
      now: () => new Date("2026-12-26T00:00:00Z"),
      schedule: () => () => undefined,
    };
    const prepared = await prepareJob(deps, { board, table: BUILTIN_TABLE, tableSha256: "digest", taskNodeId: "t1", userRoot: "/root" });
    const written = await writeJob(deps, "/root", prepared.job);
    const result = await executeJob(deps, { job: written, userRoot: "/root", baseUrl: "https://api.example.test", apiKey: "k" });
    expect(result.file).toBe(`result.${format === "jpeg" ? "jpg" : format}`);
    expect(files.get(`/root/${result.path}`)).toEqual(bytes);
  });

  it("realTestImageCodec 按 VP8L 实际像素判定透明性而非头提示位，坏 RIFF 与坏 VP8L 直接抛错", async () => {
    const vp8lPayload = (bytes: Uint8Array): Uint8Array => {
      const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
      return bytes.subarray(20, 20 + view.getUint32(16, true));
    };
    const pixelsOf = (bytes: Uint8Array): string[] =>
      [...decodeVp8l(vp8lPayload(bytes)).argb].map((pixel) => (pixel >>> 0).toString(16).padStart(8, "0"));

    expect(pixelsOf(WEBP_1X1_ALPHA)).toEqual(["80ff0000"]);
    expect(pixelsOf(WEBP_1X1_OPAQUE)).toEqual(["ffff0000"]);
    // 受控夹具只翻转 VP8L 头的 alpha_is_used 提示位，解码像素必须与原图一致。
    expect(pixelsOf(WEBP_1X1_ALPHA_HINT_ONLY)).toEqual(pixelsOf(WEBP_1X1_OPAQUE));
    expect(pixelsOf(WEBP_1X1_ALPHA_HINT_CLEARED)).toEqual(pixelsOf(WEBP_1X1_ALPHA));
    expect((await realTestImageCodec.decode(WEBP_1X1_ALPHA)).hasAlpha()).toBe(true);
    expect((await realTestImageCodec.decode(WEBP_1X1_ALPHA_HINT_CLEARED)).hasAlpha()).toBe(true);
    expect((await realTestImageCodec.decode(WEBP_1X1_OPAQUE)).hasAlpha()).toBe(false);
    expect((await realTestImageCodec.decode(WEBP_1X1_ALPHA_HINT_ONLY)).hasAlpha()).toBe(false);

    const badRiff = WEBP_1X1_OPAQUE.slice();
    badRiff[4] = badRiff[4]! ^ 1;
    await expect(realTestImageCodec.decode(badRiff)).rejects.toThrow(/riff/i);
    const badVp8l = WEBP_1X1_OPAQUE.slice();
    badVp8l[20] = 0;
    await expect(realTestImageCodec.decode(badVp8l)).rejects.toThrow(/vp8l/i);
  });

  it.each([
    ["普通 WebP 损坏数据（仅合法魔数）", "webp", CORRUPT_WEBP, false, "无法解码"],
    ["普通 PNG 损坏数据（仅合法魔数）", "png", CORRUPT_PNG, false, "无法解码"],
    ["普通 JPEG 损坏数据（仅合法魔数）", "jpeg", CORRUPT_JPEG, false, "无法解码"],
    ["透明 WebP 缺少透明像素", "webp", WEBP_1X1_OPAQUE, true, "未包含透明像素"],
    ["透明 WebP 头声称含 alpha 但实际像素全不透明", "webp", WEBP_1X1_ALPHA_HINT_ONLY, true, "未包含透明像素"],
    ["透明 PNG 缺少透明像素", "png", PNG_1X1_OPAQUE, true, "未包含透明像素"],
    ["透明 WebP 损坏数据", "webp", CORRUPT_WEBP, true, "无法解码"],
  ] as const)("GPT 拒绝%s，绝不记成成功或落盘结果", async (_name, format, bytes, transparent, expectedMsg) => {
    const board: Board = {
      ...newBoard("GPT 坏位图"),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "猫" },
        {
          id: "t1", type: "task", pos: [300, 0], size: [280, 260], extra: {}, model: SUNBURST,
          size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: 0,
          layer_decomposition: false, transparent_background: transparent, last_submitted: null,
          output_options: { output_format: format, response_format: "url", watermark: false },
        },
      ],
      edges: [{ from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} }],
    };
    const files = new Map<string, Uint8Array>();
    const deps: RunDeps = {
      readFile: async (p) => { const b = files.get(p); if (!b) throw new Error("missing"); return b; },
      writeNewFile: async (p, b) => { files.set(p, b); },
      fetch: async () => response({ data: [{ b64_json: Buffer.from(bytes).toString("base64") }] }),
      imageCodec: realTestImageCodec,
      now: () => new Date("2026-12-26T00:00:00Z"),
      schedule: () => () => undefined,
    };
    const prepared = await prepareJob(deps, { board, table: BUILTIN_TABLE, tableSha256: "digest", taskNodeId: "t1", userRoot: "/root" });
    const written = await writeJob(deps, "/root", prepared.job);
    await expect(executeJob(deps, { job: written, userRoot: "/root", baseUrl: "https://api.example.test", apiKey: "k" })).rejects.toMatchObject({
      category: "invalid_response",
      message: expect.stringContaining(expectedMsg),
    });
    expect([...files.keys()].some((p) => p.includes("/result."))).toBe(false);
  });

  it("GPT 拒绝声明格式不符和 GIF/SVG，不把它们当结果落盘", async () => {
    const GIF = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0]);
    const board: Board = {
      ...newBoard("GPT 坏输出"),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "猫" },
        {
          id: "t1", type: "task", pos: [300, 0], size: [280, 260], extra: {}, model: SUNBURST,
          size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: 0,
          layer_decomposition: false, transparent_background: false, last_submitted: null,
          output_options: { output_format: "webp", response_format: "url", watermark: false },
        },
      ],
      edges: [{ from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} }],
    };
    for (const bytes of [GIF, PNG, new TextEncoder().encode("<svg></svg>")]) {
      const files = new Map<string, Uint8Array>();
      const deps: RunDeps = {
        readFile: async (p) => { const b = files.get(p); if (!b) throw new Error("missing"); return b; },
        writeNewFile: async (p, b) => { files.set(p, b); },
        fetch: async () => response({ data: [{ b64_json: Buffer.from(bytes).toString("base64") }] }),
        imageCodec: realTestImageCodec,
        now: () => new Date("2026-12-26T00:00:00Z"),
        schedule: () => () => undefined,
      };
      const prepared = await prepareJob(deps, { board, table: BUILTIN_TABLE, tableSha256: "digest", taskNodeId: "t1", userRoot: "/root" });
      const written = await writeJob(deps, "/root", prepared.job);
      await expect(executeJob(deps, { job: written, userRoot: "/root", baseUrl: "https://api.example.test", apiKey: "k" })).rejects.toMatchObject({ category: "invalid_response" });
      expect([...files.keys()].some((p) => p.includes("/result."))).toBe(false);
    }
  });

  it("Seedream 显式 WebP 回落 PNG，原生透明输出仍只发 PNG，非原生透明编辑继续校验参考图 alpha", () => {
    const native = findModel(BUILTIN_TABLE, "doubao-seedream-5-5-261028")!;
    const nativeInput: GenerationInput = {
      model: native, text: "猫", nativeNegativePrompt: null, size: { width: 1024, height: 1024 }, references: [], transparentBackground: true,
      outputOptions: { output_format: "png", response_format: "url", watermark: false },
    };
    expect(buildGenerationRequest(nativeInput).body).toMatchObject({ background: "transparent" });
    const webpFallback = buildGenerationRequest({ ...nativeInput, outputOptions: { ...nativeInput.outputOptions!, output_format: "webp" } });
    expect(webpFallback.body).toMatchObject({ background: "transparent", output_format: "png" });
    expect(webpFallback.body.output_format).not.toBe("webp");

    const flash = findModel(BUILTIN_TABLE, "doubao-seedream-5-0-flash-260915")!;
    const editInput: GenerationInput = {
      model: flash, text: "改", nativeNegativePrompt: null, size: { width: 1024, height: 1024 },
      references: [{ mediaType: "image/png", bytes: PNG, hasAlpha: true }], transparentBackground: true,
      outputOptions: { output_format: "png", response_format: "url", watermark: false },
    };
    expect(buildGenerationRequest(editInput).body).toMatchObject({ background: "transparent" });
  });
});
