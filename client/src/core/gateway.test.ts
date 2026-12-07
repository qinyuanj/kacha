import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { BUILTIN_TABLE, findModel } from "./capabilities";
import { resolveSize } from "./size";
import { PNG_1X1 as PNG_BYTES, PNG_1X1_BASE64 as PNG_BASE64 } from "./testing/png";
import {
  backgroundMode,
  buildGenerationRequest,
  defaultOptimizePromptMode,
  defaultOutputOptions,
  effectiveOutputOptions,
  fetchResultImage,
  generate,
  GatewayError,
  isFlashShape,
  isLayerSize,
  isOptimizePromptMode,
  isSeedreamShape,
  LAYER_SIZES,
  listModels,
  parseGeneratedImages,
  sameOutputOptionsValue,
  supportsWatermarkParam,
  type FetchLike,
  type GenerationInput,
  type OptimizePromptMode,
} from "./gateway";

describe("isFlashShape", () => {
  it("只有 Flash 请求形态的模型为真，缺模型为假", () => {
    expect(["doubao-seedream-5-0-flash-260915", "doubao-seedream-5-0-pro-260628", "qwen-image-3.0", "不存在"].map((id) => isFlashShape(findModel(BUILTIN_TABLE, id)))).toEqual([true, false, false, false]);
  });
});

describe("Flash 图层官方契约合成回放，非网关实测", () => {
  const model = findModel(BUILTIN_TABLE, "doubao-seedream-5-0-flash-260915")!;
  const input = (): GenerationInput => ({ model, text: "", nativeNegativePrompt: null, size: { width: 1, height: 1 }, references: [{ mediaType: "image/png", bytes: PNG_BYTES }], layerDecomposition: true });
  it.each([
    [{ z_index: 1, url: "https://result.test/a" }],
    [{ z_index: 0, url: "https://result.test/base" }, { z_index: 1, url: "https://result.test/a" }],
    [{ z_index: 0, url: "https://result.test/base" }, { z_index: 0, url: "https://result.test/dup" }],
    [{ url: "https://result.test/base" }],
    [{ z_index: 0, url: "https://result.test/base" }, { z_index: 1, url: "https://result.test/a", bounding_box: { absolute: [0, 0, 10, 10], normalized: [0, 0, 1001, 10] } }],
    Array.from({ length: 18 }, (_, z_index) => ({ z_index, url: "https://result.test/a" })),
  ])("缺失关键字段、重复身份、坏 bbox 或超过16层整体协议失败 %#", async (...data) => {
    const fetch: FetchLike = async () => ({ status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ data }), arrayBuffer: async () => new ArrayBuffer(0) });
    await expect(generate({ baseUrl: "https://gateway.test", apiKey: "test", fetch }, input())).rejects.toMatchObject({ category: "invalid_response" });
  });
  it("自动拆分省略 prompt，使用专用 auto 而非 WxH", () => {
    expect(buildGenerationRequest(input()).body).toMatchObject({ layer_decomposition: true, size: "auto" });
    expect(buildGenerationRequest(input()).body).not.toHaveProperty("prompt");
    for (const layerSize of ["1K", "1.5K", "2K", "auto"] as const) expect(buildGenerationRequest({ ...input(), text: "拆分主体", layerSize }).body).toMatchObject({ size: layerSize, prompt: "拆分主体" });
  });
  it("乱序平铺 data 按 z_index 找底图并排序，可选名称与描述不臆造", async () => {
    const box = { absolute: [10, 20, 110, 220], normalized: [10, 20, 110, 220] };
    const data = [{ url: "https://result.test/two", z_index: 2, bounding_box: box, name: "主体" }, { url: "https://result.test/base", z_index: 0 }, { url: "https://result.test/one", z_index: 1, bounding_box: box }];
    const fetch: FetchLike = async () => ({ status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ data }), arrayBuffer: async () => new ArrayBuffer(0) });
    const result = await generate({ baseUrl: "https://gateway.test", apiKey: "test", fetch }, input());
    expect(result.images).toEqual([{ kind: "url", url: "https://result.test/base", layer: { z_index: 0 } }, { kind: "url", url: "https://result.test/one", layer: { z_index: 1, bounding_box: box } }, { kind: "url", url: "https://result.test/two", layer: { z_index: 2, bounding_box: box, name: "主体" } }]);
  });
});

describe("图层尺寸档", () => {
  it("只有 auto / 1K / 1.5K / 2K 四档，auto 在前", () => {
    expect(LAYER_SIZES).toEqual(["auto", "1K", "1.5K", "2K"]);
  });

  it.each(["auto", "1K", "1.5K", "2K"])("%s 是图层尺寸", (value) => {
    expect(isLayerSize(value)).toBe(true);
  });

  it.each(["3K", "1k", "", null, undefined, 1])("%s 不是图层尺寸", (value) => {
    expect(isLayerSize(value)).toBe(false);
  });
});

