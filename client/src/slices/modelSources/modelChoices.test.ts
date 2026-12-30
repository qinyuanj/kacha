import { describe, expect, it, vi } from "vitest";
import { BUILTIN_TABLE, type CapabilityTable } from "../../core/capabilities";
import {
  filterModelChoices,
  modelChoices,
  modelSourcePrefixes,
  type ModelChoice,
} from "./modelChoices";
import {
  availableModels,
  availableSourceModels,
  DEFAULT_SETTINGS,
  type ModelSource,
  type SourceState,
} from "../../core/settings";

const FLASH = "doubao-seedream-5-0-flash-260915";
const QWEN = "qwen-image-3.0-pro";
const GPT = "gpt-image-2.6-sunburst";
const HAPPYWAN = "happywan";
const HAPPYWAN_FAST = "happywan-prime";

const TEAM: ModelSource = {
  prefix: "lzxsvn",
  base_url: DEFAULT_SETTINGS.model_sources[0].base_url,
  protocol: "openai-compatible",
};
const OPENAI: ModelSource = {
  prefix: "openai",
  base_url: "https://relay.example/v1",
  protocol: "openai-compatible",
};

function state(source: ModelSource, ids: string[], keyConfigured = true): SourceState {
  return {
    source,
    keyConfigured,
    discovery: { source: "live", ids, fetchedAt: "2026-12-27T00:00:00Z" },
  };
}

function failedState(source: ModelSource, keyConfigured = true): SourceState {
  return { source, keyConfigured, discovery: { source: "none", failed: true } };
}

function choices(table: CapabilityTable, states: readonly SourceState[]): ModelChoice[] {
  return modelChoices(table, availableSourceModels(table, states));
}

const TWO_SOURCES = [
  state(TEAM, [FLASH, QWEN, GPT, HAPPYWAN, HAPPYWAN_FAST]),
  state(OPENAI, [FLASH, GPT]),
];

