// 界面状态文件 ui-state.json 的唯一单写者：共享一份内存镜像，按调用顺序串行落盘。
// 工作台字段、模型收藏与数据根路径重映射都只改自己负责的字段，未知顶层偏好原样保留。
import { remapPath, remapUiState } from "../slices/dataRoot/rules";
import { normalizeFavoriteModels, toggleFavoriteModel } from "../core/modelFavorites";
import { parseUiState, serializeUiState, type UiState } from "../core/uiState";

export interface UiStateFileIo {
  readUiState(): Promise<string | null>;
  writeUiState(text: string): Promise<void>;
}

export interface UiStateReadResult {
  state: UiState;
  readFailed: boolean;
}

export interface WorkbenchPreferences {
  openBoards: readonly string[];
  activeBoard: string | null;
  lastSeenVersion?: string;
}

export type WorkbenchWriteResult = "written" | "read_failed";

export interface FavoritesReadResult {
  favorites: string[];
  readFailed: boolean;
}

export type FavoritesUpdateResult =
  | { ok: true; favorites: string[] }
  | { ok: false; reason: "read" | "write"; favorites: string[]; error: unknown };

export interface WorkbenchUiStateStore {
  read(): Promise<UiStateReadResult>;
  write(preferences: WorkbenchPreferences): Promise<WorkbenchWriteResult>;
  remapDataRoot(fromRoot: string, toRoot: string): Promise<void>;
}

export interface FavoritesUiStateStore {
  read(): Promise<FavoritesReadResult>;
  write(favorites: readonly string[]): Promise<FavoritesUpdateResult>;
  toggle(modelId: string): Promise<FavoritesUpdateResult>;
  toggleMany(modelIds: readonly string[]): Promise<FavoritesUpdateResult>;
}

export interface LastSeenVersionReadResult {
  readonly lastSeenVersion?: string;
  readonly readFailed: boolean;
}

/** 更新切片独占的已读版本读写面：只改 last_seen_version，其余工作台与收藏字段原样保留。 */
export interface LastSeenVersionUiStateStore {
  readLastSeenVersion(): Promise<LastSeenVersionReadResult>;
  writeLastSeenVersion(version: string | undefined): Promise<WorkbenchWriteResult>;
}

export interface UiStateCoordinator {
  workbench: WorkbenchUiStateStore;
  favorites: FavoritesUiStateStore;
  lastSeenVersion: LastSeenVersionUiStateStore;
}

function withFavorites(state: UiState, favorites: readonly string[]): UiState {
  const next: UiState = { ...state };
  if (favorites.length > 0) next.favorite_models = [...favorites];
  else delete next.favorite_models;
  return next;
}

function withWorkbench(state: UiState, preferences: WorkbenchPreferences): UiState {
  const next: UiState = {
    ...state,
    open_boards: [...preferences.openBoards],
    active_board: preferences.activeBoard,
  };
  if (preferences.lastSeenVersion !== undefined) next.last_seen_version = preferences.lastSeenVersion;
  return next;
}

function withLastSeenVersion(state: UiState, version: string | undefined): UiState {
  const next: UiState = { ...state };
  if (version === undefined) delete next.last_seen_version;
  else next.last_seen_version = version;
  return next;
}

function toggleFavorites(current: readonly string[], modelIds: readonly string[]): string[] {
  let next = [...current];
  for (const id of modelIds) next = toggleFavoriteModel(next, id);
  return next;
}

function asError(error: unknown): Error {
  return error instanceof Error ? error : new Error(String(error));
}

class UiStateCoordinatorImpl implements UiStateCoordinator {
  readonly workbench: WorkbenchUiStateStore;
  readonly favorites: FavoritesUiStateStore;
  readonly lastSeenVersion: LastSeenVersionUiStateStore;
  private state: UiState = parseUiState(null);
  private loaded = false;
  private loadAttempted = false;
  private lastReadError: Error = new Error("读取界面偏好失败");
  private chain: Promise<unknown> = Promise.resolve();
  private readonly dataRootRemaps: { fromRoot: string; toRoot: string }[] = [];

  constructor(private readonly io: UiStateFileIo) {
    this.workbench = {
      read: () => this.enqueue(() => this.readWorkbench()),
      write: (preferences) => this.enqueue(() => this.writeWorkbench(preferences)),
      remapDataRoot: (fromRoot, toRoot) => this.enqueue(() => this.remapDataRoot(fromRoot, toRoot)),
    };
    this.favorites = {
      read: () => this.enqueue(() => this.readFavorites()),
      write: (favorites) => this.enqueue(() => this.writeFavorites(favorites)),
      toggle: (modelId) => this.enqueue(() => this.toggleFavorite(modelId)),
      toggleMany: (modelIds) => this.enqueue(() => this.toggleFavorites(modelIds)),
    };
    this.lastSeenVersion = {
      readLastSeenVersion: () => this.enqueue(() => this.readLastSeenVersion()),
      writeLastSeenVersion: (version) => this.enqueue(() => this.writeLastSeenVersion(version)),
    };
  }