describe("Flash 普通请求", () => {
  it("输出 JPEG/base64 与水印选项贯穿实际载荷", () => {
    const model = findModel(BUILTIN_TABLE, "doubao-seedream-5-0-flash-260915")!;
    const { body } = buildGenerationRequest({ model, text: "猫", nativeNegativePrompt: null, size: { width: 1024, height: 1024 }, references: [], outputOptions: { output_format: "jpeg", response_format: "b64_json", watermark: true } });
    expect(body).toMatchObject({ output_format: "jpeg", response_format: "b64_json", watermark: true });
  });
  it("base64 普通响应产生一个结果，多项或混合坏项整体拒绝", async () => {
    const model = findModel(BUILTIN_TABLE, "doubao-seedream-5-0-flash-260915")!;
    const input: GenerationInput = { model, text: "猫", nativeNegativePrompt: null, size: { width: 1024, height: 1024 }, references: [] };
    const config = (body: unknown) => ({ baseUrl: "https://gateway.test", apiKey: "test", fetch: (async () => ({ status: 200, headers: { get: () => null }, text: async () => JSON.stringify(body), arrayBuffer: async () => new ArrayBuffer(0) })) as FetchLike });
    expect((await generate(config({ data: [{ b64_json: PNG_BASE64 }] }), input)).images).toEqual([{ kind: "bytes", bytes: PNG_BYTES }]);
    for (const data of [[{ url: "https://result.test/a" }, { url: "https://result.test/b" }], [{ url: "https://result.test/a" }, {}], [{ b64_json: "%%%" }], [{ url: "https://result.test/a", b64_json: PNG_BASE64 }]]) {
      await expect(generate(config({ data }), input)).rejects.toMatchObject({ category: "invalid_response" });
    }
  });
  it.each([0, 1, 3, 10])("普通参考图 %i 张保持顺序", (count) => {
    const model = findModel(BUILTIN_TABLE, "doubao-seedream-5-0-flash-260915")!;
    const references = Array.from({ length: count }, (_, i) => ({ mediaType: "image/png", bytes: new Uint8Array([i + 1]) }));
    const request = buildGenerationRequest({ model, text: "猫", nativeNegativePrompt: null, size: { width: 1024, height: 1024 }, references });
    if (count === 0) expect(request.body).not.toHaveProperty("image");
    else expect(request.body.image).toEqual(["data:image/png;base64,AQ==", "data:image/png;base64,Ag==", "data:image/png;base64,Aw==", "data:image/png;base64,BA==", "data:image/png;base64,BQ==", "data:image/png;base64,Bg==", "data:image/png;base64,Bw==", "data:image/png;base64,CA==", "data:image/png;base64,CQ==", "data:image/png;base64,Cg=="].slice(0, count));
  });
  it("拒绝超过参考图上限或非法实际生成尺寸", () => {
    const model = findModel(BUILTIN_TABLE, "doubao-seedream-5-0-flash-260915")!;
    const input: GenerationInput = { model, text: "猫", nativeNegativePrompt: null, size: { width: 1024, height: 1024 }, references: [] };
    expect(() => buildGenerationRequest({ ...input, references: Array.from({ length: 11 }, () => ({ mediaType: "image/png", bytes: PNG_BYTES })) })).toThrow(/10/);
    expect(() => buildGenerationRequest({ ...input, size: { width: 100, height: 100 } })).toThrow(/尺寸/);
  });
  it("使用专用接口、单结果默认选项及有序顶层参考图", () => {
    const model = findModel(BUILTIN_TABLE, "doubao-seedream-5-0-flash-260915")!;
    const request = buildGenerationRequest({ model, text: "图1 与图2", nativeNegativePrompt: "不发送原生负向", size: { width: 2048, height: 2048 }, references: [{ mediaType: "image/png", bytes: new Uint8Array([1]) }, { mediaType: "image/jpeg", bytes: new Uint8Array([2]) }] });
    expect(request).toEqual({ path: "/v1/images/generations", body: { model: model.model_id, prompt: "图1 与图2", size: "2048x2048", response_format: "url", output_format: "png", watermark: false, optimize_prompt_options: { mode: "standard" }, image: ["data:image/png;base64,AQ==", "data:image/jpeg;base64,Ag=="] } });
  });
  it("纯文生图 POST /v1/images/generations：顶层 model / prompt / size(WxH) / response_format:url，不带 image", async () => {
    const { body, path } = buildGenerationRequest(textInput({ model: seedreamFlash, size: { width: 2048, height: 2048 } }));
    expect(path).toBe("/v1/images/generations");
    expect(body).toMatchObject({ model: "doubao-seedream-5-0-flash-260915", prompt: "一只橘猫", size: "2048x2048", response_format: "url" });
    expect(body).not.toHaveProperty("sequential_image_generation");
    expect(body).not.toHaveProperty("image");
  });
});