describe("模型选择候选项：来源隔离、分类顺序与极速折叠", () => {
  it("候选只来自 availableSourceModels；同上游模型的团队与 BYOK 条目是两个完整来源标识", () => {
    const items = choices(BUILTIN_TABLE, TWO_SOURCES);
    expect(items.map((item) => item.id)).toEqual([
      `lzxsvn/${QWEN}`,
      `lzxsvn/${GPT}`,
      `openai/${GPT}`,
      `lzxsvn/${FLASH}`,
      `openai/${FLASH}`,
      `lzxsvn/${HAPPYWAN}`,
    ]);
    expect(items.filter((item) => item.model.model_id === GPT).map((item) => [item.id, item.favoriteId, item.sourcePrefix])).toEqual([
      [`lzxsvn/${GPT}`, `lzxsvn/${GPT}`, "lzxsvn"],
      [`openai/${GPT}`, `openai/${GPT}`, "openai"],
    ]);
    expect(modelSourcePrefixes(items)).toEqual(["lzxsvn", "openai"]);

    const disabled = choices(BUILTIN_TABLE, [state(TEAM, [FLASH], false), state(OPENAI, [GPT], false)]);
    expect(disabled).toEqual([]);
  });

  it("停用来源保留密钥与有效缓存也不进入候选或收藏，恢复启用后重现", () => {
    const disabled = { ...OPENAI, enabled: false };
    const cached = (source: ModelSource): SourceState => ({
      source, keyConfigured: true, discovery: { source: "cached", ids: [FLASH, GPT], fetchedAt: "2026-12-27T00:00:00Z" },
    });
    const offStates = [state(TEAM, [FLASH, QWEN]), cached(disabled)];
    expect(availableSourceModels(BUILTIN_TABLE, offStates).map((item) => item.id)).toEqual([`lzxsvn/${QWEN}`, `lzxsvn/${FLASH}`]);
    const offItems = choices(BUILTIN_TABLE, offStates);
    expect(offItems.some((item) => item.sourcePrefix === "openai")).toBe(false);
    expect(filterModelChoices(offItems, {
      query: "",
      scope: { kind: "favorites" },
      category: "all",
      favorites: [`openai/${GPT}`, `lzxsvn/${FLASH}`],
    }).map((item) => item.id)).toEqual([`lzxsvn/${FLASH}`]);

    const restored = choices(BUILTIN_TABLE, [state(TEAM, [FLASH, QWEN]), cached({ ...OPENAI, enabled: true })]);
    expect(restored.map((item) => item.id)).toContain(`openai/${GPT}`);
    expect(filterModelChoices(restored, {
      query: "",
      scope: { kind: "favorites" },
      category: "all",
      favorites: [`openai/${GPT}`, `lzxsvn/${FLASH}`],
    }).map((item) => item.id)).toEqual([`openai/${GPT}`, `lzxsvn/${FLASH}`]);
  });

  it("已配密钥但模型发现失败时不进入候选，已有收藏也随候选隐藏", () => {
    const states = [state(TEAM, [FLASH, GPT]), failedState(OPENAI)];
    expect(availableSourceModels(BUILTIN_TABLE, [states[1]])).toEqual([]);
    const items = choices(BUILTIN_TABLE, states);
    expect(items.some((item) => item.sourcePrefix === "openai")).toBe(false);
    expect(filterModelChoices(items, {
      query: "",
      scope: { kind: "favorites" },
      category: "all",
      favorites: [`openai/${GPT}`, `lzxsvn/${GPT}`],
    }).map((item) => item.id)).toEqual([`lzxsvn/${GPT}`]);
  });

  it("保持图片旗舰 → 图片经济 → 视频的分类顺序与组内原顺序，不把被禁用的来源混入候选", () => {
    const items = choices(BUILTIN_TABLE, TWO_SOURCES);
    expect(items.map((item) => item.categoryLabel)).toEqual([
      "图片 · 旗舰",
      "图片 · 旗舰",
      "图片 · 旗舰",
      "图片 · 经济",
      "图片 · 经济",
      "视频",
    ]);
    expect(items.map((item) => item.category)).toEqual([
      "image_flagship",
      "image_flagship",
      "image_flagship",
      "image_economy",
      "image_economy",
      "video",
    ]);
  });

  it("MOSS 图片双档按各自档位归类；只发现部分 MOSS 时未发现的条目不出现在候选", () => {
    const base = "moss-image-base-1.0";
    const sft = "moss-image-sft-1.0";
    const full = choices(BUILTIN_TABLE, [state(TEAM, [base, sft, FLASH, HAPPYWAN])]);
    expect(full.map((item) => [item.model.model_id, item.categoryLabel])).toEqual([
      [sft, "图片 · 旗舰"],
      [base, "图片 · 经济"],
      [FLASH, "图片 · 经济"],
      [HAPPYWAN, "视频"],
    ]);
    const partial = choices(BUILTIN_TABLE, [state(TEAM, [base, FLASH])]);
    expect(partial.map((item) => item.model.model_id)).toEqual([base, FLASH]);
  });

  it("仅在同来源标准版也提供时折叠极速变体；只有极速版的其他来源仍候选", () => {
    const teamBoth = choices(BUILTIN_TABLE, [state(TEAM, [HAPPYWAN, HAPPYWAN_FAST])]);
    expect(teamBoth.map((item) => item.id)).toEqual([`lzxsvn/${HAPPYWAN}`]);
    expect(teamBoth.some((item) => item.model.model_id === HAPPYWAN_FAST)).toBe(false);

    const fastOnly = choices(BUILTIN_TABLE, [state(TEAM, [HAPPYWAN]), state(OPENAI, [HAPPYWAN_FAST])]);
    expect(fastOnly.map((item) => item.id)).toEqual([`openai/${HAPPYWAN_FAST}`, `lzxsvn/${HAPPYWAN}`]);
    expect(fastOnly[0].model.speed_variant_of).toBe(HAPPYWAN);

    const teamFastOnly = choices(BUILTIN_TABLE, [state(TEAM, [HAPPYWAN_FAST])]);
    expect(teamFastOnly.map((item) => item.id)).toEqual([`lzxsvn/${HAPPYWAN_FAST}`]);
    const legacyFastOnly = modelChoices(
      BUILTIN_TABLE,
      undefined,
      availableModels(BUILTIN_TABLE, { source: "live", ids: [HAPPYWAN_FAST], fetchedAt: "2026-12-27T00:00:00Z" }),
    );
    expect(legacyFastOnly.map((item) => item.id)).toEqual([HAPPYWAN_FAST]);
    expect(legacyFastOnly[0].favoriteId).toBe(`lzxsvn/${HAPPYWAN_FAST}`);
  });
});

