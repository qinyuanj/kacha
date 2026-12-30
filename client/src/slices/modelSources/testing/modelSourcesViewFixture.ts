// 视图交互测试夹具：用同形内存端口装配带同址缓存与收藏的来源状态，经 Provider 的真实控制器载入。
import {
  DEFAULT_SETTINGS,
  emptyModelsCaches,
  serializeModelsCaches,
  serializeSettings,
  withSourceCache,
  type ModelSource,
  type Settings,
} from "../../../core/settings";
import { createFakeModelSourcesPort, type ModelSourcesTestHarness } from "./fakeModelSourcesPort";
import { ModelSourcesController } from "../controller";

export interface ViewFixtureOptions {
  readonly sources: readonly ModelSource[];
  /** 来源前缀 → 同址缓存中已发现的模型 ID（探测离线时作为唯一发现来源）。 */
  readonly discovered: Readonly<Record<string, readonly string[]>>;
  readonly favorites?: readonly string[];
  readonly concurrency?: number;
  /** 仅预置设置与缓存、不授予凭据的来源前缀（模拟未配置密钥）。 */
  readonly unconfigured?: readonly string[];
}

/** 所有启用来源都预置同址缓存，并把探测结果队列设为离线失败以保留缓存发现。 */
export async function createModelSourcesViewFixture(options: ViewFixtureOptions): Promise<ModelSourcesTestHarness & { controller: ModelSourcesController }> {
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    ...(options.concurrency !== undefined ? { concurrency: options.concurrency } : {}),
    model_sources: [...options.sources],
  };
  let cache = emptyModelsCaches();
  for (const source of options.sources) {
    const ids = options.discovered[source.prefix] ?? [];
    if (ids.length === 0) continue;
    cache = withSourceCache(cache, source, {
      base_url: source.base_url,
      fetched_at: "2026-12-27T00:00:00Z",
      model_ids: [...ids],
    });
  }
  const favoriteModels = options.favorites ?? [];
  const uiState = JSON.stringify({
    open_boards: [],
    active_board: null,
    ...(favoriteModels.length > 0 ? { favorite_models: [...favoriteModels] } : {}),
  });
  const fake = createFakeModelSourcesPort({
    settingsText: serializeSettings(settings),
    cacheText: serializeModelsCaches(cache),
    uiStateText: uiState,
    now: () => new Date("2026-12-27T00:00:00.000Z"),
  });
  const enabled = options.sources.filter((source) => source.enabled !== false);
  const unconfigured = new Set(options.unconfigured ?? []);
  const configured = enabled.filter((source) => !unconfigured.has(source.prefix));
  if (configured.length > 0) {
    await fake.port.vault.commit({
      writeSettings: false,
      settingsText: "",
      changes: configured.map((source) => ({ prefix: source.prefix, action: "replace" as const, key: `sk-${source.prefix}` })),
      prefixes: configured.map((source) => source.prefix),
    });
    for (const _ of configured) fake.queueProbe({ ok: false, category: "network", status: null, message: "离线测试：保留同址缓存" });
  }
  const controller = new ModelSourcesController(fake.port);
  await controller.start();
  // 启动后的离线探测会回落到同址缓存；等它发布完再渲染，避免测试中途再收到快照更新。
  await new Promise<void>((resolve) => { setTimeout(resolve, 10); });
  return { ...fake, controller };
}