describe("Seedream 5.5 请求体（复用 Flash 请求形状，只换 model）", () => {
  const five = findModel(BUILTIN_TABLE, "doubao-seedream-5-5-261028")!;
  const ref = (i: number, mediaType = "image/png") => ({ mediaType, bytes: new Uint8Array([i]) });
  const input = (patch: Partial<GenerationInput> = {}): GenerationInput => ({ model: five, text: "一只橘猫", nativeNegativePrompt: null, size: { width: 2048, height: 2048 }, references: [], ...patch });

  it("文生图：顶层 model / prompt / size(WxH) / output_format / watermark，不发 image 与图层字段", () => {
    const request = buildGenerationRequest(input());
    expect(request).toEqual({
      path: "/v1/images/generations",
      body: { model: "doubao-seedream-5-5-261028", prompt: "一只橘猫", size: "2048x2048", response_format: "url", output_format: "png", watermark: false, optimize_prompt_options: { mode: "standard" } },
    });
    expect(request.body).not.toHaveProperty("image");
    expect(request.body).not.toHaveProperty("layer_decomposition_options");
    expect(request.body).not.toHaveProperty("sequential_image_generation");
  });

  it("单图编辑：一张参考图按序进顶层 image", () => {
    const { body } = buildGenerationRequest(input({ size: { width: 1024, height: 1024 }, references: [ref(1)] }));
    expect(body).toEqual({
      model: "doubao-seedream-5-5-261028",
      prompt: "一只橘猫",
      size: "1024x1024",
      response_format: "url",
      output_format: "png",
      watermark: false,
      optimize_prompt_options: { mode: "standard" },
      image: ["data:image/png;base64,AQ=="],
    });
  });

  it("图层拆分：参考图按拆分规则校验，输出张数仍按 layer_max_images 发 30", () => {
    const layer = input({ layerDecomposition: true, layerSize: "auto", references: [ref(1)] });
    expect(buildGenerationRequest(layer).body).toMatchObject({ layer_decomposition: true, max_images: 30 });
    expect(() => buildGenerationRequest({ ...layer, references: [ref(1), ref(2)] })).toThrow(/图层拆分只接受 1 张参考图/);
  });

  it("多参考图 10 张按序进 image；第 11 张在本地拦下", () => {
    const ten = Array.from({ length: 10 }, (_, i) => ref(i + 1));
    const { body } = buildGenerationRequest(input({ references: ten }));
    expect(body.image).toEqual(["data:image/png;base64,AQ==", "data:image/png;base64,Ag==", "data:image/png;base64,Aw==", "data:image/png;base64,BA==", "data:image/png;base64,BQ==", "data:image/png;base64,Bg==", "data:image/png;base64,Bw==", "data:image/png;base64,CA==", "data:image/png;base64,CQ==", "data:image/png;base64,Cg=="]);
    expect(() => buildGenerationRequest(input({ references: [...ten, ref(11)] }))).toThrow(/10/);
  });

  it("尺寸档 1K / 1.5K / 2K 换算成精确 WxH", () => {
    const rule = five.workflows.text_to_image.size_rule;
    for (const [tier, ratio] of [["1K", "1:1"], ["1.5K", "16:9"], ["2K", "4:3"]] as const) {
      const px = resolveSize(rule, { tier, ratio, width: null, height: null })!;
      expect(buildGenerationRequest(input({ size: px })).body.size).toBe(`${px.width}x${px.height}`);
    }
  });

  it("自定义像素越界在本地拦下：低于 921600、高于 4624220、宽高比超出 1/16–16", () => {
    for (const size of [{ width: 959, height: 960 }, { width: 2152, height: 2152 }, { width: 240, height: 3845 }]) expect(() => buildGenerationRequest(input({ size }))).toThrow(/尺寸/);
    for (const size of [{ width: 960, height: 960 }, { width: 240, height: 3840 }, { width: 2816, height: 1584 }]) expect(buildGenerationRequest(input({ size })).body.size).toBe(`${size.width}x${size.height}`);
  });

  it("透明背景：单张带透明通道的 PNG 参考图附带 background:transparent，JPEG 输出在本地拦下", () => {
    const alpha = { mediaType: "image/png", bytes: PNG_BYTES, hasAlpha: true };
    const { body } = buildGenerationRequest(input({ references: [alpha], transparentBackground: true }));
    expect(body.background).toBe("transparent");
    expect(body.output_format).toBe("png");
    expect(buildGenerationRequest(input({ references: [alpha] })).body).not.toHaveProperty("background");
    expect(() => buildGenerationRequest(input({ references: [alpha], transparentBackground: true, outputOptions: { output_format: "jpeg", response_format: "url", watermark: false } }))).toThrow(/PNG/);
  });

  const transparentBoundaryCases: { name: string; patch: Partial<GenerationInput> }[] = [
    { name: "无图", patch: { references: [] } },
    { name: "多图", patch: { references: [{ mediaType: "image/png", bytes: PNG_BYTES, hasAlpha: true }, { mediaType: "image/png", bytes: PNG_BYTES, hasAlpha: true }] } },
    { name: "无 alpha", patch: { references: [{ mediaType: "image/png", bytes: PNG_BYTES, hasAlpha: false }] } },
    { name: "未知 alpha", patch: { references: [{ mediaType: "image/png", bytes: PNG_BYTES }] } },
    { name: "JPEG 输出", patch: { outputOptions: { output_format: "jpeg", response_format: "url", watermark: false } } },
  ];
  it.each(transparentBoundaryCases)("网关发送边界拒绝 $name 的透明组合", ({ patch }) => {
    const transparentInput = (): GenerationInput => ({
      model: findModel(BUILTIN_TABLE, "doubao-seedream-5-0-flash-260915")!,
      text: "改色",
      nativeNegativePrompt: null,
      size: { width: 1024, height: 1024 },
      references: [{ mediaType: "image/png", bytes: PNG_BYTES, hasAlpha: true }],
      transparentBackground: true,
    });
    expect(() => buildGenerationRequest({ ...transparentInput(), ...patch })).toThrow();
  });
});

describe("Flash 真实脱敏夹具回放（替代字节为合成，不证明视觉语义）", () => {
  for (const file of ["text.json", "overlay.json", "transparent.json"]) it(file, async () => {
    const exchange = loadFixture("2026-10-09-team-gateway-flash", file);
    const body = exchange.request.body as Record<string, any>;
    const calls: Recorded[] = [];
    const config = { baseUrl: "http://fixture.test", apiKey: "test", fetch: (async (url, init) => {
      calls.push({ url, method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : undefined });
      return { status: exchange.response.status, headers: { get: (name: string) => exchange.response.headers[name] ?? null }, text: async () => JSON.stringify(exchange.response.body), arrayBuffer: async () => PNG_BYTES.slice().buffer };
    }) as FetchLike };
    const model = findModel(BUILTIN_TABLE, body.model)!;
    const [width, height] = body.size.split("x").map(Number);
    const references = (body.image ?? []).map(() => ({ mediaType: "image/png", bytes: PNG_BYTES, ...(file === "transparent.json" ? { hasAlpha: true } : {}) }));
    const result = await generate(config, { model, text: body.prompt, nativeNegativePrompt: null, size: { width, height }, references, transparentBackground: body.background === "transparent" });
    const actual = calls[0].body as Record<string, unknown>;
    const { optimize_prompt_options, ...recordedFields } = actual;
    expectMatchesFixture(recordedFields, body);
    expect(optimize_prompt_options).toEqual({ mode: "standard" });
    expect(result.images).toEqual([{ kind: "url", url: "https://example.invalid/redacted" }]);
    expect(await fetchResultImage(config.fetch, result.images[0])).toEqual(PNG_BYTES);
  });
});

