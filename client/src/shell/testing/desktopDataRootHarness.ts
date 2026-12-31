// 桌面数据根适配器的测试夹具：只模拟桥接边界，生产适配逻辑 desktopDataRootStore 本身不被替身重写。
import type { DesktopDataRootBridge, DesktopDataRootOutcome } from "../desktop";
import { desktopDataRootStore } from "../desktopStores";
import type { DataRootMoveResult, DataRootStatus } from "../../slices/dataRoot/ports";
import type { DataRootPortHarness } from "../../slices/dataRoot/testing/fakeDataRootStore";

type MoveQueueOutcome =
  | { kind: "result"; result: DataRootMoveResult }
  | { kind: "failure"; failureKind: string; message: string }
  | { kind: "error"; error: Error };

function cloneStatus(status: DataRootStatus): DataRootStatus {
  return { ...status };
}

export function createDesktopDataRootHarness(options: { status?: Partial<DataRootStatus> } = {}): DataRootPortHarness {
  let status: DataRootStatus = { root: "/~", moving: false, done: 0, total: 0, ...options.status };
  const statusQueue: (DataRootStatus | Error)[] = [];
  const pickQueue: (string | Error)[] = [];
  const moveQueue: MoveQueueOutcome[] = [];
  const counts = { status: 0, pick: 0, move: 0 };
  const targets: string[] = [];

  const bridge: DesktopDataRootBridge = {
    status: async () => {
      counts.status += 1;
      const outcome = statusQueue.shift();
      if (outcome instanceof Error) throw outcome;
      if (outcome) status = cloneStatus(outcome);
      return cloneStatus(status);
    },
    pick: async () => {
      counts.pick += 1;
      const outcome = pickQueue.shift();
      if (outcome instanceof Error) throw outcome;
      return outcome ?? "";
    },
    move: async (target): Promise<DesktopDataRootOutcome> => {
      counts.move += 1;
      targets.push(target);
      const outcome = moveQueue.shift();
      if (!outcome) {
        status = { ...status, root: target };
        return { ok: true, kind: "", message: "", root: target, files: 0, bytes: 0 };
      }
      if (outcome.kind === "error") throw outcome.error;
      if (outcome.kind === "failure") return { ok: false, kind: outcome.failureKind, message: outcome.message, root: "", files: 0, bytes: 0 };
      status = { ...status, root: outcome.result.root };
      return { ok: true, kind: "", message: "", ...outcome.result };
    },
  };

  return {
    port: desktopDataRootStore(bridge),
    setStatus: (next) => { status = { ...status, ...next }; },
    queueStatus: (outcome) => { statusQueue.push(outcome); },
    queuePick: (outcome) => { pickQueue.push(outcome); },
    queueMove: (outcome) => {
      moveQueue.push(outcome instanceof Error ? { kind: "error", error: outcome } : { kind: "result", result: outcome });
    },
    queueMoveFailure: (kind, message) => { moveQueue.push({ kind: "failure", failureKind: kind, message }); },
    calls: () => ({ ...counts }),
    moveTargets: () => [...targets],
  };
}
