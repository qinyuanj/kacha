import { describe, expect, it } from "vitest";
import fixture from "../../../contracts/source-http-hosts.json" with { type: "json" };
import { BUILTIN_TABLE, findModel, isRetiredModel, speedVariantPair } from "./capabilities";
import { newBoard, type Board, type ResultNode } from "./board";
import { newTask } from "./dragCreate";
import { continueEditing } from "./iterate";
import {
  DEFAULT_SOURCE_PREFIX,
  canonicalSourceModel,
  inferSourceProtocol,
  isTrustedHttpHost,
  normalizeSourceBaseUrl,
  parseSourceModel,
  qualifySourceModel,
  resolveSourceRoute,
  sourcePrefixOf,
  supportsRequestShape,
  upstreamModelId,
  validateSourceBaseUrl,
  validateSourcePrefix,
} from "./modelSources";

describe("来源模型标识", () => {
  it("只在首个斜杠切分，裸旧 ID 归属团队来源，上游 ID 可保留斜杠", () => {
    expect(DEFAULT_SOURCE_PREFIX).toBe("lzxsvn");
    expect(parseSourceModel("openai/kimi/kimi-k3.1-pro")).toEqual({ prefix: "openai", upstreamId: "kimi/kimi-k3.1-pro" });
    expect(parseSourceModel("qwen-image-3.0-pro")).toEqual({ prefix: "lzxsvn", upstreamId: "qwen-image-3.0-pro" });
    expect(sourcePrefixOf("gpt-image-2.6-sunburst")).toBe("lzxsvn");
    expect(upstreamModelId("openai/gpt-image-2.6-sunburst")).toBe("gpt-image-2.6-sunburst");
    expect(qualifySourceModel("openai", "kimi/kimi-k3.1-pro")).toBe("openai/kimi/kimi-k3.1-pro");
    expect(canonicalSourceModel("gpt-image-2.6-flare")).toBe("lzxsvn/gpt-image-2.6-flare");
    expect(canonicalSourceModel("openai/gpt-image-2.6-flare")).toBe("openai/gpt-image-2.6-flare");
  });

  it("拒绝空 ID、非法来源前缀与空上游段", () => {
    for (const bad of ["", "/model", "openai/", "OpenAI/model", "bad_prefix/model", "-bad/model"]) {
      expect(() => parseSourceModel(bad), bad).toThrow();
    }
    expect(validateSourcePrefix("openai")).toBeNull();
    expect(validateSourcePrefix("my-api-2")).toBeNull();
    expect(validateSourcePrefix("OpenAI")).not.toBeNull();
    expect(validateSourcePrefix("bad_prefix")).not.toBeNull();
    expect(validateSourcePrefix("lzxsvn")).toBeNull();
  });

  it("公网来源必须 HTTPS；与 Go 共享 contracts/source-http-hosts.json 的可信 HTTP 主机契约", () => {
    expect(normalizeSourceBaseUrl("  https://api.openai.com/v1/// ")).toBe("https://api.openai.com/v1");
    expect(validateSourceBaseUrl("https://api.openai.com/v1")).toBeNull();
    expect(validateSourceBaseUrl("https://[::ffff:8.8.8.8]/v1")).toBeNull();
    expect(validateSourceBaseUrl("https://api.openai.com.:8443/v1")).toBeNull();
    expect(fixture.cases.some((c) => c.trusted)).toBe(true);
    expect(fixture.cases.some((c) => !c.trusted)).toBe(true);
    for (const sample of fixture.cases) {
      expect(isTrustedHttpHost(sample.host), `${sample.name} (host=${sample.host})`).toBe(sample.trusted);
      expect(validateSourceBaseUrl(sample.url) === null, `${sample.name} (url=${sample.url})`).toBe(sample.trusted);
    }

    for (const rejected of [
      "http://api.openai.com/v1",
      "http://8.8.8.8/v1",
      "http://172.15.0.1/v1",
      "http://172.32.0.1/v1",
      "http://192.0.0.1/v1",
      "http://100.63.0.1/v1",
      "http://100.128.0.1/v1",
      "http://[2001:4860:4860::8888]/v1",
      "https://user:secret@example.com/v1",
      "https://example.com/v1?token=1",
      "https://example.com/v1#fragment",
      "ftp://example.com/v1",
      "not a url",
      "",
    ]) expect(validateSourceBaseUrl(rejected), rejected).not.toBeNull();
  });

  it("协议族显式白名单：官方标准仅图片 2.6 形态，兼容协议不盲放行未知形态，并可从官方域名识别建议协议", () => {
    expect(supportsRequestShape({ protocol: "openai-standard" }, "gpt_image_2_6")).toBe(true);
    expect(supportsRequestShape({ protocol: "openai-standard" }, "moss_images_generations")).toBe(false);
    expect(supportsRequestShape({ protocol: "openai-standard" }, "happywan_openai_video")).toBe(false);
    expect(supportsRequestShape({ protocol: "openai-standard" }, "qwen_image_35_generations")).toBe(false);
    expect(supportsRequestShape({ protocol: "openai-compatible" }, "moss_images_generations")).toBe(true);
    expect(supportsRequestShape({ protocol: "openai-compatible" }, "qwen_image_35_generations")).toBe(true);
    expect(supportsRequestShape({ protocol: "openai-compatible" }, "gpt_image_2_6")).toBe(true);
    expect(supportsRequestShape({ protocol: "openai-compatible" }, "happywan_openai_video")).toBe(true);
    expect(supportsRequestShape({ protocol: "openai-compatible" }, "unknown_future_shape")).toBe(false);
    expect(supportsRequestShape({ protocol: "other" as never }, "gpt_image_2_6")).toBe(false);
    expect(supportsRequestShape({ protocol: "other" as never }, "moss_images_generations")).toBe(false);

    expect(inferSourceProtocol("https://api.openai.com/v1")).toBe("openai-standard");
    expect(inferSourceProtocol(" https://API.OPENAI.COM/v1/ ")).toBe("openai-standard");
    expect(inferSourceProtocol("https://api.openai.com.evil.example/v1")).toBe("openai-compatible");
    expect(inferSourceProtocol("https://relay.example/v1")).toBe("openai-compatible");
    expect(inferSourceProtocol("http://api.openai.com/v1")).toBe("openai-compatible");
    expect(inferSourceProtocol("not a url")).toBe("openai-compatible");
  });

  it("来源路由：配置来源按前缀/密钥/原地址校验，旧单来源只放行 lzxsvn，非法模型明确失败", () => {
    const sources = [
      { prefix: "lzxsvn", base_url: "https://team.example/v1/", protocol: "openai-compatible" as const },
      { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" as const },
    ];
    const configured = { baseUrl: "https://legacy.invalid", apiKey: "legacy-secret", sources, sourceKeys: { lzxsvn: true, openai: true } };
    expect(resolveSourceRoute(configured, "openai/gpt-image-2.6-sunburst", { source_prefix: "openai", base_url: "https://api.openai.com/v1/" })).toEqual({
      ok: true, route: { prefix: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "", managedCredential: true },
    });
    expect(resolveSourceRoute(configured, "missing/gpt-image-2.6-sunburst")).toMatchObject({ ok: false, reason: expect.stringContaining("已不存在") });
    expect(resolveSourceRoute({ ...configured, sourceKeys: { lzxsvn: true, openai: false } }, "openai/gpt-image-2.6-sunburst")).toMatchObject({ ok: false, reason: expect.stringContaining("未配置 API 密钥") });
    expect(resolveSourceRoute(configured, "openai/gpt-image-2.6-sunburst", { source_prefix: "openai", base_url: "https://changed.example/v1" })).toMatchObject({ ok: false, reason: expect.stringContaining("地址已变更") });
    expect(resolveSourceRoute(configured, "bad_prefix/model")).toMatchObject({ ok: false, reason: expect.stringContaining("缺少有效来源") });

    const legacy = { baseUrl: "https://legacy.example/v1/", apiKey: "legacy-secret" };
    expect(resolveSourceRoute(legacy, "gpt-image-2.6-flare")).toEqual({
      ok: true, route: { prefix: "lzxsvn", baseUrl: "https://legacy.example/v1/", apiKey: "legacy-secret", managedCredential: false },
    });
    expect(resolveSourceRoute(legacy, "lzxsvn/gpt-image-2.6-flare", { base_url: "https://legacy.example/v1" })).toMatchObject({ ok: true });
    expect(resolveSourceRoute(legacy, "openai/gpt-image-2.6-flare")).toMatchObject({ ok: false, reason: expect.stringContaining("未配置") });
    expect(resolveSourceRoute(legacy, "lzxsvn/gpt-image-2.6-flare", { base_url: "https://other.example/v1" })).toMatchObject({ ok: false, reason: expect.stringContaining("地址已变更") });
  });

  it("导出画板包的 base_url_redacted 明确拒绝续查，即使本机保留了同前缀来源或忽略密钥检查", () => {
    const sources = [
      { prefix: "lzxsvn", base_url: "https://team.example/v1/", protocol: "openai-compatible" as const },
      { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" as const },
    ];
    const configured = { baseUrl: "https://legacy.invalid", apiKey: "legacy-secret", sources, sourceKeys: { lzxsvn: true, openai: true } };
    const legacy = { baseUrl: "https://legacy.example/v1/", apiKey: "legacy-secret" };
    const redacted = { source_prefix: "openai", base_url_redacted: true };
    const refused = { ok: false, code: "redacted_base_url", reason: "该异步任务来自导出的画板包，原来源地址已脱敏，无法跨机续查" };
    expect(resolveSourceRoute(configured, "openai/gpt-image-2.6-sunburst", redacted)).toEqual(refused);
    expect(resolveSourceRoute(configured, "openai/gpt-image-2.6-sunburst", redacted, { requireKey: false })).toEqual(refused);
    expect(resolveSourceRoute(legacy, "lzxsvn/gpt-image-2.6-flare", { source_prefix: "lzxsvn", base_url_redacted: true })).toEqual(refused);
    expect(resolveSourceRoute(configured, "openai/gpt-image-2.6-sunburst", { source_prefix: "openai", base_url: "https://api.openai.com/v1", base_url_redacted: false })).toMatchObject({ ok: true });
    expect(resolveSourceRoute(legacy, "lzxsvn/gpt-image-2.6-flare")).toMatchObject({ ok: true });
  });
});

describe("来源模型标识贯穿能力查表与新建/继续编辑", () => {
  it("findModel/isRetiredModel/速度配对按来源标识查同一份裸模型能力", () => {
    expect(findModel(BUILTIN_TABLE, "openai/gpt-image-2.6-sunburst")?.model_id).toBe("gpt-image-2.6-sunburst");
    expect(findModel(BUILTIN_TABLE, "lzxsvn/gpt-image-2.6-sunburst")?.model_id).toBe("gpt-image-2.6-sunburst");
    expect(findModel(BUILTIN_TABLE, "Bad/gpt-image-2.6-sunburst")).toBeUndefined();
    expect(isRetiredModel("lzxsvn/doubao-seedream-5-0-lite-260128")).toBe(true);
    expect(isRetiredModel("openai/doubao-seedream-5-0-lite-260128")).toBe(true);
    const fast = speedVariantPair(BUILTIN_TABLE, "openai/happywan-prime")!;
    expect(fast.isFast).toBe(true);
    expect(fast.base.model_id).toBe("happywan");
    expect(fast.baseId).toBe("openai/happywan");
    expect(fast.fastId).toBe("openai/happywan-prime");
    expect(fast.sourcePrefix).toBe("openai");
    expect(speedVariantPair(BUILTIN_TABLE, "openai/happywan")?.fastId).toBe("openai/happywan-prime");
  });

  it("newTask 保留画板最近选择的来源前缀，不查表后改写回团队裸 ID", () => {
    const board: Board = { ...newBoard(), last_model: "openai/gpt-image-2.6-flare" };
    const discovery = { source: "live" as const, ids: ["gpt-image-2.6-flare"], fetchedAt: "2026-12-26T00:00:00Z" };
    const made = newTask(board, BUILTIN_TABLE, discovery, "t1", [0, 0]);
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    const task = made.board.nodes.find((n) => n.id === "t1");
    expect(task?.type === "task" && task.model).toBe("openai/gpt-image-2.6-flare");
    expect(made.board.last_model).toBe("openai/gpt-image-2.6-flare");
    // 带前缀的最近选择不可用时回落到旧默认模型，绝不能写入能力表裸 ID 以外的伪造身份。
    for (const [lastModel, ids] of [
      ["openai/no-such-model", ["gpt-image-2.6-flare"]],
      ["openai/happywan", ["happywan"]],
      ["openai/gpt-image-2.6-flare", []],
    ] as const) {
      const fallback = newTask({ ...newBoard(), last_model: lastModel }, BUILTIN_TABLE, { source: "live", ids: [...ids], fetchedAt: "2026-12-26T00:00:00Z" }, "t2", [0, 0]);
      expect(fallback.ok).toBe(true);
      if (!fallback.ok) continue;
      expect(fallback.board.nodes.find((n) => n.id === "t2")?.type === "task" && (fallback.board.nodes.find((n) => n.id === "t2") as { model: string }).model).not.toBe(lastModel);
    }
  });

  it("继续编辑继承结果记录的完整来源标识，而不是能力表的裸 model_id", () => {
    const result: ResultNode = {
      id: "res1", type: "result", pos: [0, 0], size: [240, 200], extra: {}, task_id: "old", file: "result.png", path: "2026-01-01/old/result.png", layer_count: 0,
      record: { model: "openai/gpt-image-2.6-sunburst", prompt: "猫", negative_prompt: "", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, submitted_at: "2026-12-26T00:00:00Z" },
    };
    const board: Board = { ...newBoard(), nodes: [result], edges: [] };
    const made = continueEditing(board, BUILTIN_TABLE, { source: "none" }, ["res1"], "res1", { taskId: "t2", promptId: "p2" });
    expect(made.ok).toBe(true);
    if (!made.ok) return;
    const task = made.board.nodes.find((n) => n.id === "t2");
    expect(task?.type === "task" && task.model).toBe("openai/gpt-image-2.6-sunburst");
  });
});