const FIXTURE_DIRS = [
  "2026-08-17-team-gateway",
  "2026-08-29-team-gateway-edit-json",
  "2026-08-31-team-gateway-edit-boundaries",
  "2026-09-16-team-gateway-multiturn-refs-mask",
];
const SEEDREAM_DIR = "2026-09-17-team-gateway-seedream";

interface Exchange {
  request: { method: string; path: string; headers: Record<string, string>; body: unknown };
  response: { status: number; headers: Record<string, string>; body: unknown };
}

const fixtureUrl = (dir: string, file = "") => new URL(`../../../contracts/fixtures/${dir}/${file}`, import.meta.url);

function loadFixture(dir: string, file: string): Exchange {
  return JSON.parse(readFileSync(fixtureUrl(dir, file), "utf8"));
}

const allExchanges = [...FIXTURE_DIRS, SEEDREAM_DIR].flatMap((dir) =>
  readdirSync(fixtureUrl(dir))
    .filter((f) => f.endsWith(".json") && f !== "manifest.json")
    .map((file) => ({ name: `${dir}/${file}`, exchange: loadFixture(dir, file) })),
);

/** 把脱敏占位还原成可解码的内容，便于回放。 */
function unredact(value: unknown): unknown {
  if (value === "[REDACTED_IMAGE]") return PNG_BASE64;
  if (Array.isArray(value)) return value.map(unredact);
  if (typeof value === "object" && value !== null) return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, unredact(v)]));
  return value;
}

/** 夹具里的脱敏占位匹配任意实际值；其余逐项相等。 */
function expectMatchesFixture(actual: unknown, expected: unknown, path = "body"): void {
  if (expected === "[REDACTED_PROMPT]" || expected === "[REDACTED]") {
    expect(typeof actual, path).toBe("string");
    return;
  }
  if (typeof expected === "string" && expected.endsWith("[REDACTED_IMAGE]")) {
    expect(typeof actual, path).toBe("string");
    expect((actual as string).startsWith(expected.slice(0, -"[REDACTED_IMAGE]".length)), path).toBe(true);
    return;
  }
  if (Array.isArray(expected)) {
    expect(Array.isArray(actual), path).toBe(true);
    expect((actual as unknown[]).length, `${path}.length`).toBe(expected.length);
    expected.forEach((e, i) => expectMatchesFixture((actual as unknown[])[i], e, `${path}[${i}]`));
    return;
  }
  if (typeof expected === "object" && expected !== null) {
    expect(Object.keys(actual as object).sort(), path).toEqual(Object.keys(expected).sort());
    for (const [k, v] of Object.entries(expected)) expectMatchesFixture((actual as Record<string, unknown>)[k], v, `${path}.${k}`);
    return;
  }
  expect(actual, path).toEqual(expected);
}

interface Recorded {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: unknown;
}

function replay(exchange: Exchange, images: (url: string) => Uint8Array | undefined = () => undefined): { fetch: FetchLike; calls: Recorded[] } {
  const calls: Recorded[] = [];
  const fetch: FetchLike = async (url, init) => {
    calls.push({ url, method: init.method, headers: init.headers, body: init.body === undefined ? null : JSON.parse(init.body) });
    const bytes = images(url);
    if (bytes) return { status: 200, headers: new Headers({ "Content-Type": "image/png" }), text: async () => "", arrayBuffer: async () => bytes.slice().buffer };
    const text = JSON.stringify(unredact(exchange.response.body));
    return {
      status: exchange.response.status,
      headers: new Headers(exchange.response.headers),
      text: async () => text,
      arrayBuffer: async () => new TextEncoder().encode(text).buffer,
    };
  };
  return { fetch, calls };
}

const qwenPro = findModel(BUILTIN_TABLE, "qwen-image-3.0-pro")!;
const seedreamPro = findModel(BUILTIN_TABLE, "doubao-seedream-5-0-pro-260628")!;
const seedreamFlash = findModel(BUILTIN_TABLE, "doubao-seedream-5-0-flash-260915")!;
const png = { mediaType: "image/png", bytes: PNG_BYTES };

const textInput = (patch: Partial<GenerationInput> = {}): GenerationInput => ({
  model: qwenPro,
  text: "一只橘猫",
  nativeNegativePrompt: null,
  size: { width: 1024, height: 1024 },
  references: [],
  ...patch,
});

const BASE = "http://gateway.test:3001";

