import { errorText } from "../core/errors";
import type { SizeLines } from "../core/boardSize";
import type { ThemeChoice } from "../core/theme";
import type { BoardPackPort } from "../slices/boardPack/ports";
import type { DirEntry, RelocateFs } from "../core/relocate";
import type { DownloadToFileLike, RunDeps } from "../core/run";
import type { ModelSourcesPort } from "../slices/modelSources";
import type { UpdateShellPort } from "../slices/update/ports";
import type { UsagePort } from "../slices/usage/ports";
import type { DataRootStore } from "../slices/dataRoot/ports";
import type { FeedbackDiagnosticsPort, FeedbackPort } from "../slices/feedback/ports";
export type { UsageCandidate, RecycleEntry, UsagePort } from "../slices/usage/ports";
import type { UiStateCoordinator } from "./uiStateCoordinator";
import type { ImageProbe } from "../core/submission";
import type { TaskFs } from "../core/taskDir";
import type { ClipboardContent } from "../core/clipboardDispatch";

export type { ClipboardContent } from "../core/clipboardDispatch";
export type LogKind =
  | "task" | "connection" | "download" | "system" | "board_save_failed"
  | "relocate" | "rate_limit" | "queue_dispatch" | "board_pack";

export interface ShellFeatures {
  readonly feedback: boolean;
}

export type PortFailureKind =
  | "conflict" | "missing" | "alreadyExists" | "slotsFull" | "archived" | "cancelled"
  | "notFound" | "forbidden" | "unauthenticated" | "network" | "storageFull"
  | "tooLarge" | "invalid" | "timeout" | "unavailable" | "failed";

export interface PortFailure {
  kind: PortFailureKind;
  code: string;
  message: string;
  status: number;
}

export class PortError extends Error {
  readonly kind: PortFailureKind;
  readonly code: string;
  readonly status: number;

  constructor(failure: PortFailure) {
    super(failure.message);
    this.name = "PortError";
    this.kind = failure.kind;
    this.code = failure.code;
    this.status = failure.status;
  }
}

export function portFailureOf(error: unknown): PortFailure {
  if (error instanceof PortError) {
    return { kind: error.kind, code: error.code, message: error.message, status: error.status };
  }
  return { kind: "failed", code: "unknown", message: errorText(error), status: 0 };
}

export interface BoardTexts { main: string | null; bak: string | null; version: string | null }
export interface BoardWriteOptions { version?: string; createOnly?: boolean }
export interface ImageInfo { sha256: string; bytes: number; width: number; height: number; format: string; has_alpha: boolean }
export interface BoardListEntry { name: string; path: string; archived: boolean; bytes: number | null }
export interface BoardListing { boards: BoardListEntry[]; slots: { used: number; total: number }; size_lines: SizeLines }
export interface BrowserOptions { title?: string; kind?: "error" | "info" | "warning"; okLabel?: string; cancelLabel?: string }

export interface BoardStore {
  read(path: string): Promise<BoardTexts>;
  write(path: string, text: string, options?: BoardWriteOptions): Promise<void>;
  rename(from: string, to: string, version?: string): Promise<void>;
  renameText(from: string, to: string, text: string, version?: string): Promise<void>;
  remove(path: string, version?: string): Promise<void>;
  archive(from: string, to: string, version?: string): Promise<void>;
  unarchive(from: string, to: string): Promise<void>;
  listNames(dir: string): Promise<string[]>;
  list(): Promise<BoardListing>;
}

export interface FileStore {
  readFile(absPath: string): Promise<Uint8Array>;
  writeNewFile(absPath: string, bytes: Uint8Array): Promise<void>;
  isFile(absPath: string): Promise<boolean>;
  listDir(absDir: string): Promise<DirEntry[]>;
  sha256(absPath: string): Promise<string>;
  inspectImage(absPath: string): Promise<ImageInfo>;
}

export interface MetaStore {
  readSettings(): Promise<string | null>;
  writeSettings(text: string): Promise<void>;
  readUiState(): Promise<string | null>;
  writeUiState(text: string): Promise<void>;
  readModelsCache(): Promise<string | null>;
  writeModelsCache(text: string): Promise<void>;
  readCapabilityOverride(): Promise<string | null>;
}

export type ImageCopyFailure = "decode" | "unavailable" | "unsupported" | "invalid" | "busy" | "failed";
export type ImageCopyResult = { ok: true } | { ok: false; reason: ImageCopyFailure; detail?: string };
export type SaveCopyOutcome = { kind: "saved" } | { kind: "cancelled" };
export interface PickedVideo { path: string; name: string; sha256: string }

export interface MediaStore {
  imageUrl(absPath: string): string;
  thumbUrl(absPath: string): string;
  pickImages(multiple: boolean): Promise<File[]>;
  pickVideo(): Promise<PickedVideo | null>;
  uploadReference(file: File): Promise<{ path: string; sha256: string }>;
  copyText(text: string): Promise<void>;
  copyImage(absPath: string, format?: string): Promise<ImageCopyResult>;
  readClipboard(): Promise<ClipboardContent | null>;
  saveCopyAs(absPath: string): Promise<SaveCopyOutcome>;
  downloadImage(path: string, name?: string): Promise<SaveCopyOutcome>;
  openTaskDir(absPath: string): Promise<void>;
}

export interface UiStore {
  ask(message: string, options?: BrowserOptions): Promise<boolean>;
  message(text: string, options?: BrowserOptions): Promise<void>;
  openExternal(url: string): void;
  version(): Promise<string>;
  log(kind: LogKind, fields: Record<string, unknown>): void;
  isEditableTarget(target: EventTarget | null): boolean;
  installInputTakeover(): () => void;
  setNativeTheme(choice: ThemeChoice): Promise<void>;
}

export interface CorePorts {
  taskFs: TaskFs;
  runDeps: RunDeps & { downloadToFile: DownloadToFileLike };
  relocateFs: RelocateFs;
  imageProbe: ImageProbe;
  modelSources: ModelSourcesPort;
}

export interface ShellPort {
  readonly userRoot: string;
  readonly features: ShellFeatures;
  readonly board: BoardStore;
  readonly files: FileStore;
  readonly meta: MetaStore;
  readonly media: MediaStore;
  readonly pack: BoardPackPort;
  readonly ui: UiStore;
  readonly usage: UsagePort;
  readonly update: UpdateShellPort;
  readonly core: CorePorts;
  readonly uiState: UiStateCoordinator;
  readonly dataRoot: DataRootStore;
  readonly feedback: FeedbackPort;
  readonly diagnostics: FeedbackDiagnosticsPort;
}
