// 数据根迁移切片的 React 上下文：高级设置分区直接读取同一控制器视图，工作台不再逐层透传动作。
import { createContext, useContext, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import { DataRootController, type DataRootSliceView } from "./controller";
import type { DataRootPorts, DataRootPreferencesPort, DataRootStore, DataRootWorkbenchPort } from "./ports";

export interface DataRootViewValue extends DataRootSliceView {
  readonly controller: DataRootController;
  move(): Promise<void>;
}

const DataRootContext = createContext<DataRootViewValue | null>(null);

export interface DataRootProviderProps {
  readonly host: DataRootStore;
  readonly confirm: (text: string) => Promise<boolean>;
  readonly reload: () => void;
  readonly notify: (message: string) => void;
  readonly preferences: DataRootPreferencesPort;
  readonly workbench: DataRootWorkbenchPort;
  /** 已由同形端口构建的控制器；测试夹具可预置状态后直接渲染。 */
  readonly controller?: DataRootController;
  readonly children: ReactNode;
}

export function DataRootProvider({ host, confirm, reload, notify, preferences, workbench, controller: provided, children }: DataRootProviderProps) {
  const portsRef = useRef<DataRootPorts>({ store: host, confirm, reload, notify, preferences, workbench });
  portsRef.current = { store: host, confirm, reload, notify, preferences, workbench };
  const livePorts = useMemo<DataRootPorts>(() => ({
    get store() { return portsRef.current.store; },
    confirm: (text) => portsRef.current.confirm(text),
    reload: () => portsRef.current.reload(),
    notify: (message) => portsRef.current.notify(message),
    get preferences() { return portsRef.current.preferences; },
    get workbench() { return portsRef.current.workbench; },
  }), []);
  const controller = useMemo(() => provided ?? new DataRootController(livePorts), [provided, livePorts]);
  const view = useSyncExternalStore(controller.subscribe, controller.getView, controller.getView);
  const value = useMemo<DataRootViewValue>(() => ({
    ...view,
    controller,
    move: () => controller.move(),
  }), [controller, view]);
  return <DataRootContext.Provider value={value}>{children}</DataRootContext.Provider>;
}

export function useDataRootView(): DataRootViewValue {
  const current = useContext(DataRootContext);
  if (current === null) throw new Error("DataRootProvider 未提供");
  return current;
}
