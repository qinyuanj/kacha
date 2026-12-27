// 模型选择浮层的纯逻辑：候选资格沿用 availableSourceModels，分类顺序沿用能力表，
// 搜索/来源/分类/收藏过滤与收藏置顶都在这里完成；React 层只接 DOM、焦点与键盘。
import {
  MEDIA_TYPE_LABELS,
  modelReferenceLimit,
  modelsByMediaAndTier,
  TIER_LABELS,
  type CapabilityTable,
  type MediaType,
  type ModelCapability,
  type Tier,
} from "./capabilities";
import { modelPriceSummary } from "./cost";
import { canonicalSourceModel, DEFAULT_SOURCE_PREFIX } from "./modelSources";
import type { AvailableSourceModel } from "./settings";

export type ModelCategory = "image_flagship" | "image_economy" | "video";
export type ModelCategoryFilter = "all" | ModelCategory;
export type ModelScope = { kind: "all" } | { kind: "favorites" } | { kind: "source"; prefix: string };

/** 分类文案直接来自能力表的媒体类型与档位定义，筛选器与候选行共用同一份事实。 */
export const MODEL_CATEGORY_LABELS: Readonly<Record<ModelCategory, string>> = {
  image_flagship: `${MEDIA_TYPE_LABELS.image} · ${TIER_LABELS.flagship}`,
  image_economy: `${MEDIA_TYPE_LABELS.image} · ${TIER_LABELS.economy}`,
  video: MEDIA_TYPE_LABELS.video,
};

export const MODEL_CATEGORY_FILTERS: readonly { value: ModelCategoryFilter; label: string }[] = [
  { value: "all", label: "全部分类" },
  { value: "image_flagship", label: MODEL_CATEGORY_LABELS.image_flagship },
  { value: "image_economy", label: MODEL_CATEGORY_LABELS.image_economy },
  { value: "video", label: MODEL_CATEGORY_LABELS.video },
];

export interface ModelChoice {
  /** 选择后提交给 switchModel 的值；多来源时始终是完整来源模型标识。 */
  id: string;
  /** 收藏偏好使用的规范完整标识（旧裸 ID 也规范为 lzxsvn/<上游>）。 */
  favoriteId: string;
  sourcePrefix: string;
  model: ModelCapability;
  category: ModelCategory;
  categoryLabel: string;
  referenceLimit: number;
  priceSummary: string;
  /** 仅用于即时搜索的预计算文本，不作为展示内容。 */
  searchText: string;
}

export interface ModelFilter {
  query: string;
  scope: ModelScope;
  category: ModelCategoryFilter;
  favorites: readonly string[];
}

function categoryOf(mediaType: MediaType, tier: Tier | null): ModelCategory {
  if (mediaType === "video") return "video";
  return tier === "flagship" ? "image_flagship" : "image_economy";
}

function makeChoice(
  id: string,
  sourcePrefix: string,
  model: ModelCapability,
  category: ModelCategory,
): ModelChoice {
  let favoriteId: string;
  try {
    favoriteId = canonicalSourceModel(id);
  } catch {
    favoriteId = id;
  }
  const priceSummary = modelPriceSummary(model);
  return {
    id,
    favoriteId,
    sourcePrefix,
    model,
    category,
    categoryLabel: MODEL_CATEGORY_LABELS[category],
    referenceLimit: modelReferenceLimit(model),
    priceSummary,
    searchText: [model.display_name, model.model_id, sourcePrefix, id, favoriteId].join("\n").toLowerCase(),
  };
}

/**
 * 由唯一资格事实构造候选：
 * - 多来源模式：读取 availableSourceModels，按「图片旗舰 / 图片经济 / 视频」及原模型顺序排列；
 *   同来源同时提供标准版与极速版时只折叠极速变体，不影响其他来源。
 * - 旧调用方未提供 sources 时保留裸 ID 候选，收藏键仍规范为 lzxsvn/<上游>。
 */
export function modelChoices(
  table: CapabilityTable,
  sourceModels?: readonly AvailableSourceModel[],
  legacyAvailable: readonly ModelCapability[] = [],
): ModelChoice[] {
  const groups = modelsByMediaAndTier(table);
  return sourceModels !== undefined ? sourceModelChoices(groups, sourceModels) : legacyModelChoices(groups, legacyAvailable);
}

type ModelGroup = ReturnType<typeof modelsByMediaAndTier>[number];

function sourceHasStandard(sourceModels: readonly AvailableSourceModel[], entry: AvailableSourceModel): boolean {
  return sourceModels.some((base) => base.sourcePrefix === entry.sourcePrefix && base.model.model_id === entry.model.speed_variant_of);
}

function keepSourceEntry(sourceModels: readonly AvailableSourceModel[], entry: AvailableSourceModel): boolean {
  return !entry.model.speed_variant_of || !sourceHasStandard(sourceModels, entry);
}

function sourceModelChoices(groups: readonly ModelGroup[], sourceModels: readonly AvailableSourceModel[]): ModelChoice[] {
  const visible = sourceModels.filter((entry) => keepSourceEntry(sourceModels, entry));
  const out: ModelChoice[] = [];
  for (const group of groups) {
    const category = categoryOf(group.mediaType, group.tier);
    for (const model of group.models) {
      for (const entry of visible) {
        if (entry.model.model_id !== model.model_id) continue;
        out.push(makeChoice(entry.id, entry.sourcePrefix, entry.model, category));
      }
    }
  }
  return out;
}

function keepLegacyModel(model: ModelCapability, availableIds: ReadonlySet<string>): boolean {
  return availableIds.has(model.model_id) && (!model.speed_variant_of || !availableIds.has(model.speed_variant_of));
}

function legacyModelChoices(groups: readonly ModelGroup[], legacyAvailable: readonly ModelCapability[]): ModelChoice[] {
  const availableIds = new Set(legacyAvailable.map((model) => model.model_id));
  const out: ModelChoice[] = [];
  for (const group of groups) {
    const category = categoryOf(group.mediaType, group.tier);
    for (const model of group.models) {
      if (!keepLegacyModel(model, availableIds)) continue;
      out.push(makeChoice(model.model_id, DEFAULT_SOURCE_PREFIX, model, category));
    }
  }
  return out;
}

/** 当前实际有合法候选的来源前缀，保持候选中的首次出现顺序。 */
export function modelSourcePrefixes(choices: readonly ModelChoice[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const choice of choices) {
    if (seen.has(choice.sourcePrefix)) continue;
    seen.add(choice.sourcePrefix);
    out.push(choice.sourcePrefix);
  }
  return out;
}

/**
 * 组合即时搜索、来源/收藏页与媒体分类。空关键词匹配全部；
 * 收藏只从已有候选中取（不可用来源自然被隐藏），并稳定置顶且不产生重复项。
 */
export function filterModelChoices(choices: readonly ModelChoice[], input: ModelFilter): ModelChoice[] {
  const query = input.query.trim().toLowerCase();
  const favorites = new Set(input.favorites);
  const matched = choices.filter((choice) => {
    if (query && !choice.searchText.includes(query)) return false;
    if (input.category !== "all" && choice.category !== input.category) return false;
    if (input.scope.kind === "source" && choice.sourcePrefix !== input.scope.prefix) return false;
    if (input.scope.kind === "favorites" && !favorites.has(choice.favoriteId)) return false;
    return true;
  });
  return [
    ...matched.filter((choice) => favorites.has(choice.favoriteId)),
    ...matched.filter((choice) => !favorites.has(choice.favoriteId)),
  ];
}