describe("网关适配器：请求载荷对照夹具", () => {
  it("文生图 POST /v1/images/generations，字段 model / prompt / negative_prompt / n / size(WxH) / fixed_params", async () => {
    const fixture = loadFixture("2026-08-17-team-gateway", "text-parameters-result.json");
    const { fetch, calls } = replay(fixture);
    await generate({ baseUrl: `${BASE}/`, apiKey: "sk-test", fetch }, textInput({ nativeNegativePrompt: "模糊" }));
    expect(calls[0].url).toBe(`${BASE}/v1/images/generations`);
    expect(calls[0].method).toBe("POST");
    expectMatchesFixture(calls[0].headers, fixture.request.headers, "headers");
    expect(calls[0].headers.Authorization).toBe("Bearer sk-test");
    // 出图数量整条取消，客户端固定传 1（夹具当时实测的是 n=2）。
    expectMatchesFixture(calls[0].body, { ...(fixture.request.body as object), n: 1 });
    expect(calls[0].body).toMatchObject({ size: "1024x1024", negative_prompt: "模糊", watermark: false, prompt: "一只橘猫" });
  });

  it("负向提示词为空时文生图不带 negative_prompt", () => {
    const { body } = buildGenerationRequest(textInput());
    expect(body).not.toHaveProperty("negative_prompt");
  });

  it("图片编辑走 generations 顶层 image / negative_prompt / size(WxH)，不再发送旧 JSON 透传字段", () => {
    const refs = [png, { mediaType: "image/jpeg", bytes: new Uint8Array([1]) }];
    const { path, body } = buildGenerationRequest(textInput({ nativeNegativePrompt: "模糊", references: refs }));
    expect(path).toBe("/v1/images/generations");
    expect(body).toMatchObject({ model: qwenPro.model_id, prompt: "一只橘猫", negative_prompt: "模糊", n: 1, size: "1024x1024", watermark: false });
    expect(body.image).toHaveLength(2);
    expect((body.image as string[])[0].startsWith("data:image/png;base64,")).toBe(true);
    expect((body.image as string[])[1]).toBe("data:image/jpeg;base64,AQ==");
    expect(body).not.toHaveProperty("input");
    expect(body).not.toHaveProperty("parameters");
  });

  it("图片编辑生成请求使用当前网关契约并解析既有响应", async () => {
    const fixture = loadFixture("2026-08-29-team-gateway-edit-json", "edit-json-single.json");
    const { fetch, calls } = replay(fixture);
    await generate({ baseUrl: BASE, apiKey: "sk-test", fetch }, textInput({ text: "本次提供 1 张参考图。\n一只橘猫", references: [png] }));
    expect(calls[0].url).toBe(`${BASE}/v1/images/generations`);
    expectMatchesFixture(calls[0].headers, fixture.request.headers, "headers");
    expect(calls[0].body).toMatchObject({ model: qwenPro.model_id, prompt: "本次提供 1 张参考图。\n一只橘猫", size: "1024x1024", n: 1, watermark: false });
    expect(((calls[0].body as Record<string, unknown>).image as string[])[0].startsWith("data:image/png;base64,")).toBe(true);
    expect(calls[0].body).not.toHaveProperty("input");
    expect(calls[0].body).not.toHaveProperty("parameters");
  });

  it("三张参考图按序进入顶层 image，发送文本原样放在 prompt", () => {
    const refs = [png, { mediaType: "image/jpeg", bytes: new Uint8Array([1]) }, { mediaType: "image/webp", bytes: new Uint8Array([2]) }];
    const text = "本次提供 3 张参考图，按顺序为图1、图2、图3。\n把图3的帽子戴到图1头上";
    const { path, body } = buildGenerationRequest(textInput({ text, references: refs }));
    expect(path).toBe("/v1/images/generations");
    const images = body.image as string[];
    expect(images).toHaveLength(3);
    expect(images[0].startsWith("data:image/png;base64,")).toBe(true);
    expect(images[1]).toBe("data:image/jpeg;base64,AQ==");
    expect(images[2]).toBe("data:image/webp;base64,Ag==");
    expect(body.prompt).toBe(text);
  });

  it("qwen 图片编辑的原生负向放进顶层 negative_prompt", () => {
    const { body } = buildGenerationRequest(textInput({ nativeNegativePrompt: "文字", references: [png] }));
    expect(body.negative_prompt).toBe("文字");
    expect(body.prompt).not.toContain("文字");
    expect(buildGenerationRequest(textInput({ references: [png] })).body).not.toHaveProperty("negative_prompt");
  });

  it("request_shape 未实现的模型拒绝构造请求", () => {
    const unknown = { ...qwenPro, request_shape: "unknown_shape" };
    expect(() => buildGenerationRequest(textInput({ model: unknown }))).toThrow(GatewayError);
  });

  it("模型发现 GET /v1/models 取 data[].id", async () => {
    const fixture = loadFixture("2026-08-17-team-gateway", "models-success.json");
    const { fetch, calls } = replay(fixture);
    const ids = await listModels({ baseUrl: BASE, apiKey: "k", fetch });
    expect(calls[0]).toMatchObject({ url: `${BASE}/v1/models`, method: "GET", body: null });
    expectMatchesFixture(calls[0].headers, fixture.request.headers, "headers");
    expect(ids).toContain("qwen-image-3.0-pro");
    expect(ids).toHaveLength(10);
  });
});

