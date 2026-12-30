import { describe, expect, it } from "vitest";
import { BUILTIN_TABLE } from "./capabilities";
import { newBoard } from "./board";
import { newTask } from "./dragCreate";
import {
  DEFAULT_SOURCE_BASE_URL,
  PREFERRED_TASK_MODEL,
  defaultSourceTaskModel,
  discoveryFromSourceCache,
  mayOverwriteSettings,
  modelsCacheFor,
  parseModelsCaches,
  parseSettings,
  removeSourceCache,
  serializeModelsCaches,
  validateModelSources,
  withSourceCache,
  type ModelSource,
  type SourceState,
} from "./settings";
import { DEFAULT_SOURCE_PREFIX } from "./modelSources";

const BUILTIN: ModelSource = { prefix: DEFAULT_SOURCE_PREFIX, base_url: DEFAULT_SOURCE_BASE_URL, protocol: "openai-compatible" };
const OPENAI: ModelSource = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" };
const CTOR_SOURCE: ModelSource = { prefix: "constructor", base_url: "https://constructor.example/v1", protocol: "openai-compatible" };

describe("设置校验与缓存的边界分支", () => {
  it("只有成功解析的 ok 文件允许覆盖，corrupt / newer / unreadable 都保留原文件", () => {
    expect(mayOverwriteSettings("ok")).toBe(true);
    expect(mayOverwriteSettings("corrupt")).toBe(false);
    expect(mayOverwriteSettings("newer")).toBe(false);
    expect(mayOverwriteSettings("unreadable")).toBe(false);
  });

  it("来源清单逐项校验字段形状、前缀唯一性、协议族与地址，首项必须仍是内置来源", () => {
    expect(validateModelSources([])).toContain("不能为空");
    expect(validateModelSources([null as never])).toContain("排在首位");
    expect(validateModelSources([BUILTIN, null as never])).toContain("字段无效");
    expect(validateModelSources([BUILTIN, { prefix: "openai", base_url: 123 } as never])).toContain("字段无效");
    expect(validateModelSources([BUILTIN, { ...OPENAI, protocol: "other" as never }])).toContain("协议族不受支持");
    expect(validateModelSources([BUILTIN, { ...OPENAI, base_url: "not a url" }])).toContain("来源 openai");
    expect(validateModelSources([BUILTIN, OPENAI])).toBeNull();
  });

  it("缓存缺失、损坏、非对象返回空账本；v2 逐桶丢弃无效项，旧单对象只迁入 lzxsvn", () => {
    for (const bad of [null, "", "   ", "{broken", "null", "[]", "42", '{"version":2,"sources":[]}']) {
      expect(parseModelsCaches(bad), String(bad)).toEqual({ version: 2, sources: {} });
    }
    const good = { prefix: "openai", base_url: "https://api.openai.com/v1/", fetched_at: "2026-12-26T00:00:00Z", model_ids: ["gpt-image-2.6-flare"] };
    const parsed = parseModelsCaches(JSON.stringify({
      version: 2,
      sources: {
        openai: good,
        "bad_prefix": { ...good, prefix: "bad_prefix" },
        wrongPrefix: { ...good, prefix: "openai" },
        missingFields: { prefix: "missingFields", base_url: "https://example.com/v1", fetched_at: "2026-12-26T00:00:00Z", model_ids: "not-an-array" },
        notObject: null,
      },
    }));
    expect(Object.keys(parsed.sources)).toEqual(["openai"]);
    expect(parsed.sources.openai).toEqual({ ...good, base_url: "https://api.openai.com/v1" });

    const legacy = parseModelsCaches(JSON.stringify({ base_url: "https://team.example/v1/", fetched_at: "2026-12-26T00:00:00Z", model_ids: ["gpt-image-2.6-sunburst"] }));
    expect(legacy.sources[DEFAULT_SOURCE_PREFIX]).toEqual({
      prefix: DEFAULT_SOURCE_PREFIX, base_url: "https://team.example/v1", fetched_at: "2026-12-26T00:00:00Z", model_ids: ["gpt-image-2.6-sunburst"],
    });
    expect(parseModelsCaches(JSON.stringify({ base_url: "https://team.example/v1/", model_ids: [] }))).toEqual({ version: 2, sources: {} });
  });

  it("自有键索引：constructor 是合法来源前缀，但不会被当成已有来源缓存桶或原型属性", () => {
    expect(validateModelSources([BUILTIN, CTOR_SOURCE])).toBeNull();
    const empty = { version: 2 as const, sources: {} };
    // 旧实现用 in / 直接索引会把 Object.prototype.constructor 当缓存桶。
    expect(removeSourceCache(empty, "constructor")).toBe(empty);
    expect(modelsCacheFor(empty, CTOR_SOURCE)).toBeNull();
    expect(modelsCacheFor(empty, { prefix: "constructor", base_url: "https://other.example/v1" })).toBeNull();

    const cache = { prefix: "constructor", base_url: "https://constructor.example/v1/", fetched_at: "2026-12-26T00:00:00Z", model_ids: ["qwen-image-3.0-pro"] };
    const book = withSourceCache(empty, CTOR_SOURCE, cache);
    expect(Object.prototype.hasOwnProperty.call(book.sources, "constructor")).toBe(true);
    expect(modelsCacheFor(book, CTOR_SOURCE)?.model_ids).toEqual(["qwen-image-3.0-pro"]);
    expect(discoveryFromSourceCache(modelsCacheFor(book, CTOR_SOURCE), CTOR_SOURCE)).toMatchObject({ source: "cached", ids: ["qwen-image-3.0-pro"] });

    const reparsed = parseModelsCaches(serializeModelsCaches(book));
    expect(Object.keys(reparsed.sources)).toEqual(["constructor"]);
    expect(modelsCacheFor(reparsed, CTOR_SOURCE)?.model_ids).toEqual(["qwen-image-3.0-pro"]);

    const other = withSourceCache(book, OPENAI, { base_url: OPENAI.base_url, fetched_at: "t", model_ids: ["gpt-image-2.6-flare"] });
    const cleared = withSourceCache(other, CTOR_SOURCE, null);
    expect(Object.prototype.hasOwnProperty.call(cleared.sources, "constructor")).toBe(false);
    expect(modelsCacheFor(cleared, OPENAI)?.model_ids).toEqual(["gpt-image-2.6-flare"]);
    const removed = removeSourceCache(book, "constructor");
    expect(Object.prototype.hasOwnProperty.call(removed.sources, "constructor")).toBe(false);
    expect(modelsCacheFor(removed, CTOR_SOURCE)).toBeNull();
  });

  it("旧版单 base_url 的团队网关明文 HTTP 可迁移为 lzxsvn，BYOK 公网 HTTP 仍拒收，迁移失败保留原文件并说明原因", () => {
    const legacy = parseSettings(JSON.stringify({ format_version: 1, base_url: "http://team-gateway.example:3001/", concurrency: 2 }));
    expect(legacy.kind).toBe("ok");
    if (legacy.kind === "ok") {
      expect(legacy.settings.model_sources).toEqual([{ prefix: "lzxsvn", base_url: "http://team-gateway.example:3001", protocol: "openai-compatible", enabled: true }]);
    }
    const explicit = parseSettings(JSON.stringify({
      format_version: 1,
      model_sources: [{ ...BUILTIN, base_url: "http://team-gateway.example:3001" }],
    }));
    expect(explicit.kind).toBe("ok");

    const byok = parseSettings(JSON.stringify({
      format_version: 1,
      model_sources: [BUILTIN, { ...OPENAI, prefix: "openai", base_url: "http://team-gateway.example:3001" }],
    }));
    expect(byok.kind).toBe("corrupt");
    if (byok.kind === "corrupt") expect(byok.reason).toContain("HTTPS");
    expect(validateModelSources([BUILTIN, { ...OPENAI, base_url: "http://api.openai.com/v1" }])).toContain("HTTPS");

    for (const [baseUrl, fragment] of [
      ["ftp://team-gateway.example:3001", "HTTP"],
      ["http://user:pw@team-gateway.example:3001", "用户名"],
      [123, "字符串"],
    ] as const) {
      const failed = parseSettings(JSON.stringify({ format_version: 1, base_url: baseUrl }));
      expect(failed.kind).toBe("corrupt");
      if (failed.kind === "corrupt") {
        expect(failed.reason).toContain("旧版 base_url 无法迁移");
        expect(failed.reason).toContain(fragment);
      }
      expect(mayOverwriteSettings(failed.kind)).toBe(false);
    }
  });

});

