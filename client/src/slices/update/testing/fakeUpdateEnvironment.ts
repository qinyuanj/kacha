// 更新切片的无头测试环境：同形端口 + 可控已读版本与工作台事实，供控制器与组件测试共用。
import type { LastSeenVersionRead, UpdatePorts, UpdatePreferencesPort, UpdateWorkbenchFacts, UpdateWorkbenchPort } from "../ports";
import { createFakeUpdateShellPort, type FakeUpdateOptions, type UpdatePortHarness } from "./fakeUpdatePort";

export interface FakeUpdateEnvironment {
  readonly host: UpdatePortHarness;
  readonly preferences: UpdatePreferencesPort;
  readonly workbench: UpdateWorkbenchPort;
  readonly ports: UpdatePorts;
  readonly factState: UpdateWorkbenchFacts;
  readonly preferenceState: { lastSeenVersion?: string; readFailed: boolean; writeFails: boolean; writes: (string | undefined)[]; reads: number };
  readonly observation: { guards: ((() => void) | null)[]; saveBoards: number; saveUi: number };
  setFacts(patch: Partial<UpdateWorkbenchFacts>): void;
  failSaveBoards(error: Error): void;
  failSaveUi(error: Error): void;
  openExternalLog(): readonly string[];
}

export function createFakeUpdateEnvironment(options: FakeUpdateOptions & { lastSeenVersion?: string; readFailed?: boolean } = {}): FakeUpdateEnvironment {
  const host = createFakeUpdateShellPort(options);
  const preferenceState = {
    lastSeenVersion: options.lastSeenVersion,
    readFailed: options.readFailed ?? false,
    writeFails: false,
    writes: [] as (string | undefined)[],
    reads: 0,
  };
  const preferences: UpdatePreferencesPort = {
    readLastSeenVersion: async (): Promise<LastSeenVersionRead> => {
      preferenceState.reads += 1;
      return { ...(preferenceState.lastSeenVersion !== undefined ? { lastSeenVersion: preferenceState.lastSeenVersion } : {}), readFailed: preferenceState.readFailed };
    },
    writeLastSeenVersion: async (version) => {
      preferenceState.writes.push(version);
      if (preferenceState.writeFails) return "read_failed";
      preferenceState.lastSeenVersion = version;
      return "written";
    },
  };
  const factState: UpdateWorkbenchFacts = {
    version: "1.9.18",
    metadataReady: true,
    ready: true,
    boardsReady: true,
    settingsLoaded: true,
    pendingTasks: 0,
    unsavedChanges: false,
  };
  const observation = { guards: [] as ((() => void) | null)[], saveBoards: 0, saveUi: 0 };
  let failBoards: Error | null = null;
  let failUi: Error | null = null;
  const workbench: UpdateWorkbenchPort = {
    facts: () => factState,
    setSubmissionGuard: (guard) => { observation.guards.push(guard); },
    saveBoards: async () => {
      observation.saveBoards += 1;
      if (failBoards) { const error = failBoards; failBoards = null; throw error; }
    },
    saveUi: async () => {
      observation.saveUi += 1;
      if (failUi) { const error = failUi; failUi = null; throw error; }
    },
  };
  return {
    host, preferences, workbench, factState, preferenceState, observation,
    ports: { local: host.port.local, contributors: host.port.contributors, preferences, workbench },
    setFacts: (patch) => { Object.assign(factState, patch); },
    failSaveBoards: (error) => { failBoards = error; },
    failSaveUi: (error) => { failUi = error; },
    openExternalLog: () => host.openExternalLog(),
  };
}
