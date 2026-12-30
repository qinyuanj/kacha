import { errorText } from "../core/errors";
import type { SizeLines, SizeTier } from "../core/boardSize";
import type { ThemeChoice } from "../core/theme";
import type { ImportOptions, ImportResult, PackEntryFact, PackExportSpec, PackFs, PackIo } from "../core/boardPack";
import type { DirEntry, RelocateFs } from "../core/relocate";
import type { DownloadToFileLike, RunDeps } from "../core/run";
import type { SettingsPorts } from "../core/settings";
import type { ModelSourcesPort } from "../slices/modelSources";
import type { UiStateCoordinator } from "./uiStateCoordinator";
import type { ImageProbe } from "../core/submission";
import type { TaskFs } from "../core/taskDir";
import type { ClipboardContent } from "../core/clipboardDispatch";
import type { FeedbackStatusCode } from "../core/feedback";

export type { ClipboardContent } from "../core/clipboardDispatch";
export type UpdateStatus = import("../core/update").UpdateSnapshot;

export type LogKind =
  | "task" | "connection" | "download" | "system" | "board_save_failed"
  | "relocate" | "rate_limit" | "queue_dispatch" | "board_pack";

export interface ShellFeatures {
  readonly update: boolean;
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
export interface UsageCandidate { dir: string; bytes: number; last_write: number }
export interface Usage {
  total_bytes: number; boards_bytes: number; meta_bytes: number; last_access: number;
  by_date: { date: string; bytes: number }[];
  unreferenced: UsageCandidate[] | null; unreadable_board: string | null;
  limit_bytes: number | null; limit_level: SizeTier | null;
}
export interface RecycleEntry { id: string; dir: string; bytes: number; cleaned_at: number; location: string; expired: boolean }
export interface CleanupResult { ok: boolean; kind: string; message: string; moved: UsageCandidate[]; skipped: string[]; failed: string[] }

export interface UsagePort {
  usage(): Promise<Usage>;
  cleanupUnreferenced(dirs: string[]): Promise<CleanupResult>;
  setLimit(bytes: number): Promise<void>;
  recycle(): Promise<RecycleEntry[]>;
  restore(id: string): Promise<void>;
  purgeExpired(): Promise<void>;
}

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
  pickPackFile(): Promise<File | null>;
  uploadReference(file: File): Promise<{ path: string; sha256: string }>;
  copyText(text: string): Promise<void>;
  copyImage(absPath: string, format?: string): Promise<ImageCopyResult>;
  readClipboard(): Promise<ClipboardContent | null>;
  saveCopyAs(absPath: string): Promise<SaveCopyOutcome>;
  downloadImage(path: string, name?: string): Promise<SaveCopyOutcome>;
  openTaskDir(absPath: string): Promise<void>;
}

export interface PackStore {
  readonly io: PackIo;
  import(file: File, options: ImportOptions): Promise<ImportResult>;
  facts(spec: Pick<PackExportSpec, "task_dirs" | "files">): Promise<PackEntryFact[]>;
  exportPack(target: string, spec: PackExportSpec): Promise<{ task_dirs: number; bytes: number; target?: string }>;
}

export interface FeedbackAttachment { name: string; content_type: string; data: string }
export type DiagnosticsPackOutcome =
  | { kind: "saved"; name: string; contentType: string; data: string }
  | { kind: "failed"; message: string };

export interface FeedbackSpec {
  title: string; category: string; body: string; version: string; build: string; os: string;
  board_name: string; screenshots?: FeedbackAttachment[]; diagnostics_pack?: FeedbackAttachment;
}
export type FeedbackKind = "ok" | "duplicate" | "unreachable" | "unauthorized" | "rejected" | "invalid" | "too_large" | "unavailable";
export interface FeedbackOutcome { ok: boolean; kind: FeedbackKind; message: string; number?: number; url?: string }
export interface FeedbackAuthStatus { authorized: boolean; pending: boolean; message: string; user_id?: number; user_name?: string }
export interface FeedbackAuthStart { ok: boolean; url: string; message: string }
export interface FeedbackSummary {
  number: number; title: string; status: FeedbackStatusCode | string; status_label: string;
  comments: number; updated_at: string; created_at: string; html_url: string; unread: boolean;
}
export interface FeedbackListOutcome {
  ok: boolean; kind: string; message: string; identity_ready: boolean; from_cache: boolean; degraded: boolean;
  items: FeedbackSummary[]; unread_count: number; needs_info_count: number;
}
export interface FeedbackComment { id: number; body: string; author: string; created_at: string; updated_at: string }
export interface FeedbackThreadOutcome {
  ok: boolean; kind: string; message: string; number: number; title: string; body: string; html_url: string;
  status: FeedbackStatusCode | string; status_label: string; created_at: string; updated_at: string; comments: FeedbackComment[];
}
export interface FeedbackReadSpec { number: number; updated_at: string; status: FeedbackStatusCode; last_comment_id?: number }

export interface FeedbackPort {
  send(spec: FeedbackSpec): Promise<FeedbackOutcome>;
  authStatus(): Promise<FeedbackAuthStatus>;
  authStart(): Promise<FeedbackAuthStart>;
  authReset(): Promise<void>;
  contributors(): Promise<string[]>;
  listMine(options?: { force?: boolean }): Promise<FeedbackListOutcome>;
  thread(number: number): Promise<FeedbackThreadOutcome>;
  markRead(spec: FeedbackReadSpec): Promise<void>;
}

export type DiagnosticsOutcome =
  | { kind: "saved"; bytes: number }
  | { kind: "cancelled" }
  | { kind: "failed"; message: string };

export interface UiStore {
  ask(message: string, options?: BrowserOptions): Promise<boolean>;
  message(text: string, options?: BrowserOptions): Promise<void>;
  onPackProgress(handler: (progress: { done: number; total: number }) => void): Promise<() => void>;
  openExternal(url: string): void;
  version(): Promise<string>;
  log(kind: LogKind, fields: Record<string, unknown>): void;
  exportDiagnostics(): Promise<DiagnosticsOutcome>;
  diagnosticsPack(): Promise<DiagnosticsPackOutcome>;
  isEditableTarget(target: EventTarget | null): boolean;
  installInputTakeover(): () => void;
  setNativeTheme(choice: ThemeChoice): Promise<void>;
}

export interface DataRootStatus { root: string; moving: boolean; done: number; total: number }
export type DataRootMoveResult = { root: string; files: number; bytes: number };
export interface DataRootStore {
  status(): Promise<DataRootStatus>;
  pick(): Promise<string>;
  move(target: string): Promise<DataRootMoveResult>;
}

export interface CorePorts {
  taskFs: TaskFs;
  runDeps: RunDeps & { downloadToFile: DownloadToFileLike };
  relocateFs: RelocateFs;
  packFs: PackFs;
  imageProbe: ImageProbe;
  settingsPorts: SettingsPorts;
  modelSources: ModelSourcesPort;
}

export interface UpdatePort {
  status(): Promise<UpdateStatus>;
  check(): Promise<void>;
  install(): Promise<void>;
}

export interface ShellPort {
  readonly userRoot: string;
  readonly features: ShellFeatures;
  readonly board: BoardStore;
  readonly files: FileStore;
  readonly meta: MetaStore;
  readonly media: MediaStore;
  readonly pack: PackStore;
  readonly ui: UiStore;
  readonly usage: UsagePort;
  readonly update: UpdatePort;
  readonly core: CorePorts;
  readonly uiState: UiStateCoordinator;
  readonly dataRoot: DataRootStore;
  readonly feedback: FeedbackPort;
}