describe("离线默认来源模型", () => {
  it("尚未配置任何来源密钥或离线无发现时，新建任务节点仍回落离线默认来源模型而不误报无上架模型", () => {
    const unconfigured: SourceState[] = [{ source: BUILTIN, keyConfigured: false, discovery: { source: "none" } }];
    expect(defaultSourceTaskModel(BUILTIN_TABLE, unconfigured, null)).toBe(`lzxsvn/${PREFERRED_TASK_MODEL}`);
    // 删除来源后仍保留画板最近所选模型标识；停用或协议不兼容的现存来源由来源启停测试约束。
    expect(defaultSourceTaskModel(BUILTIN_TABLE, unconfigured, "openai/gpt-image-2.6-flare")).toBe("openai/gpt-image-2.6-flare");
    expect(defaultSourceTaskModel(BUILTIN_TABLE, unconfigured, "Bad_Prefix/x")).toBe(`lzxsvn/${PREFERRED_TASK_MODEL}`);
    expect(defaultSourceTaskModel({ format_version: 1, models: [] }, unconfigured, null)).toBeNull();
    const withoutPreferred = { ...BUILTIN_TABLE, models: BUILTIN_TABLE.models.filter((m) => m.model_id !== PREFERRED_TASK_MODEL) };
    expect(defaultSourceTaskModel(withoutPreferred, unconfigured, null)).toMatch(/^lzxsvn\//);
    const created = newTask(newBoard(), BUILTIN_TABLE, { source: "none" }, "t-offline", [0, 0], undefined, unconfigured);
    expect(created.ok).toBe(true);
    if (created.ok) {
      expect(created.board.nodes[0]).toMatchObject({ id: "t-offline", type: "task", model: `lzxsvn/${PREFERRED_TASK_MODEL}` });
    }
  });
});
