// 高级设置的 React 接线：工作台只订阅模型来源切片的上下文快照，不在组件层维护来源事务或刷新状态机。
import type { ConnectionResult } from "../slices/modelSources";
import { useModelSourcesView } from "../slices/modelSources";

export type { ConnectionResult };

export function useSettings() {
  const { controller, snapshot } = useModelSourcesView();
  return {
    ...snapshot,
    controller,
    currentState: controller.currentState,
    save: controller.save,
    testSource: controller.testSource,
    clearApiKey: controller.clearApiKey,
    setTheme: controller.setTheme,
    refreshSource: controller.refreshSource,
    reloadMissingCredentialRevisions: controller.reloadMissingCredentialRevisions,
    reloadFavorites: controller.reloadFavorites,
    needsSourceKeyForResume: controller.needsSourceKeyForResume,
    toggleFavorite: controller.toggleFavorite,
  };
}