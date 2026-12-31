// 同一套 UpdatePreferencesPort 共享契约分别驱动生产界面状态协调器与更新切片内存同形适配器。
import { createFakeUpdatePreferencesHarness } from "../../slices/update/testing/fakeUpdatePreferences";
import { updatePreferencesContract, type UpdatePreferencesHarness } from "../../slices/update/testing/updatePreferencesContract";
import { createUiStateCoordinator } from "../uiStateCoordinator";

function createCoordinatorHarness(initialUiState: string | null): UpdatePreferencesHarness {
  let disk = initialUiState;
  let readError: unknown = null;
  let writeError: unknown = null;
  const coordinator = createUiStateCoordinator({
    readUiState: async () => {
      if (readError !== null) throw readError;
      return disk;
    },
    writeUiState: async (text) => {
      if (writeError !== null) throw writeError;
      disk = text;
    },
  });
  return {
    port: coordinator.lastSeenVersion,
    disk: () => disk,
    failRead: (error) => { readError = error; },
    recoverRead: () => { readError = null; },
    failWrite: (error) => { writeError = error; },
    recoverWrite: () => { writeError = null; },
    recoverLoaded: async () => {
      const result = await coordinator.workbench.read();
      if (result.readFailed) throw new Error("恢复装载失败");
    },
  };
}

updatePreferencesContract("生产界面状态协调器", createCoordinatorHarness);
updatePreferencesContract("内存同形适配器", (initialUiState) => createFakeUpdatePreferencesHarness(initialUiState));