describe("多轮链式的背景默认值（#177）", () => {
  // 三态：单轮不发字段（服务端默认 auto）、链式轮默认 opaque、用户显式开透明背景优先于链式默认值。
  it.each([
    ["单轮", {}, null],
    ["链式轮", { chainedEdit: true }, "opaque"],
    ["单轮且用户开透明背景", { transparentBackground: true }, "transparent"],
    ["链式轮且用户开透明背景", { chainedEdit: true, transparentBackground: true }, "transparent"],
  ] as const)("backgroundMode：%s", (_name, input, expected) => {
    expect(backgroundMode(input)).toBe(expected);
  });

  it("链式轮请求体带 background: opaque；单轮不带该字段", () => {
    const chained = (model: NonNullable<Parameters<typeof textInput>[0]>["model"]) =>
      buildGenerationRequest(textInput({ model, references: [png], chainedEdit: true, size: { width: 2048, height: 2048 } })).body;
    const single = (model: NonNullable<Parameters<typeof textInput>[0]>["model"]) =>
      buildGenerationRequest(textInput({ model, references: [png], size: { width: 2048, height: 2048 } })).body;
    expect(chained(seedreamPro).background).toBe("opaque");
    expect(chained(seedreamFlash).background).toBe("opaque");
    expect(single(seedreamPro)).not.toHaveProperty("background");
    expect(single(seedreamFlash)).not.toHaveProperty("background");
  });

  it("链式轮用户显式开透明背景：发 transparent，不被链式默认值覆盖", () => {
    const alpha = { mediaType: "image/png", bytes: PNG_BYTES, hasAlpha: true };
    const chainedTransparent = (model: NonNullable<Parameters<typeof textInput>[0]>["model"]) =>
      buildGenerationRequest(textInput({ model, references: [alpha], transparentBackground: true, chainedEdit: true })).body;
    expect(chainedTransparent(seedreamPro).background).toBe("transparent");
    expect(chainedTransparent(seedreamFlash).background).toBe("transparent");
  });
});

describe("网关适配器：Seedream 请求形态对照夹具", () => {
  /** 夹具的 image 整体脱敏成一个占位串；客户端发 data-URL 数组，单独断言。 */
  function expectSeedreamBody(actual: Record<string, unknown>, fixture: Exchange, imageCount: number): void {
    const { image: expectedImage, ...expected } = fixture.request.body as Record<string, unknown>;
    const { image, ...rest } = actual;
    expectMatchesFixture(rest, expected);
    if (expectedImage === undefined) {
      expect(image).toBeUndefined();
      return;
    }
    expect(Array.isArray(image)).toBe(true);
    expect((image as string[]).length).toBe(imageCount);
  }

  it("参考图按序进顶层 image（data-URL 数组），发送文本原样进顶层 prompt", () => {
    const fixture = loadFixture(SEEDREAM_DIR, "pro-refs-tu-3.json");
    const refs = [png, { mediaType: "image/jpeg", bytes: new Uint8Array([1]) }, { mediaType: "image/webp", bytes: new Uint8Array([2]) }];
    const { path, body } = buildGenerationRequest(textInput({ model: seedreamPro, text: "本次提供 3 张参考图，按顺序为图1、图2、图3。\n把图3的帽子戴到图1头上", size: { width: 2048, height: 2048 }, references: refs }));
    expect(path).toBe("/v1/images/generations");
    expectSeedreamBody(body, fixture, 3);
    expect((body.image as string[])[0].startsWith("data:image/png;base64,")).toBe(true);
    expect((body.image as string[]).slice(1)).toEqual(["data:image/jpeg;base64,AQ==", "data:image/webp;base64,Ag=="]);
    expect(body.prompt).toBe("本次提供 3 张参考图，按顺序为图1、图2、图3。\n把图3的帽子戴到图1头上");
    expect(body).not.toHaveProperty("input");
    expect(body).not.toHaveProperty("parameters");
  });

  it("区域指示：叠加图紧随原图进顶层 image", () => {
    const overlay = { mediaType: "image/png", bytes: new Uint8Array([9]) };
    const text = "本次提供 2 张参考图，按顺序为图1、图2。\n把紫色区域改成红色\n图2 是图1 的标注版";
    const { body } = buildGenerationRequest(textInput({ model: seedreamFlash, text, size: { width: 2048, height: 2048 }, references: [png, overlay] }));
    expect((body.image as string[]).length).toBe(2);
    expect((body.image as string[])[1]).toBe("data:image/png;base64,CQ==");
    expect(body.prompt).toBe(text);
  });

  it("透明背景：pro 打开开关附带 background:transparent；关闭不带", () => {
    const fixture = loadFixture(SEEDREAM_DIR, "pro-transparent-1.json");
    const input = textInput({ model: seedreamPro, size: { width: 2048, height: 2048 }, references: [png], transparentBackground: true });
    const { body } = buildGenerationRequest(input);
    expectSeedreamBody(body, fixture, 1);
    expect(body.background).toBe("transparent");
    const ctl = loadFixture(SEEDREAM_DIR, "pro-transparent-ctl.json");
    const off = buildGenerationRequest({ ...input, transparentBackground: false }).body;
    expectSeedreamBody(off, ctl, 1);
  });

  it("无原生负向字段：不发 negative_prompt（负向已由发送计划拼进文本）", () => {
    const edit = buildGenerationRequest(textInput({ model: seedreamPro, text: "本次提供 1 张参考图。\n一只橘猫\n避免出现：模糊", references: [png] })).body;
    expect(edit.prompt).toBe("本次提供 1 张参考图。\n一只橘猫\n避免出现：模糊");
    expect(edit).not.toHaveProperty("negative_prompt");
    expect(buildGenerationRequest(textInput({ model: seedreamFlash })).body).not.toHaveProperty("negative_prompt");
  });

  it("透明背景：能力表不支持的 qwen 即使开关打开也不发 background", () => {
    expect(buildGenerationRequest(textInput({ references: [png], transparentBackground: true })).body).not.toHaveProperty("background");
  });

  it("出图取顶层 data[].url，不看 metadata.output.choices", async () => {
    const fixture = loadFixture(SEEDREAM_DIR, "pro-region-overlay-1.json");
    const { fetch } = replay(fixture);
    const { images, requestId } = await generate({ baseUrl: BASE, apiKey: "k", fetch }, textInput({ model: seedreamPro, references: [png, png] }));
    expect(images).toEqual([{ kind: "url", url: "https://example.invalid/redacted" }]);
    expect(requestId).toBe(fixture.response.headers["X-Oneapi-Request-Id"]);
  });

});

