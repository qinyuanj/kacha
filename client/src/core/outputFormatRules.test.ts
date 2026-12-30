import { describe, expect, it } from "vitest";
import { newBoard, type Board, type TaskNode } from "./board";
import { BUILTIN_TABLE, findModel } from "./capabilities";
import {
  buildGenerationRequest,
  defaultOutputOptions,
  effectiveOutputOptions,
  listModels,
  normalizedOutputOptionsForRegenerate,
  supportsWatermarkParam,
  type FetchLike,
  type GenerationInput,
  type OutputOptions,
} from "./gateway";
import { prepareJob, prepareRegenerate, writeJob, type RunDeps } from "./run";
import { recordParamsSummary } from "./sendSummary";
import { snapshotOf } from "./submission";
import { taskFilePath } from "./taskDir";

const FLASH = "doubao-seedream-5-0-flash-260915";
const PRO = "doubao-seedream-5-0-pro-260628";
const GPT = "gpt-image-2.6-sunburst";
const QWEN = "qwen-image-3.0-pro";
const QWEN35 = "qwen-image-3.5";

function boardWith(model: string, output_options?: TaskNode["output_options"]): Board {
  return {
    ...newBoard("输出格式"),
    nodes: [
      { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "猫" },
      {
        id: "t1",
        type: "task",
        pos: [300, 0],
        size: [280, 260],
        extra: {},
        model,
        size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
        image_ports: 0,
        layer_decomposition: false,
        transparent_background: false,
        last_submitted: null,
        ...(output_options ? { output_options } : {}),
      },
    ],
    edges: [{ from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} }],
  };
}

function imageInput(modelId: string, outputOptions?: OutputOptions): GenerationInput {
  return {
    model: findModel(BUILTIN_TABLE, modelId)!,
    text: "猫",
    nativeNegativePrompt: null,
    size: { width: 1024, height: 1024 },
    references: [],
    ...(outputOptions ? { outputOptions } : {}),
  };
}

function memoryDeps(): { deps: RunDeps; files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  const deps: RunDeps = {
    readFile: async (path) => {
      const bytes = files.get(path);
      if (!bytes) throw new Error("missing");
      return bytes;
    },
    writeNewFile: async (path, bytes) => {
      files.set(path, bytes);
    },
    fetch: async () => {
      throw new Error("no network");
    },
    now: () => new Date("2026-12-26T00:00:00Z"),
    schedule: () => () => undefined,
  };
  return { deps, files };
}