  // 每次操作等上一次彻底结束（含失败）后再执行，避免两个异步写盘互相覆盖。
  private enqueue<T>(task: () => Promise<T>): Promise<T> {
    const result = this.chain.then(task, task);
    this.chain = result.then(() => undefined, () => undefined);
    return result;
  }

  // 初读失败后保持未装载；下一次读写会重新从磁盘装载，而不是拿默认空状态覆盖原文件。
  private async ensureLoaded(): Promise<boolean> {
    if (this.loaded) return true;
    this.loadAttempted = true;
    try {
      this.state = parseUiState(await this.io.readUiState());
      this.loaded = true;
      this.lastReadError = new Error("读取界面偏好失败");
      return true;
    } catch (error) {
      this.lastReadError = asError(error);
      return false;
    }
  }

  private async writeState(): Promise<void> {
    await this.io.writeUiState(serializeUiState(this.state));
  }

  private currentFavorites(): string[] {
    return normalizeFavoriteModels(this.state.favorite_models);
  }

  private copyState(): UiState {
    return parseUiState(serializeUiState(this.state));
  }

  private readFailure(): FavoritesUpdateResult {
    return { ok: false, reason: "read", favorites: this.currentFavorites(), error: this.lastReadError };
  }

  private async commitFavorites(next: readonly string[]): Promise<FavoritesUpdateResult> {
    this.state = withFavorites(this.state, normalizeFavoriteModels(next));
    try {
      await this.writeState();
    } catch (error) {
      return { ok: false, reason: "write", favorites: this.currentFavorites(), error };
    }
    return { ok: true, favorites: this.currentFavorites() };
  }

  private async readWorkbench(): Promise<UiStateReadResult> {
    const ok = await this.ensureLoaded();
    return { state: this.copyState(), readFailed: !ok };
  }

  private async writeWorkbench(preferences: WorkbenchPreferences): Promise<WorkbenchWriteResult> {
    if (!(await this.ensureLoaded())) return "read_failed";
    this.state = withWorkbench(this.state, this.remapWorkbenchPreferences(preferences));
    await this.writeState();
    return "written";
  }

  private async readLastSeenVersion(): Promise<LastSeenVersionReadResult> {
    // 启动读取刚失败时不要因更新切片的后台读取立刻二次打盘；工作台/收藏的显式恢复仍负责重读。
    if (!this.loaded && this.loadAttempted) return { readFailed: true };
    const ok = await this.ensureLoaded();
    const state = this.copyState();
    return { ...(state.last_seen_version !== undefined ? { lastSeenVersion: state.last_seen_version } : {}), readFailed: !ok };
  }

  private async writeLastSeenVersion(version: string | undefined): Promise<WorkbenchWriteResult> {
    if (!(await this.ensureLoaded())) return "read_failed";
    this.state = withLastSeenVersion(this.state, version);
    await this.writeState();
    return "written";
  }

  // 换根后页面重载前，旧会话仍可能提交旧根快照；按已发生的迁移链把路径换到当前根。
  private remapWorkbenchPreferences(preferences: WorkbenchPreferences): WorkbenchPreferences {
    let openBoards = [...preferences.openBoards];
    let activeBoard = preferences.activeBoard;
    for (const { fromRoot, toRoot } of this.dataRootRemaps) {
      openBoards = openBoards.map((path) => remapPath(path, fromRoot, toRoot));
      activeBoard = activeBoard ? remapPath(activeBoard, fromRoot, toRoot) : null;
    }
    return { ...preferences, openBoards, activeBoard };
  }

  private async remapDataRoot(fromRoot: string, toRoot: string): Promise<void> {
    if (!(await this.ensureLoaded())) throw this.lastReadError;
    this.dataRootRemaps.push({ fromRoot, toRoot });
    this.state = remapUiState(this.state, fromRoot, toRoot);
    await this.writeState();
  }

  private async readFavorites(): Promise<FavoritesReadResult> {
    const ok = await this.ensureLoaded();
    return { favorites: this.currentFavorites(), readFailed: !ok };
  }

  private async writeFavorites(next: readonly string[]): Promise<FavoritesUpdateResult> {
    if (!(await this.ensureLoaded())) return this.readFailure();
    return this.commitFavorites(next);
  }

  private async toggleFavorite(modelId: string): Promise<FavoritesUpdateResult> {
    if (!(await this.ensureLoaded())) return this.readFailure();
    return this.commitFavorites(toggleFavoriteModel(this.currentFavorites(), modelId));
  }

  private async toggleFavorites(modelIds: readonly string[]): Promise<FavoritesUpdateResult> {
    if (!(await this.ensureLoaded())) return this.readFailure();
    return this.commitFavorites(toggleFavorites(this.currentFavorites(), modelIds));
  }
}

export function createUiStateCoordinator(io: UiStateFileIo): UiStateCoordinator {
  return new UiStateCoordinatorImpl(io);
}
