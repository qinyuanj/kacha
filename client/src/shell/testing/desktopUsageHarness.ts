// 桌面用量适配器的测试夹具：只模拟桥接边界，生产适配逻辑 desktopUsageStore 本身不被替身重写。
import { desktopUsageStore } from "../desktopStores";
import type { DesktopCleanupResult, DesktopUsage, DesktopUsageBridge, DesktopUsageOutcome } from "../desktop";
import type { CleanupResult, RecycleEntry, Usage, UsageCandidate } from "../../slices/usage/ports";
import { unreadableCleanupMessage, type UsagePortHarness } from "../../slices/usage/testing/fakeUsagePort";

const EMPTY_USAGE: Usage = {
  total_bytes: 0, boards_bytes: 0, meta_bytes: 0, last_access: 0, by_date: [],
  unreferenced: null, unreadable_board: null, limit_bytes: null, limit_level: null,
};

function cloneUsage(usage: Usage): Usage {
  return {
    ...usage,
    by_date: usage.by_date.map((d) => ({ ...d })),
    unreferenced: usage.unreferenced ? usage.unreferenced.map((d) => ({ ...d })) : usage.unreferenced,
  };
}

function rawUsageOf(usage: Usage): DesktopUsage {
  return { ...cloneUsage(usage), limit_level: usage.limit_level ?? "" };
}

export function createDesktopUsageHarness(options: { usage?: Partial<Usage>; recycle?: RecycleEntry[] } = {}): UsagePortHarness {
  let currentUsage = cloneUsage({ ...EMPTY_USAGE, ...options.usage });
  let currentRecycle = (options.recycle ?? []).map((entry) => ({ ...entry }));
  const usageQueue: (Usage | Error | Promise<Usage>)[] = [];
  const cleanupQueue: (CleanupResult | Error)[] = [];
  const recycleQueue: (RecycleEntry[] | Error)[] = [];
  const setLimitQueue: (Error | undefined)[] = [];
  const restoreQueue: (Error | undefined)[] = [];
  const purgeQueue: (Error | undefined)[] = [];
  const counts = { usage: 0, cleanup: 0, setLimit: 0, recycle: 0, restore: 0, purge: 0 };
  const cleanupHistory: string[][] = [];
  const limitHistory: number[] = [];
  const okOutcome: DesktopUsageOutcome = { ok: true, kind: "", message: "" };

  const bridge: DesktopUsageBridge = {
    usage: async (): Promise<DesktopUsage> => {
      counts.usage += 1;
      const outcome = usageQueue.shift();
      if (outcome instanceof Error) throw outcome;
      if (outcome) return rawUsageOf(await outcome);
      return rawUsageOf(currentUsage);
    },
    cleanup: async (dirs): Promise<DesktopCleanupResult> => {
      counts.cleanup += 1;
      cleanupHistory.push([...dirs]);
      const outcome = cleanupQueue.shift();
      if (outcome instanceof Error) throw outcome;
      if (outcome) return outcome;
      const unreadableBoard = currentUsage.unreadable_board;
      if (unreadableBoard) {
        return { ok: false, kind: "invalid", message: unreadableCleanupMessage(unreadableBoard), moved: [], skipped: [], failed: [] };
      }
      const candidates = currentUsage.unreferenced ?? [];
      const moved: UsageCandidate[] = [];
      const skipped: string[] = [];
      const movedDirs = new Set<string>();
      for (const dir of dirs) {
        const found = candidates.find((candidate) => candidate.dir === dir);
        if (found) { moved.push({ ...found }); movedDirs.add(dir); }
        else skipped.push(dir);
      }
      if (currentUsage.unreferenced) {
        currentUsage = cloneUsage({ ...currentUsage, unreferenced: candidates.filter((candidate) => !movedDirs.has(candidate.dir)) });
      }
      return { ok: true, kind: "cleaned", message: "", moved, skipped, failed: [] };
    },
    setLimit: async (bytes): Promise<DesktopUsageOutcome> => {
      counts.setLimit += 1;
      limitHistory.push(bytes);
      const error = setLimitQueue.shift();
      if (error) throw error;
      currentUsage = cloneUsage({ ...currentUsage, limit_bytes: bytes });
      return okOutcome;
    },
    recycle: async (): Promise<RecycleEntry[]> => {
      counts.recycle += 1;
      const outcome = recycleQueue.shift();
      if (outcome instanceof Error) throw outcome;
      if (outcome) return outcome.map((entry) => ({ ...entry }));
      return currentRecycle.map((entry) => ({ ...entry }));
    },
    restore: async (id): Promise<DesktopUsageOutcome> => {
      counts.restore += 1;
      const error = restoreQueue.shift();
      if (error) throw error;
      const entry = currentRecycle.find((candidate) => candidate.id === id);
      if (!entry) throw new Error("回收区条目不存在");
      if (entry.expired) throw new Error("回收区条目已期满");
      currentRecycle = currentRecycle.filter((candidate) => candidate.id !== id);
      return okOutcome;
    },
    purgeExpired: async (): Promise<DesktopUsageOutcome> => {
      counts.purge += 1;
      const error = purgeQueue.shift();
      if (error) throw error;
      currentRecycle = currentRecycle.filter((candidate) => !candidate.expired);
      return okOutcome;
    },
  };

  return {
    port: desktopUsageStore(bridge),
    setUsage: (next) => { currentUsage = cloneUsage({ ...currentUsage, ...next }); },
    setRecycle: (entries) => { currentRecycle = entries.map((entry) => ({ ...entry })); },
    queueUsage: (outcome) => { usageQueue.push(outcome); },
    queueCleanup: (outcome) => { cleanupQueue.push(outcome); },
    queueRecycle: (outcome) => { recycleQueue.push(outcome); },
    queueSetLimit: (error) => { setLimitQueue.push(error); },
    queueRestore: (error) => { restoreQueue.push(error); },
    queuePurge: (error) => { purgeQueue.push(error); },
    calls: () => ({ ...counts }),
    cleanupDirs: () => cleanupHistory.map((dirs) => dirs.join(",")),
    limitValues: () => [...limitHistory],
  };
}
