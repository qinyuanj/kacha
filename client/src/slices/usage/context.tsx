// 存储用量切片的 React 上下文：工作台根部挂载一次，顶栏提示、高级设置面板与关闭画板列表的刷新触发器共享同一控制器。
import { createContext, useContext, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import { UsageController, type UsageLimitSaveResult, type UsageSliceView } from "./controller";
import type { UsagePort } from "./ports";

export interface UsageTrigger {
  refresh(): void;
}

export interface UsageViewValue extends UsageSliceView {
  readonly controller: UsageController;
  readonly trigger: UsageTrigger;
  dismissNotice(): void;
  requestCleanup(): void;
  cancelCleanup(): void;
  confirmCleanup(): Promise<void>;
  setLimit(bytes: number): Promise<UsageLimitSaveResult>;
  loadRecycle(force?: boolean): Promise<void>;
  restore(id: string): Promise<void>;
  purgeExpired(): Promise<void>;
}

const UsageContext = createContext<UsageViewValue | null>(null);

export interface UsageProviderProps {
  readonly host: UsagePort;
  readonly enabled: boolean;
  /** 已用同形端口构建的控制器；测试夹具可预置状态后直接渲染。 */
  readonly controller?: UsageController;
  readonly children: ReactNode;
}

export function UsageProvider({ host, enabled, controller: provided, children }: UsageProviderProps) {
  const hostRef = useRef(host);
  hostRef.current = host;
  const livePort = useMemo<UsagePort>(() => ({
    usage: () => hostRef.current.usage(),
    cleanupUnreferenced: (dirs) => hostRef.current.cleanupUnreferenced(dirs),
    setLimit: (bytes) => hostRef.current.setLimit(bytes),
    recycle: () => hostRef.current.recycle(),
    restore: (id) => hostRef.current.restore(id),
    purgeExpired: () => hostRef.current.purgeExpired(),
  }), []);
  const controller = useMemo(() => provided ?? new UsageController(livePort), [provided, livePort]);
  const view = useSyncExternalStore(controller.subscribe, controller.getView, controller.getView);
  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);
  useEffect(() => { controller.setEnabled(enabled); }, [controller, enabled]);
  const value = useMemo<UsageViewValue>(() => ({
    ...view,
    controller,
    trigger: { refresh: () => { void controller.refresh(); } },
    dismissNotice: () => controller.dismissNotice(),
    requestCleanup: () => controller.requestCleanup(),
    cancelCleanup: () => controller.cancelCleanup(),
    confirmCleanup: () => controller.confirmCleanup(),
    setLimit: (bytes) => controller.setLimit(bytes),
    loadRecycle: (force) => controller.loadRecycle(force),
    restore: (id) => controller.restore(id),
    purgeExpired: () => controller.purgeExpired(),
  }), [controller, view]);
  return <UsageContext.Provider value={value}>{children}</UsageContext.Provider>;
}

/** 可选读取供独立组件与提示条测试使用；生产接线始终经 UsageProvider。 */
export function useOptionalUsageView(): UsageViewValue | null {
  return useContext(UsageContext);
}

function requireUsageProvider(): never {
  throw new Error("UsageProvider 未提供");
}

export function useUsageView(): UsageViewValue {
  return useOptionalUsageView() ?? requireUsageProvider();
}