describe("输出格式按请求形态归一", () => {
  it("只有 GPT Image 2.6 保留 WebP；Flash / Seedream 回落固定默认并保留 JPEG 与水印", () => {
    const flash = findModel(BUILTIN_TABLE, FLASH)!;
    const pro = findModel(BUILTIN_TABLE, PRO)!;
    const gpt = findModel(BUILTIN_TABLE, GPT)!;
    const qwen = findModel(BUILTIN_TABLE, QWEN)!;
    const webp: OutputOptions = { output_format: "webp", response_format: "b64_json", watermark: true };
    const jpeg: OutputOptions = { ...webp, output_format: "jpeg" };

    expect(effectiveOutputOptions(flash, webp)).toEqual({ output_format: "png", response_format: "b64_json", watermark: true });
    expect(effectiveOutputOptions(pro, webp)).toEqual({ output_format: "png", response_format: "url", watermark: true });
    expect(effectiveOutputOptions(flash, jpeg)).toEqual({ output_format: "jpeg", response_format: "b64_json", watermark: true });
    expect(effectiveOutputOptions(pro, jpeg)).toEqual({ output_format: "jpeg", response_format: "url", watermark: true });
    expect(effectiveOutputOptions(gpt, webp)).toEqual({
      output_format: "webp",
      response_format: "b64_json",
      watermark: false,
      quality: "auto",
      complexity: "high",
    });
    // 其他形态只保留自己的固定格式，最多采纳水印；不把 WebP / JPEG 透传成输出格式。
    expect(effectiveOutputOptions(qwen, webp)).toEqual({ output_format: "png", response_format: "url", watermark: true });

    // 非 GPT 模型即使固定默认被外部覆盖成 WebP，也只回落 PNG；声明 JPEG 默认时仍按固定默认。
    const fixedWebpFlash = { ...flash, fixed_params: { ...flash.fixed_params, output_format: "webp" } };
    const fixedJpegFlash = { ...flash, fixed_params: { ...flash.fixed_params, output_format: "jpeg" } };
    expect(defaultOutputOptions(fixedWebpFlash).output_format).toBe("png");
    expect(effectiveOutputOptions(fixedWebpFlash, webp).output_format).toBe("png");
    expect(defaultOutputOptions(fixedJpegFlash).output_format).toBe("jpeg");
    expect(effectiveOutputOptions(fixedJpegFlash, webp).output_format).toBe("jpeg");
    expect(buildGenerationRequest({ ...imageInput(FLASH), model: fixedWebpFlash }).body.output_format).toBe("png");
    const fixedWebpQwen = { ...qwen, fixed_params: { ...qwen.fixed_params, output_format: "webp" } };
    expect(buildGenerationRequest({ ...imageInput(QWEN, webp), model: fixedWebpQwen }).body.output_format).toBe("png");

    const flashReq = buildGenerationRequest(imageInput(FLASH, webp));
    expect(flashReq.body).toMatchObject({ output_format: "png", response_format: "b64_json", watermark: true });
    expect(flashReq.body.output_format).not.toBe("webp");
    const proReq = buildGenerationRequest(imageInput(PRO, webp));
    expect(proReq.body).toMatchObject({ output_format: "png", response_format: "url", watermark: true });
    expect(proReq.body.output_format).not.toBe("webp");
    const jpegReq = buildGenerationRequest(imageInput(FLASH, jpeg));
    expect(jpegReq.body).toMatchObject({ output_format: "jpeg", response_format: "b64_json", watermark: true });
    expect(jpegReq.body.output_format).toBe("jpeg");
    const gptReq = buildGenerationRequest(imageInput(GPT, webp));
    expect(gptReq.body.output_format).toBe("webp");
    const qwenReq = buildGenerationRequest(imageInput(QWEN, webp));
    expect(qwenReq.body).not.toHaveProperty("output_format");
    expect(qwenReq.body.watermark).toBe(true);
    expect(JSON.stringify(qwenReq.body)).not.toContain("webp");
  });

  it("Qwen-Image-3.5 水印固定 false：即使覆盖文件写入 fixed_params.watermark 也不开放开关或落入输出选项（#375）", () => {
    const qwen35 = findModel(BUILTIN_TABLE, QWEN35)!;
    const qwen30 = findModel(BUILTIN_TABLE, QWEN)!;
    const seedream = findModel(BUILTIN_TABLE, PRO)!;
    const overridden = { ...qwen35, fixed_params: { watermark: true, output_format: "jpeg" } };
    const wantWatermark: OutputOptions = { output_format: "jpeg", response_format: "b64_json", watermark: true };

    expect(supportsWatermarkParam(qwen35)).toBe(false);
    expect(supportsWatermarkParam(overridden)).toBe(false);
    expect(supportsWatermarkParam(qwen30)).toBe(true);
    expect(supportsWatermarkParam(seedream)).toBe(true);
    expect(defaultOutputOptions(qwen35)).toEqual({ output_format: "png", response_format: "url", watermark: false });
    expect(defaultOutputOptions(overridden)).toEqual({ output_format: "jpeg", response_format: "url", watermark: false });
    expect(effectiveOutputOptions(qwen35, wantWatermark)).toEqual({ output_format: "png", response_format: "url", watermark: false });
    expect(effectiveOutputOptions(overridden, wantWatermark)).toEqual({ output_format: "jpeg", response_format: "url", watermark: false });
    expect(normalizedOutputOptionsForRegenerate(qwen35, wantWatermark)).toEqual({ output_format: "png", response_format: "url", watermark: false });
    expect(snapshotOf(boardWith(QWEN35, wantWatermark), BUILTIN_TABLE, "t1")?.output_options).toBeUndefined();
    expect(recordParamsSummary({
      model: "lzxsvn/qwen-image-3.5", prompt: "猫", negative_prompt: "", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
      submitted_at: "2026-12-30T00:00:00Z", output_options: { output_format: "png", response_format: "url", watermark: true },
    })).toBeNull();
  });

  it("Flash 历史 WebP 在透明背景等路径也不会进入请求：有效输出回落 PNG 并保留水印", () => {
    const flash = findModel(BUILTIN_TABLE, FLASH)!;
    const req = buildGenerationRequest({
      ...imageInput(FLASH, { output_format: "webp", response_format: "url", watermark: true }),
      transparentBackground: true,
      references: [{ mediaType: "image/png", bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47]), hasAlpha: true }],
    });
    expect(req.body).toMatchObject({ output_format: "png", response_format: "url", watermark: true, background: "transparent" });
    expect(req.body.output_format).not.toBe("webp");
    expect(effectiveOutputOptions(flash, { output_format: "webp", response_format: "url", watermark: true }).output_format).toBe("png");
  });

  it("snapshotOf 对历史 Flash / Seedream WebP 归一，GPT 保留 WebP 与质量参数", () => {
    expect(snapshotOf(boardWith(FLASH, { output_format: "webp", response_format: "url", watermark: true }), BUILTIN_TABLE, "t1")?.output_options).toEqual({
      output_format: "png",
      response_format: "url",
      watermark: true,
    });
    expect(snapshotOf(boardWith(PRO, { output_format: "webp", response_format: "url", watermark: true }), BUILTIN_TABLE, "t1")?.output_options).toEqual({
      output_format: "png",
      response_format: "url",
      watermark: true,
    });
    expect(
      snapshotOf(
        boardWith(GPT, { output_format: "webp", response_format: "b64_json", watermark: false, quality: "xhigh", complexity: "medium" }),
        BUILTIN_TABLE,
        "t1",
      )?.output_options,
    ).toEqual({ output_format: "webp", response_format: "b64_json", watermark: false, quality: "xhigh", complexity: "medium" });
  });

  it("normalizedOutputOptionsForRegenerate：GPT 保留 WebP、普通模型回落且保留仍适用的设置", () => {
    const flash = findModel(BUILTIN_TABLE, FLASH)!;
    const pro = findModel(BUILTIN_TABLE, PRO)!;
    const gpt = findModel(BUILTIN_TABLE, GPT)!;
    const value: OutputOptions = { output_format: "webp", response_format: "b64_json", watermark: true, quality: "xhigh", complexity: "medium" };
    expect(normalizedOutputOptionsForRegenerate(gpt, value)).toEqual({
      output_format: "webp",
      response_format: "b64_json",
      watermark: false,
      quality: "xhigh",
      complexity: "medium",
    });
    expect(normalizedOutputOptionsForRegenerate(flash, value)).toEqual({ output_format: "png", response_format: "b64_json", watermark: true });
    expect(normalizedOutputOptionsForRegenerate(pro, value)).toEqual({ output_format: "png", response_format: "url", watermark: true });
    expect(normalizedOutputOptionsForRegenerate(flash, undefined)).toBeUndefined();
  });

  it.each([
    { label: "Flash", modelId: FLASH, original: { output_format: "jpeg", response_format: "b64_json", watermark: true } as const, expected: { output_format: "png", response_format: "b64_json", watermark: true } },
    { label: "Seedream Pro", modelId: PRO, original: { output_format: "jpeg", response_format: "url", watermark: true } as const, expected: { output_format: "png", response_format: "url", watermark: true } },
  ])("历史 task.json 为 $label + WebP 时，重新生成与变体都以受支持格式构造请求并保留 JPEG/水印", async ({ modelId, original, expected }) => {
    const { deps, files } = memoryDeps();
    const board = boardWith(modelId, original);
    const originalJob = await prepareJob(deps, { board, table: BUILTIN_TABLE, tableSha256: "digest", userRoot: "/root", taskNodeId: "t1" });
    const written = await writeJob(deps, "/root", originalJob.job);

    // 正常 JPEG 历史记录重跑保留 JPEG 与水印。
    const jpegRegen = await prepareRegenerate(deps, { board: boardWith(modelId), table: BUILTIN_TABLE, tableSha256: "digest", userRoot: "/root", taskNodeId: "t1", fromTaskId: written.taskId });
    expect(jpegRegen.job.plan.outputOptions).toMatchObject({ output_format: "jpeg", watermark: true });
    expect(buildGenerationRequest(jpegRegen.job.input).body.output_format).toBe("jpeg");

    // 模拟旧版本写入的 WebP 历史记录。
    const path = taskFilePath("/root", written.taskId, "task.json")!;
    const raw = JSON.parse(new TextDecoder().decode(files.get(path)!));
    raw.output_options.output_format = "webp";
    files.set(path, new TextEncoder().encode(JSON.stringify(raw)));

    const variant = await prepareRegenerate(deps, { board: boardWith(modelId), table: BUILTIN_TABLE, tableSha256: "digest", userRoot: "/root", taskNodeId: "t1", fromTaskId: written.taskId });
    expect(variant.job.plan.outputOptions).toEqual(expected);
    expect(variant.job.input.outputOptions).toEqual(expected);
    expect(variant.job.record.output_options).toEqual(expected);
    expect(variant.job.plan.outputOptions?.output_format).not.toBe("webp");
    expect(buildGenerationRequest(variant.job.input).body).toMatchObject({ output_format: "png", watermark: true, response_format: expected.response_format });
    expect(buildGenerationRequest(variant.job.input).body.output_format).not.toBe("webp");

    // last_submitted 指向该历史记录时，普通「重新生成」走同一归一。
    const regenBoard = boardWith(modelId);
    const regenNode = regenBoard.nodes.find((n) => n.id === "t1") as TaskNode;
    regenNode.last_submitted = { task_id: written.taskId };
    const regen = await prepareRegenerate(deps, { board: regenBoard, table: BUILTIN_TABLE, tableSha256: "digest", userRoot: "/root", taskNodeId: "t1" });
    expect(regen.job.plan.outputOptions).toEqual(expected);
    expect(regen.job.record.output_options).toEqual(expected);
    expect(buildGenerationRequest(regen.job.input).body).toMatchObject({ output_format: "png", watermark: true });
  });

  it("send 仅在非空时把 expectedBaseUrl / expectedCredentialRevision 随来源传给壳层", async () => {
    const calls: { url: string; init: Parameters<FetchLike>[1] }[] = [];
    const fetch: FetchLike = async (url, init) => {
      calls.push({ url, init });
      return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ data: [] }), arrayBuffer: async () => new ArrayBuffer(0) };
    };
    await listModels({ baseUrl: "https://gw.test", apiKey: "k", fetch, sourcePrefix: "openai", expectedBaseUrl: "https://gw.test/v1", expectedCredentialRevision: "rev-9" });
    expect(calls[0].init.source).toEqual({
      prefix: "openai",
      baseUrl: "https://gw.test",
      draftApiKey: "k",
      expectedBaseUrl: "https://gw.test/v1",
      expectedCredentialRevision: "rev-9",
    });
    await listModels({ baseUrl: "https://gw.test", apiKey: "k", fetch, sourcePrefix: "openai", expectedBaseUrl: "", expectedCredentialRevision: "" });
    expect(calls[1].init.source).toEqual({ prefix: "openai", baseUrl: "https://gw.test", draftApiKey: "k" });
    await listModels({ baseUrl: "https://gw.test", apiKey: "k", fetch });
    expect(calls[2].init.source).toBeUndefined();
  });
});