describe("即时搜索、来源/分类筛选与收藏置顶", () => {
  const items = choices(BUILTIN_TABLE, TWO_SOURCES);
  const picks = (query: string, source: string, category: "all" | "image_flagship" | "image_economy" | "video" = "all", favorites: readonly string[] = []) =>
    filterModelChoices(items, {
      query,
      scope: source === "all" || source === "favorites" ? { kind: source } : { kind: "source", prefix: source },
      category,
      favorites,
    }).map((item) => item.id);

  it("关键词大小写不敏感地匹配显示名、上游 ID、来源前缀与带来源的完整标识，并跨来源搜索", () => {
    expect(picks("GPT-IMAGE-2.6-SUNBURST", "all")).toEqual([`lzxsvn/${GPT}`, `openai/${GPT}`]);
    expect(picks("  sunburst  ", "all")).toEqual([`lzxsvn/${GPT}`, `openai/${GPT}`]);
    expect(picks("OPENAI/GPT-IMAGE-2.6", "all")).toEqual([`openai/${GPT}`]);
    expect(picks("seedream 5.0 flash", "all")).toEqual([`lzxsvn/${FLASH}`, `openai/${FLASH}`]);
    expect(picks("OPENAI", "all")).toEqual([`openai/${GPT}`, `openai/${FLASH}`]);
    expect(picks("openai/gpt-image-2.6-sunburst", "openai")).toEqual([`openai/${GPT}`]);
    expect(picks("not-a-model", "all")).toEqual([]);
  });

  it("大小写折叠不受运行环境 locale 影响，在模拟生效期间构建索引并匹配大写查询", () => {
    const localeSpy = vi.spyOn(String.prototype, "toLocaleLowerCase").mockImplementation(function (this: string) {
      return this.replace(/I/g, "ı").toLowerCase();
    });
    try {
      // 索引与查询都在同一 locale 模拟下执行：显示名含大写 I，查询覆盖显示名（空格）与完整大写模型 ID（连字符）。
      const localeItems = choices(BUILTIN_TABLE, [state(TEAM, [GPT])]);
      const query = (text: string) => filterModelChoices(localeItems, {
        query: text,
        scope: { kind: "all" },
        category: "all",
        favorites: [],
      }).map((item) => item.id);
      expect(query("GPT IMAGE")).toEqual([`lzxsvn/${GPT}`]);
      expect(query("GPT-IMAGE-2.6-SUNBURST")).toEqual([`lzxsvn/${GPT}`]);
    } finally {
      localeSpy.mockRestore();
    }
  });

  it("来源与媒体分类可组合筛选，组合为空时返回空集合", () => {
    expect(picks("", "openai")).toEqual([`openai/${GPT}`, `openai/${FLASH}`]);
    expect(picks("", "all", "video")).toEqual([`lzxsvn/${HAPPYWAN}`]);
    expect(picks("", "openai", "video")).toEqual([]);
    expect(picks("flash", "openai", "image_economy")).toEqual([`openai/${FLASH}`]);
    expect(picks("flash", "lzxsvn", "video")).toEqual([]);
  });

  it("收藏跨来源汇集并置顶，保持原相对顺序且不重复；不可用来源的旧收藏只隐藏不参与候选", () => {
    const favorites = [`openai/${FLASH}`, `lzxsvn/${GPT}`];
    const all = picks("", "all", "all", favorites);
    expect(all.slice(0, 2)).toEqual([`lzxsvn/${GPT}`, `openai/${FLASH}`]);
    expect(all).toHaveLength(items.length);
    expect(new Set(all).size).toBe(all.length);
    expect(picks("", "favorites", "all", favorites)).toEqual([`lzxsvn/${GPT}`, `openai/${FLASH}`]);
    expect(picks("flash", "favorites", "image_economy", favorites)).toEqual([`openai/${FLASH}`]);
    expect(picks("sunburst", "openai", "all", favorites)).toEqual([`openai/${GPT}`]);

    const onlyTeamAvailable = choices(BUILTIN_TABLE, [state(TEAM, [FLASH, GPT]), state(OPENAI, [FLASH, GPT], false)]);
    expect(filterModelChoices(onlyTeamAvailable, { query: "", scope: { kind: "favorites" }, category: "all", favorites }).map((item) => item.id)).toEqual([
      `lzxsvn/${GPT}`,
    ]);
    expect(onlyTeamAvailable.some((item) => item.id.startsWith("openai/"))).toBe(false);
  });
});

describe("行内决策信息从能力与计费辅助派生", () => {
  const items = choices(BUILTIN_TABLE, TWO_SOURCES);
  const byId = (id: string) => items.find((item) => item.id === id)!;

  it("显示来源、分类、参考图上限与真实可用的参考价摘要", () => {
    expect(byId(`lzxsvn/${FLASH}`)).toMatchObject({
      sourcePrefix: "lzxsvn",
      categoryLabel: "图片 · 经济",
      referenceLimit: 10,
      priceSummary: "参考价 ¥0.12/张",
    });
    expect(byId(`openai/${GPT}`)).toMatchObject({
      sourcePrefix: "openai",
      categoryLabel: "图片 · 旗舰",
      referenceLimit: 16,
      priceSummary: "按美元 token 计费 · 无人民币预估",
    });
    expect(byId(`lzxsvn/${HAPPYWAN}`)).toMatchObject({
      categoryLabel: "视频",
      referenceLimit: 2,
      priceSummary: "参考价 ¥0.30–¥1.20/秒",
    });
  });

});
