// 高级设置的 React 接线：工作台只订阅模型来源切片的无头控制器，不在组件层维护来源事务或刷新状态机。
import { useEffect, useMemo, useState } from "react";
import { ModelSourcesController, type ConnectionResult } from "../slices/modelSources/controller";
import { useShell } from "./shell";

export type { ConnectionResult };

export function useSettings() {
  const port = useShell();
  const modelSources = port.core.modelSources;
  const controller = useMemo(() => new ModelSourcesController(modelSources), [modelSources]);
  const [state, setState] = useState(() => controller.getSnapshot());
  useEffect(() => {
    let active = true;
    const publish = () => { if (active) setState(controller.getSnapshot()); };
    const unsubscribe = controller.subscribe(publish);
    publish();
    void controller.start();
    return () => { active = false; unsubscribe(); };
  }, [controller]);
  return {
    ...state,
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
