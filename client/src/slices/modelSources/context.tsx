// 模型来源切片的 React 上下文：工作台根部单次挂载，生成任务节点直接从切片读取
// 来源投影、收藏、并发与续查判定，不再经画布 / 画板上下文逐层透传。
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import type { CapabilityTable, ModelCapability } from "../../core/capabilities";
import type { SourceRouteRemote } from "../../core/modelSources";
import { availableModels, availableSourceModels, type AvailableSourceModel, type Discovery, type SourceState } from "../../core/settings";
import type { ModelSourcesPort } from "./ports";
import { ModelSourcesController, type FavoritesToggleResult, type ModelSourcesSnapshot } from "./controller";

/** 切片对外视图上下文：工作台与生成任务节点共用同一份已提交快照与同步动作。 */
export interface ModelSourcesViewValue {
  readonly controller: ModelSourcesController;
  readonly snapshot: ModelSourcesSnapshot;
  readonly table: CapabilityTable;
  readonly discovery: Discovery;
  readonly sources: readonly SourceState[];
  readonly availableModels: readonly ModelCapability[];
  readonly availableSourceModels: readonly AvailableSourceModel[];
  readonly favorites: readonly string[];
  readonly concurrency: number;
  readonly apiKeyConfigured: boolean;
  readonly toggleFavorite: (favoriteId: string) => void;
  readonly needsSourceKeyForResume: (modelId: string, remote: SourceRouteRemote) => boolean;
}

const ModelSourcesContext = createContext<ModelSourcesViewValue | null>(null);

/** 收藏落盘失败文案：初读失败与普通写盘失败提示不同。 */
export function favoriteFailureMessage(result: Extract<FavoritesToggleResult, { ok: false }>): string {
  return result.reason === "read"
    ? `读取界面偏好失败，收藏暂未保存：${result.message}`
    : `界面偏好保存失败：${result.message}`;
}

export interface ModelSourcesProviderProps {
  readonly port?: ModelSourcesPort;
  /** 已由同形端口构建并启动的控制器（测试夹具可先载入快照再渲染）；缺省由 port 新建。 */
  readonly controller?: ModelSourcesController;
  readonly table: CapabilityTable;
  /** 收藏落盘失败的提示出口（工作台接 toast）；不提供时静默。 */
  readonly onNotice?: (message: string) => void;
  readonly children: ReactNode;
}

/** 持有唯一模型来源控制器，并把最新已提交快照投影成上下文。 */
export function ModelSourcesProvider({ port, controller: provided, table, onNotice, children }: ModelSourcesProviderProps) {
  const controller = useMemo(() => provided ?? new ModelSourcesController(port as ModelSourcesPort), [provided, port]);
  const snapshot = useSyncExternalStore(controller.subscribe, controller.getSnapshot, controller.getSnapshot);
  useEffect(() => {
    void controller.start();
  }, [controller]);
  const onNoticeRef = useRef(onNotice);
  onNoticeRef.current = onNotice;
  const toggleFavorite = useCallback((favoriteId: string) => {
    void controller.toggleFavorite(favoriteId).then((result) => {
      if (!result.ok) onNoticeRef.current?.(favoriteFailureMessage(result));
    });
  }, [controller]);
  const value = useMemo<ModelSourcesViewValue>(() => ({
    controller,
    snapshot,
    table,
    discovery: snapshot.builtinDiscovery,
    sources: snapshot.sources,
    availableModels: availableModels(table, snapshot.builtinDiscovery),
    availableSourceModels: availableSourceModels(table, snapshot.sources),
    favorites: snapshot.favorites,
    concurrency: snapshot.settings.concurrency,
    apiKeyConfigured: !snapshot.loaded || snapshot.anyApiKeyConfigured,
    toggleFavorite,
    needsSourceKeyForResume: (modelId, remote) => controller.needsSourceKeyForResume(modelId, remote),
  }), [controller, snapshot, table, toggleFavorite]);
  return <ModelSourcesContext.Provider value={value}>{children}</ModelSourcesContext.Provider>;
}

export function useModelSourcesView(): ModelSourcesViewValue {
  const value = useContext(ModelSourcesContext);
  if (!value) throw new Error("ModelSourcesProvider 未提供");
  return value;
}
