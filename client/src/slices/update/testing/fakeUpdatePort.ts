// 更新切片的内存同形端口替身：与本机桌面适配器共享契约，不拼装整棵 ShellPort。
import { PortError } from "../../../shell/port";
import { emptySnapshot, type UpdateSnapshot } from "../update";
import type { UpdateShellPort } from "../ports";

export interface FakeUpdateOptions {
  readonly enabled?: boolean;
  readonly snapshot?: UpdateSnapshot;
  readonly openExternal?: (url: string) => void;
  readonly contributors?: string[] | (() => Promise<string[]> | string[]);
}

export interface UpdatePortHarness {
  readonly port: UpdateShellPort;
  setSnapshot(snapshot: UpdateSnapshot): void;
  queueStatus(outcome: UpdateSnapshot | Error): void;
  queueCheck(error?: Error): void;
  queueInstall(error?: Error): void;
  queueContributors(outcome: string[] | Error): void;
  openExternalLog(): readonly string[];
  calls(): { status: number; check: number; install: number; contributors: number };
}

function unavailable(): never {
  throw new PortError({ kind: "unavailable", code: "unavailable", message: "桌面客户端：自动更新尚不可用", status: 0 });
}

export function createFakeUpdateShellPort(options: FakeUpdateOptions = {}): UpdatePortHarness {
  const enabled = options.enabled ?? true;
  let snapshot = options.snapshot ?? emptySnapshot();
  const statusQueue: (UpdateSnapshot | Error)[] = [];
  const checkQueue: (Error | undefined)[] = [];
  const installQueue: (Error | undefined)[] = [];
  const contributorsQueue: (string[] | Error)[] = [];
  const opened: string[] = [];
  const counts = { status: 0, check: 0, install: 0, contributors: 0 };
  const contributorSource = options.contributors;
  const openExternal = (url: string): void => {
    opened.push(url);
    options.openExternal?.(url);
  };
  const port: UpdateShellPort = {
    local: {
      enabled,
      status: async () => {
        counts.status += 1;
        if (!enabled) return unavailable();
        const outcome = statusQueue.shift();
        if (outcome instanceof Error) throw outcome;
        if (outcome) snapshot = outcome;
        return snapshot;
      },
      check: async () => {
        counts.check += 1;
        if (!enabled) return unavailable();
        const error = checkQueue.shift();
        if (error) throw error;
      },
      install: async () => {
        counts.install += 1;
        if (!enabled) return unavailable();
        const error = installQueue.shift();
        if (error) throw error;
      },
      openExternal,
    },
    contributors: {
      contributors: async () => {
        counts.contributors += 1;
        const outcome = contributorsQueue.shift();
        if (outcome instanceof Error) return [];
        if (outcome) return [...outcome];
        try {
          const names = typeof contributorSource === "function" ? await contributorSource() : contributorSource ?? [];
          return Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [];
        } catch {
          return [];
        }
      },
    },
  };
  return {
    port,
    setSnapshot: (next) => { snapshot = next; },
    queueStatus: (outcome) => { statusQueue.push(outcome); },
    queueCheck: (error) => { checkQueue.push(error); },
    queueInstall: (error) => { installQueue.push(error); },
    queueContributors: (outcome) => { contributorsQueue.push(outcome); },
    openExternalLog: () => opened,
    calls: () => ({ ...counts }),
  };
}
