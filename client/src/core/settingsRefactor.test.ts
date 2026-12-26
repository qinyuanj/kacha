import { describe, expect, it } from "vitest";
import { BUILTIN_TABLE } from "./capabilities";
import { newBoard } from "./board";
import { newTask } from "./dragCreate";
import {
  DEFAULT_SOURCE_BASE_URL,
  PREFERRED_TASK_MODEL,
  defaultSourceTaskModel,
  loadSettings,
  mayOverwriteSettings,
  parseModelsCaches,
  validateModelSources,
  type ModelSource,
  type SettingsPorts,
  type SourceState,
} from "./settings";
import { DEFAULT_SOURCE_PREFIX } from "./modelSources";

const BUILTIN: ModelSource = { prefix: DEFAULT_SOURCE_PREFIX, base_url: DEFAULT_SOURCE_BASE_URL, protocol: "openai-compatible" };
const OPENAI: ModelSource = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" };

function ports(overrides: Partial<SettingsPorts> = {}): SettingsPorts {
  return {
    readSettings: async () => null,
    defaultBaseUrl: async () => DEFAULT_SOURCE_BASE_URL,
    writeSettings: async () => undefined,
    readModelsCache: async () => null,
    writeModelsCache: async () => undefined,
    fetch: (async () => { throw new Error("unused"); }) as unknown as SettingsPorts["fetch"],
    now: () => new Date("2026-12-26T00:00:00Z"),
    log: () => undefined,
    ...overrides,
  };
}

describe("设置校验与缓存的边界分支", () => {
  it("只有可读的 ok / corrupt 文件允许覆盖，newer / unreadable 保持原样", () => {
    expect(mayOverwriteSettings("ok")).toBe(true);
    expect(mayOverwriteSettings("corrupt")).toBe(true);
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
});

describe("按来源查询密钥是否已配置（只读布尔值）", () => {
  it("新端口返回配置结果，抛错按未配置处理，且优先于旧全局密钥端口", async () => {
    const seen: string[] = [];
    const configured = ports({ hasApiKey: async (prefix) => { seen.push(prefix); return prefix === DEFAULT_SOURCE_PREFIX; } });
    expect((await loadSettings(configured)).sources).toMatchObject([{ keyConfigured: true }]);
    expect(seen).toEqual([DEFAULT_SOURCE_PREFIX]);
    expect((await loadSettings(ports({ hasApiKey: async () => false }))).sources).toMatchObject([{ keyConfigured: false }]);
    expect((await loadSettings(ports({ hasApiKey: async () => { throw new Error("bridge down"); } }))).sources).toMatchObject([{ keyConfigured: false }]);
    expect((await loadSettings(ports({ hasApiKey: async () => false, readApiKey: async () => "legacy" }))).sources).toMatchObject([{ keyConfigured: false }]);
  });

  it("旧测试替身只把全局密钥算在内置来源上，空值或异常均视为未配置", async () => {
    expect((await loadSettings(ports({ readApiKey: async () => "legacy-secret" }))).sources).toMatchObject([{ keyConfigured: true }]);
    expect((await loadSettings(ports({ readApiKey: async () => "" }))).sources).toMatchObject([{ keyConfigured: false }]);
    expect((await loadSettings(ports({ readApiKey: async () => { throw new Error("DPAPI down"); } }))).sources).toMatchObject([{ keyConfigured: false }]);
    expect((await loadSettings(ports())).sources).toMatchObject([{ keyConfigured: false }]);
    const firstLaunch = await loadSettings(ports({ defaultBaseUrl: async () => "https://custom-team.example/v1/" }));
    expect(firstLaunch.file.settings.base_url).toBe("https://custom-team.example/v1");
    expect(firstLaunch.file.settings.model_sources[0]).toEqual({ prefix: "lzxsvn", base_url: "https://custom-team.example/v1", protocol: "openai-compatible" });
  });

  it("尚未配置任何来源密钥或离线无发现时，新建任务节点仍回落离线默认来源模型而不误报无上架模型", () => {
    const unconfigured: SourceState[] = [{ source: BUILTIN, keyConfigured: false, discovery: { source: "none" } }];
    expect(defaultSourceTaskModel(BUILTIN_TABLE, unconfigured, null)).toBe(`lzxsvn/${PREFERRED_TASK_MODEL}`);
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
