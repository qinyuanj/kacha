// 数据根迁移切片的窄端口契约：切片只认识数据根状态、选择目标、迁移、确认、重载、提示、界面状态重映射与工作台空闲守卫。
export interface DataRootStatus {
  root: string;
  moving: boolean;
  done: number;
  total: number;
}

export type DataRootMoveResult = { root: string; files: number; bytes: number };

export interface DataRootStore {
  status(): Promise<DataRootStatus>;
  pick(): Promise<string>;
  move(target: string): Promise<DataRootMoveResult>;
}

/** 界面状态单文件协调器暴露的原子重映射面。 */
export interface DataRootPreferencesPort {
  remapDataRoot(fromRoot: string, toRoot: string): Promise<void>;
}

/** 工作台只向切片注入最小空闲守卫：在途任务、画板包、画板落盘与未保存判定、独立作用域提交阻断。 */
export interface DataRootWorkbenchPort {
  pendingTasks(): number;
  packBusy(): boolean;
  flushBoards(): Promise<void>;
  hasUnsavedChanges(): boolean;
  setSubmissionGuard(guard: (() => void) | null): void;
}

export interface DataRootPorts {
  readonly store: DataRootStore;
  readonly confirm: (text: string) => Promise<boolean>;
  readonly reload: () => void;
  readonly notify: (message: string) => void;
  readonly preferences: DataRootPreferencesPort;
  readonly workbench: DataRootWorkbenchPort;
}

export type DataRootFailureKind = "conflict" | "invalid" | "cancelled" | "failed";

const FAILURE_KINDS: Record<string, DataRootFailureKind> = {
  notEmpty: "conflict",
  sameRoot: "invalid",
  nested: "invalid",
  invalid: "invalid",
  busy: "conflict",
  moving: "conflict",
  cancelled: "cancelled",
};

/** 桌面 Go 返回的迁移失败种类到壳端口失败类别的唯一投影。 */
export function dataRootFailureKind(kind: string): DataRootFailureKind {
  if (kind === "conflict" || kind === "invalid" || kind === "cancelled" || kind === "failed") return kind;
  return FAILURE_KINDS[kind] ?? "failed";
}