/** 回放用输入：Seedream 夹具按文件名前缀选模型（响应按请求形态解析），其余按 qwen。 */
function replayInput(name: string, exchange: Exchange): GenerationInput {
  const body = exchange.request.body as Record<string, unknown>;
  if (name.startsWith(`${SEEDREAM_DIR}/`)) {
    return textInput({ model: seedreamPro, references: "image" in body ? [png] : [] });
  }
  return textInput();
}

describe("网关适配器：夹具响应回放", () => {
  const expectations: Record<number, string> = { 400: "rejected", 401: "auth", 503: "server" };

  // Lite 夹具保留为历史证据、/v1/images/edits 已退役，都不回放；其余每个夹具目录 × 状态码只回放第一例。
  const seen = new Set<string>();
  const replayed = allExchanges.filter(({ name, exchange }) => {
    if (name.includes("/lite-") || exchange.request.path === "/v1/images/edits") return false;
    const key = `${name.split("/")[0]} ${exchange.response.status}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  for (const { name, exchange } of replayed) {
    it(name, async () => {
      const { fetch } = replay(exchange, (url) => (url.startsWith("https://example.invalid/") ? PNG_BYTES : undefined));
      const config = { baseUrl: BASE, apiKey: "k", fetch };
      const run =
        exchange.request.path === "/v1/models"
          ? listModels(config)
          : generate(config, replayInput(name, exchange));
      if (exchange.response.status === 200) {
        const outcome = await run;
        if (exchange.request.path === "/v1/models") expect(outcome).toContain("qwen-image-3.0-pro");
        else expect(await fetchResultImage(fetch, (outcome as Awaited<ReturnType<typeof generate>>).images[0])).toEqual(PNG_BYTES);
      } else {
        const error = await run.then(
          () => null,
          (e) => e,
        );
        expect(error).toBeInstanceOf(GatewayError);
        expect(error.category).toBe(expectations[exchange.response.status]);
        expect(error.status).toBe(exchange.response.status);
        expect(error.requestId).toBe(exchange.response.headers["X-Oneapi-Request-Id"]);
        if (name.includes("pro-limit-11")) expect(error.message).toContain("number of reference images cannot exceed 10");
      }
    });
  }
});

describe("出图解析与错误映射", () => {
  it("出图真源是 metadata.output.choices[].message.content[].image，不看顶层 data", () => {
    const body = {
      data: [{ url: "https://wrong.invalid/last" }],
      metadata: { output: { choices: [{ message: { content: [{ image: "https://right.invalid/first" }, { text: "x" }, { image: PNG_BASE64 }] } }] } },
    };
    const images = parseGeneratedImages(body);
    expect(images).toEqual([{ kind: "url", url: "https://right.invalid/first" }, { kind: "bytes", bytes: PNG_BYTES }]);
  });

  it("兼容 data URI 形式的 base64", () => {
    const images = parseGeneratedImages({ metadata: { output: { choices: [{ message: { content: [{ image: `data:image/png;base64,${PNG_BASE64}` }] } }] } } });
    expect(images).toEqual([{ kind: "bytes", bytes: PNG_BYTES }]);
  });

  it("200 但没有出图 → 响应无效", async () => {
    const fetch: FetchLike = async () => ({ status: 200, headers: new Headers(), text: async () => "{\"data\":[]}", arrayBuffer: async () => new ArrayBuffer(0) });
    await expect(generate({ baseUrl: BASE, apiKey: "k", fetch }, textInput())).rejects.toMatchObject({ category: "invalid_response" });
  });

  it("HTTP 400 保留错误码和说明；嵌套 JSON 不重复错误码", async () => {
    const code = "OutputImageSensitiveContentDetected.PolicyViolation";
    const bodies = [
      { error: { code, message: "The request failed because the output was blocked" } },
      { error: { message: JSON.stringify({ error: { code, message: "The request failed because the output was blocked" } }) } },
    ];
    for (const body of bodies) {
      const fetch: FetchLike = async () => ({ status: 400, headers: new Headers(), text: async () => JSON.stringify(body), arrayBuffer: async () => new ArrayBuffer(0) });
      const error = await generate({ baseUrl: BASE, apiKey: "k", fetch }, textInput()).catch((e) => e);
      expect(error.message).toContain(code);
      expect(error.message).toContain("The request failed because the output");
      expect(error.message.split(code)).toHaveLength(2);
    }
  });

  it("429 → 限流；其他 4xx → 网关拒绝；5xx → 服务错误；fetch 抛错 → 网络不可达；只发一次", async () => {
    for (const [status, category] of [
      [429, "rate_limited"],
      [404, "rejected"],
      [502, "server"],
    ] as const) {
      let count = 0;
      const fetch: FetchLike = async () => {
        count++;
        return { status, headers: new Headers(), text: async () => "not json", arrayBuffer: async () => new ArrayBuffer(0) };
      };
      await expect(generate({ baseUrl: BASE, apiKey: "k", fetch }, textInput())).rejects.toMatchObject({ category, status });
      expect(count).toBe(1);
    }
    const offline: FetchLike = async () => {
      throw new TypeError("error sending request");
    };
    await expect(generate({ baseUrl: BASE, apiKey: "k", fetch: offline }, textInput())).rejects.toMatchObject({ category: "network", status: null });
  });

  it("未配置密钥或地址时不发请求", async () => {
    const fetch: FetchLike = async () => {
      throw new Error("不应发出请求");
    };
    await expect(listModels({ baseUrl: BASE, apiKey: "", fetch })).rejects.toMatchObject({ category: "config" });
    await expect(listModels({ baseUrl: "", apiKey: "k", fetch })).rejects.toMatchObject({ category: "config" });
  });

  it("错误信息不带密钥", async () => {
    const fetch: FetchLike = async () => ({
      status: 401,
      headers: new Headers(),
      text: async () => JSON.stringify({ error: { message: "Invalid token sk-secret-123" } }),
      arrayBuffer: async () => new ArrayBuffer(0),
    });
    const error = await listModels({ baseUrl: BASE, apiKey: "sk-secret-123", fetch }).catch((e) => e);
    expect(String(error.message)).not.toContain("sk-secret-123");
  });
});

describe("实验 B/C 参数显式控制：watermark、optimize_prompt_options 与 chainedOpaqueBackground", () => {
  const five = findModel(BUILTIN_TABLE, "doubao-seedream-5-5-261028")!;

  it("模型形态与默认参数判定：按能力表区分支持的输出格式、水印与提示词润色档位", () => {
    expect([seedreamFlash, five, seedreamPro, qwenPro, undefined].map((m) => isSeedreamShape(m))).toEqual([true, true, true, false, false]);
    expect([seedreamFlash, five, seedreamPro, qwenPro, undefined].map((m) => supportsWatermarkParam(m))).toEqual([true, true, true, true, false]);
    expect([seedreamFlash, five, seedreamPro, qwenPro, undefined].map((m) => defaultOptimizePromptMode(m))).toEqual(["standard", "standard", "standard", null, null]);
    expect(isOptimizePromptMode("fast")).toBe(true);
    expect(isOptimizePromptMode("off")).toBe(false);
    expect(isOptimizePromptMode("turbo")).toBe(false);
    expect(defaultOutputOptions(seedreamPro)).toEqual({ output_format: "png", response_format: "url", watermark: false });
    expect(defaultOutputOptions({ ...seedreamPro, fixed_params: { watermark: true, output_format: "jpeg" } })).toEqual({
      output_format: "jpeg",
      response_format: "url",
      watermark: true,
    });
    expect(effectiveOutputOptions(seedreamPro, { output_format: "jpeg", response_format: "b64_json", watermark: true })).toEqual({
      output_format: "jpeg",
      response_format: "url",
      watermark: true,
    });
    expect(effectiveOutputOptions(qwenPro, { output_format: "jpeg", response_format: "b64_json", watermark: true })).toEqual({
      output_format: "png",
      response_format: "url",
      watermark: true,
    });
    expect(sameOutputOptionsValue(defaultOutputOptions(five), { output_format: "png", response_format: "url", watermark: false })).toBe(true);
    expect(sameOutputOptionsValue(defaultOutputOptions(five), { output_format: "png", response_format: "url", watermark: true })).toBe(false);
  });

  it("Seedream 5.0 pro：支持显式覆盖 watermark / output_format 与 fast 润色模式，默认 standard 保持不冗余发送", () => {
    const { body } = buildGenerationRequest(
      textInput({
        model: seedreamPro,
        size: { width: 2048, height: 2048 },
        outputOptions: { output_format: "jpeg", response_format: "url", watermark: true },
        optimizePromptMode: "fast",
      }),
    );
    expect(body).toMatchObject({ output_format: "jpeg", watermark: true, optimize_prompt_options: { mode: "fast" } });

    const std = buildGenerationRequest(textInput({ model: seedreamPro, size: { width: 2048, height: 2048 }, optimizePromptMode: "standard" })).body;
    expect(std).not.toHaveProperty("optimize_prompt_options");
  });

  it("Seedream 5.0 Flash / 5.5：仅支持 standard，传入不支持的 fast 自动回落 standard，非法值拒绝", () => {
    for (const model of [seedreamFlash, five]) {
      const clamped = buildGenerationRequest(textInput({ model, size: { width: 1024, height: 1024 }, optimizePromptMode: "fast" })).body;
      expect(clamped.optimize_prompt_options).toEqual({ mode: "standard" });
      expect(() => buildGenerationRequest(textInput({ model, size: { width: 1024, height: 1024 }, optimizePromptMode: "bad" as OptimizePromptMode }))).toThrow(/提示词优化/);
    }
  });

  it("Qwen：显式水印开关覆盖 fixed_params.watermark，不引入 output_format", () => {
    const { body } = buildGenerationRequest(textInput({ model: qwenPro, outputOptions: { output_format: "jpeg", response_format: "url", watermark: true } }));
    expect(body.watermark).toBe(true);
    expect(body).not.toHaveProperty("output_format");
  });

  it("chainedOpaqueBackground: false 关闭链式默认 opaque；图层拆分禁用 background；透明背景仍优先 transparent", () => {
    expect(backgroundMode({ chainedEdit: true, chainedOpaqueBackground: false })).toBeNull();
    expect(backgroundMode({ chainedEdit: true, layerDecomposition: true })).toBeNull();
    expect(backgroundMode({ chainedEdit: true, chainedOpaqueBackground: false, transparentBackground: true })).toBe("transparent");
    const body = buildGenerationRequest(textInput({ model: five, size: { width: 1024, height: 1024 }, references: [png], chainedEdit: true, chainedOpaqueBackground: false })).body;
    expect(body).not.toHaveProperty("background");
  });
});
