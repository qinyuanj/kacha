import { describe, expect, it } from "vitest";
import { BUILTIN_TABLE } from "./capabilities";
import { DEFAULT_SOURCE_PREFIX } from "./modelSources";
import {
  DEFAULT_SETTINGS,
  availableSourceModels,
  parseModelsCaches,
  parseSettings,
  serializeModelsCaches,
  serializeSettings,
  validateModelSources,
  type ModelSource,
  type SourceState,
} from "./settings";

const BUILTIN: ModelSource = { prefix: DEFAULT_SOURCE_PREFIX, base_url: "http://lzxsvn:3001", protocol: "openai-compatible", enabled: true };
const OPENAI: ModelSource = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible", enabled: true };
const MODEL = "qwen-image-3.0-pro";

describe("多来源设置与模型缓存", () => {
  it("旧 base_url 自动映射内置来源，序列化保留镜像与未知字段", () => {
    const loaded = parseSettings(JSON.stringify({ format_version: 1, base_url: "http://192.168.1.8:3001/", concurrency: 3, custom: { keep: true } }));
    expect(loaded.kind).toBe("ok");
    if (loaded.kind !== "ok") return;
    expect(loaded.settings.model_sources).toEqual([{ prefix: "lzxsvn", base_url: "http://192.168.1.8:3001", protocol: "openai-compatible", enabled: true }]);
    const raw = JSON.parse(serializeSettings(loaded.settings));
    expect(raw.base_url).toBe("http://192.168.1.8:3001");
    expect(raw.model_sources[0].base_url).toBe(raw.base_url);
    expect(raw.custom).toEqual({ keep: true });
    expect(parseSettings(serializeSettings(DEFAULT_SETTINGS)).kind).toBe("ok");
    const strict = { ...OPENAI, protocol: "openai-standard" as const };
    const roundTrip = parseSettings(serializeSettings({ ...DEFAULT_SETTINGS, model_sources: [BUILTIN, strict] }));
    expect(roundTrip.kind).toBe("ok");
    if (roundTrip.kind === "ok") expect(JSON.parse(serializeSettings(roundTrip.settings)).model_sources[1]).toEqual(strict);
  });

  it("校验前缀 slug、大小写无关唯一性、内置不可删除/改名、公网 HTTPS 与 LAN HTTP", () => {
    expect(validateModelSources([BUILTIN, OPENAI])).toBeNull();
    expect(validateModelSources([BUILTIN, { ...OPENAI, protocol: "openai-standard" }])).toBeNull();
    expect(validateModelSources([OPENAI])).toContain("lzxsvn");
    expect(validateModelSources([BUILTIN, { ...OPENAI, prefix: "OpenAI" }])).toContain("小写");
    expect(validateModelSources([BUILTIN, { ...OPENAI, prefix: "openai" }, { ...OPENAI, prefix: "openai" }])).toContain("重复");
    expect(validateModelSources([BUILTIN, { ...OPENAI, prefix: "lzxsvn" }])).toContain("重复");
    expect(validateModelSources([{ ...BUILTIN, prefix: "renamed" }])).toContain("lzxsvn");
    expect(validateModelSources([BUILTIN, { ...OPENAI, base_url: "http://api.openai.com/v1" }])).toContain("HTTPS");
    // 内置 lzxsvn 的旧团队网关地址允许明文 HTTP；同一主机名作为 BYOK 来源仍要求 HTTPS。
    expect(validateModelSources([{ ...BUILTIN, base_url: "http://team-gateway.example:3001" }])).toBeNull();
    expect(validateModelSources([BUILTIN, { ...OPENAI, base_url: "http://team-gateway.example:3001" }])).toContain("HTTPS");
    expect(validateModelSources([BUILTIN, { ...OPENAI, base_url: "http://192.168.1.20:8000/v1" }])).toBeNull();
    expect(validateModelSources([BUILTIN, { ...OPENAI, base_url: "https://user:pw@example.com/v1" }])).not.toBeNull();
    expect(parseSettings(JSON.stringify({ format_version: 1, model_sources: [{ ...OPENAI, prefix: "lzxsvn" }, { ...OPENAI, prefix: "openai" }, { ...OPENAI, prefix: "openai" }] })).kind).toBe("corrupt");
  });

  it("模型缓存按 prefix 分桶，旧单缓存仅回落 lzxsvn，更新一个来源不清空其它来源", () => {
    const legacy = JSON.stringify({ base_url: "http://lzxsvn:3001", fetched_at: "2026-01-01T00:00:00Z", model_ids: [MODEL] });
    const migrated = parseModelsCaches(legacy);
    expect(Object.keys(migrated.sources)).toEqual(["lzxsvn"]);
    expect(migrated.sources.lzxsvn.model_ids).toEqual([MODEL]);

    const v2 = serializeModelsCaches({ version: 2, sources: { lzxsvn: { ...migrated.sources.lzxsvn, prefix: "lzxsvn" }, openai: { prefix: "openai", base_url: OPENAI.base_url, fetched_at: "2026-02-01T00:00:00Z", model_ids: ["gpt-image-2.6-flare"] } } });
    expect(parseModelsCaches(v2).sources.openai.model_ids).toEqual(["gpt-image-2.6-flare"]);
  });

  it("可用来源模型为 发现∩上架∩已配密钥∩本地协议实现，同名上游模型按来源并存", () => {
    const states: Record<string, SourceState> = {
      lzxsvn: { source: BUILTIN, keyConfigured: true, discovery: { source: "live", ids: [MODEL], fetchedAt: "now" } },
      openai: { source: OPENAI, keyConfigured: true, discovery: { source: "cached", ids: [MODEL, "unknown-model"], fetchedAt: "now" } },
      empty: { source: { ...OPENAI, prefix: "empty" }, keyConfigured: false, discovery: { source: "live", ids: [MODEL], fetchedAt: "now" } },
    };
    const available = availableSourceModels(BUILTIN_TABLE, states);
    expect(available.map((item) => item.id)).toEqual(["lzxsvn/qwen-image-3.0-pro", "openai/qwen-image-3.0-pro"]);
    expect(available[1]).toMatchObject({ sourcePrefix: "openai", model: { model_id: MODEL } });

    const unsupported = {
      ...BUILTIN_TABLE,
      models: BUILTIN_TABLE.models.map((m) => m.model_id === MODEL ? { ...m, request_shape: "missing-shape" } : m),
    };
    expect(availableSourceModels(unsupported, { lzxsvn: states.lzxsvn })).toEqual([]);
    // openai-standard 只承载官方 GPT Image 2.6 形态；同一发现列表里的其它模型不进入可选清单。
    const strict: ModelSource = { ...OPENAI, prefix: "strict", protocol: "openai-standard" };
    const strictStates = { strict: { source: strict, keyConfigured: true, discovery: { source: "live" as const, ids: [MODEL, "gpt-image-2.6-flare"], fetchedAt: "now" } } };
    expect(availableSourceModels(BUILTIN_TABLE, strictStates).map((item) => item.id)).toEqual(["strict/gpt-image-2.6-flare"]);
  });

});
