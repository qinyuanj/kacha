// 更新切片的 lastSeenVersion 内存同形适配器：与生产界面状态协调器共享读写与失败契约。
import type { UpdatePreferencesPort } from "../ports";
import type { UpdatePreferencesHarness } from "./updatePreferencesContract";

export interface FakeUpdatePreferencesState {
  lastSeenVersion?: string;
  readFailed: boolean;
  writeFails: boolean;
  writes: (string | undefined)[];
  reads: number;
}

export interface FakeUpdatePreferencesHarness extends UpdatePreferencesHarness {
  readonly port: UpdatePreferencesPort;
  readonly preferenceState: FakeUpdatePreferencesState;
}

function parseDocument(text: string | null): Record<string, unknown> {
  if (text === null) return { open_boards: [], active_board: null };
  try {
    const value: unknown = JSON.parse(text);
    if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
  } catch {
    // 与界面状态解析一致：损坏内容按默认值初始化。
  }
  return { open_boards: [], active_board: null };
}

function serializeDocument(document: Record<string, unknown>): string {
  return `${JSON.stringify(document, null, 2)}\n`;
}

export function createFakeUpdatePreferencesHarness(initialUiState: string | null = null): FakeUpdatePreferencesHarness {
  let disk = initialUiState;
  let document = parseDocument(initialUiState);
  let loaded = false;
  let loadAttempted = false;
  let readError: unknown = null;
  let writeError: unknown = null;
  const preferenceState: FakeUpdatePreferencesState = {
    lastSeenVersion: typeof document.last_seen_version === "string" ? document.last_seen_version : undefined,
    readFailed: false,
    writeFails: false,
    writes: [],
    reads: 0,
  };
  const syncState = (): void => {
    preferenceState.lastSeenVersion = typeof document.last_seen_version === "string" ? document.last_seen_version : undefined;
  };
  const ensureLoaded = async (): Promise<boolean> => {
    if (loaded) return true;
    loadAttempted = true;
    if (readError !== null) {
      preferenceState.readFailed = true;
      return false;
    }
    document = parseDocument(disk);
    loaded = true;
    preferenceState.readFailed = false;
    syncState();
    return true;
  };
  const port: UpdatePreferencesPort = {
    readLastSeenVersion: async () => {
      preferenceState.reads += 1;
      if (!loaded && loadAttempted) return { readFailed: true };
      const ok = await ensureLoaded();
      if (!ok) return { readFailed: true };
      const version = document.last_seen_version;
      return { ...(typeof version === "string" ? { lastSeenVersion: version } : {}), readFailed: false };
    },
    writeLastSeenVersion: async (version) => {
      preferenceState.writes.push(version);
      if (!(await ensureLoaded())) return "read_failed";
      document = { ...document };
      if (version === undefined) delete document.last_seen_version;
      else document.last_seen_version = version;
      syncState();
      if (writeError !== null) {
        preferenceState.writeFails = true;
        throw writeError;
      }
      disk = serializeDocument(document);
      return "written";
    },
  };
  return {
    port,
    preferenceState,
    disk: () => disk,
    failRead: (error) => { readError = error; },
    recoverRead: () => { readError = null; },
    failWrite: (error) => { writeError = error; preferenceState.writeFails = true; },
    recoverWrite: () => { writeError = null; preferenceState.writeFails = false; },
    recoverLoaded: async () => {
      if (!(await ensureLoaded())) throw readError instanceof Error ? readError : new Error("界面偏好读取失败");
    },
  };
}
