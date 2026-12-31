// 画板包切片的唯一窄外部端口与画板会话协作契约。
// 切片不读取 ShellPort 的画板、媒体、界面或 core 宽端口；桌面适配器与内存同形适配器共同实现 BoardPackPort。
import type { Board } from "../../core/board";
import type { PackEntryFact, PackExportSpec } from "../../core/boardPack";

export interface PackProgress {
  done: number;
  total: number;
}

export interface PackFs {
  isFile(absPath: string): Promise<boolean>;
  sha256(absPath: string): Promise<string>;
}

export interface PackIo {
  cancel(cancelled: boolean): Promise<void>;
}

export interface ImportSummary {
  imported: number;
  skipped: number;
  conflicts: string[];
  message: string;
}

export type ImportPhase = "check" | "extract" | "restore" | "merge" | "boards";

export type ImportResult =
  | { kind: "newer"; message: string }
  | { kind: "corrupt"; reason: string }
  | { kind: "cancelled" }
  | { kind: "failed"; error: string }
  | { kind: "commitFailed"; error: string }
  | { kind: "slotsFull"; message: string }
  | { kind: "done"; summary: ImportSummary; written: string[]; writeError: string | null };

export interface ImportOptions {
  file: File;
  openBoard(path: string): Promise<void>;
  slotsRefusal?(boards: number): Promise<string | null>;
  onStage(stage: "progress"): void;
  onPhase?(phase: ImportPhase): void;
  log(kind: "board_pack", fields: Record<string, unknown>): void;
}

/** 画板包存储操作：导入、导出、体量事实与取消。 */
export interface PackStore {
  readonly io: PackIo;
  import(file: File, options: ImportOptions): Promise<ImportResult>;
  facts(spec: Pick<PackExportSpec, "task_dirs" | "files">): Promise<PackEntryFact[]>;
  exportPack(target: string, spec: PackExportSpec): Promise<{ task_dirs: number; bytes: number; target?: string }>;
}

export interface PackSlots {
  used: number;
  total: number;
}

/** 切片唯一公开外部端口：桌面适配器 desktopPack.ts 与内存 FakeBoardPackPort 同形实现。 */
export interface BoardPackPort {
  readonly userRoot: string | null;
  readonly store: PackStore;
  readonly fs: PackFs;
  pickFile(): Promise<File | null>;
  listSlots(): Promise<PackSlots | null>;
  onProgress(handler: (progress: PackProgress) => void): () => void;
  version(): Promise<string>;
  /** 写一条 board_pack 诊断日志；字段已由切片脱敏。 */
  log(fields: Record<string, unknown>): void;
  /** 阻塞式错误提示（例如更高版本的画板包）。 */
  message(text: string): Promise<void>;
}

/** 工作台只向切片注入的画板会话协作回调。 */
export interface BoardPackBoards {
  flushAll(): Promise<void>;
  getBoard(key: string): Board | null;
  boardFileName(key: string): string | null;
  openImportedBoard(path: string): Promise<void>;
}
