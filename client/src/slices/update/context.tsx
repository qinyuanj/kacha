// 更新切片的 React 上下文：工作台根部挂载一次，顶栏入口、提示条、更新说明弹窗与外部联动
// 都直接读取同一份控制器视图，不再把更新状态和回调逐层透传给 AppShell / AppOverlays。
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import type { InstallOutcome } from "./updateAutoInstall";
import { UpdateController, type UpdateSliceView } from "./controller";
import type { UpdatePorts, UpdatePreferencesPort, UpdateShellPort, UpdateTrigger, UpdateWorkbenchPort } from "./ports";

export interface UpdateViewValue extends UpdateSliceView {
  readonly controller: UpdateController;
  readonly trigger: UpdateTrigger;
  install(): Promise<InstallOutcome>;
  defer(): void;
  openChangelog(): void;
  closeChangelog(): void;
  dismissNotice(): void;
  openExternal(url: string): void;
  contributors(): Promise<string[]>;
}

const UpdateContext = createContext<UpdateViewValue | null>(null);

export interface UpdateProviderProps {
  readonly host: UpdateShellPort;
  readonly preferences: UpdatePreferencesPort;
  readonly workbench: UpdateWorkbenchPort;
  /** 已由同形端口构建的控制器；测试夹具可预置状态后直接渲染。 */
  readonly controller?: UpdateController;
  readonly children: ReactNode;
}

export function UpdateProvider({ host, preferences, workbench, controller: provided, children }: UpdateProviderProps) {
  const portsRef = useRef<UpdatePorts>({ local: host.local, contributors: host.contributors, preferences, workbench });
  portsRef.current = { local: host.local, contributors: host.contributors, preferences, workbench };
  const livePorts = useMemo<UpdatePorts>(() => ({
    get local() { return portsRef.current.local; },
    get contributors() { return portsRef.current.contributors; },
    get preferences() { return portsRef.current.preferences; },
    get workbench() { return portsRef.current.workbench; },
  }), []);
  const controller = useMemo(() => provided ?? new UpdateController(livePorts), [provided, livePorts]);
  const view = useSyncExternalStore(controller.subscribe, controller.getView, controller.getView);
  useEffect(() => {
    controller.start();
    return () => controller.stop();
  }, [controller]);
  // 父级因工作台版本或就绪状态重渲染时刷新横幅；控制器内部状态变化不会重复触发。
  useEffect(() => { controller.environmentChanged(); });
  const contributors = useCallback(() => host.contributors.contributors(), [host.contributors]);
  const value = useMemo<UpdateViewValue>(() => ({
    ...view,
    controller,
    trigger: { checkNow: () => controller.checkNow() },
    install: () => controller.install(),
    defer: () => controller.defer(),
    openChangelog: () => controller.openChangelog(),
    closeChangelog: () => controller.closeChangelog(),
    dismissNotice: () => controller.dismissNotice(),
    openExternal: (url) => host.local.openExternal(url),
    contributors,
  }), [controller, contributors, host.local, view]);
  return <UpdateContext.Provider value={value}>{children}</UpdateContext.Provider>;
}

/** 可选读取供独立组件测试使用；生产接线始终经 UpdateProvider。 */
export function useOptionalUpdateView(): UpdateViewValue | null {
  return useContext(UpdateContext);
}
