// 自动更新与更新说明切片的外部端口接缝：本机更新、只读致谢名单、界面已读版本与工作台协作。
// 切片只依赖这些窄契约，不导入 ShellPort、壳层适配器或工作台状态模块。
import type { UpdateSnapshot } from "./update";
import type { InstallOutcome } from "./updateAutoInstall";

/** 本机更新适配器的唯一面：是否启用、读快照、发起检查、安装。 */
export interface UpdateLocalPort {
  readonly enabled: boolean;
  status(): Promise<UpdateSnapshot>;
  check(): Promise<void>;
  install(): Promise<void>;
  /** 打开桌面服务给出的可信发布页（手动下载入口）。 */
  openExternal(url: string): void;
}

/** 更新说明只读取实时贡献者名单；静态基线始终来自更新说明文档。 */
export interface UpdateContributorsPort {
  contributors(): Promise<string[]>;
}

export interface LastSeenVersionRead {
  readonly lastSeenVersion?: string;
  readonly readFailed: boolean;
}

export type LastSeenVersionWrite = "written" | "read_failed";

/** 经界面状态单文件协调器暴露的 last_seen_version 读写面。 */
export interface UpdatePreferencesPort {
  readLastSeenVersion(): Promise<LastSeenVersionRead>;
  writeLastSeenVersion(version: string | undefined): Promise<LastSeenVersionWrite>;
}

/** 工作台只向切片提供产品版本、就绪事实、任务队列与严格落盘协作。 */
export interface UpdateWorkbenchFacts {
  readonly version: string | undefined;
  readonly metadataReady: boolean;
  readonly ready: boolean;
  readonly boardsReady: boolean;
  readonly settingsLoaded: boolean;
  readonly pendingTasks: number;
  readonly unsavedChanges: boolean;
}

export interface UpdateWorkbenchPort {
  facts(): UpdateWorkbenchFacts;
  setSubmissionGuard(guard: (() => void) | null): void;
  saveBoards(): Promise<void>;
  saveUi(): Promise<void>;
}

/** 切片完整外部端口；控制器与同形内存适配器共用。 */
export interface UpdatePorts {
  readonly local: UpdateLocalPort;
  readonly contributors: UpdateContributorsPort;
  readonly preferences: UpdatePreferencesPort;
  readonly workbench: UpdateWorkbenchPort;
}

/** 桌面壳与运行时替身只需提供这两项窄端口。 */
export interface UpdateShellPort {
  readonly local: UpdateLocalPort;
  readonly contributors: UpdateContributorsPort;
}

/** 显式外部联动入口：来自反馈回执等切片的更新检查只经这里，不写回工作台状态。 */
export interface UpdateTrigger {
  checkNow(): Promise<InstallOutcome>;
}
