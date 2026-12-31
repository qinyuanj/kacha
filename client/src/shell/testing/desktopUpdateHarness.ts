// 桌面更新适配器的测试夹具：只模拟桥接边界，生产适配逻辑本身不被替身重写。
import { desktopUpdateShellPort } from "../desktopUpdate";
import type { DesktopFeedbackBridge, DesktopUpdateBridge, DesktopUpdateStatus } from "../desktop";
import type { UpdateShellPort } from "../../slices/update/ports";
import { emptySnapshot, type UpdateSnapshot } from "../../slices/update/update";
import type { UpdatePortHarness } from "../../slices/update/testing/fakeUpdatePort";

function rawStatus(snapshot: UpdateSnapshot): DesktopUpdateStatus {
  return {
    phase: snapshot.phase, current: snapshot.current, version: snapshot.version, notes: snapshot.notes,
    page_url: snapshot.page_url, downloaded: snapshot.downloaded, total: snapshot.total,
    verified: snapshot.verified, installable: snapshot.installable, error: snapshot.error, checked_at: snapshot.checked_at,
  };
}

export function createDesktopUpdateHarness(options: { enabled?: boolean } = {}): UpdatePortHarness {
  const enabled = options.enabled ?? true;
  let snapshot = emptySnapshot();
  const statusQueue: (UpdateSnapshot | Error)[] = [];
  const checkQueue: (Error | undefined)[] = [];
  const installQueue: (Error | undefined)[] = [];
  const contributorQueue: (string[] | Error)[] = [];
  const opened: string[] = [];
  const counts = { status: 0, check: 0, install: 0, contributors: 0 };
  const update: DesktopUpdateBridge = {
    status: async () => {
      counts.status += 1;
      const outcome = statusQueue.shift();
      if (outcome instanceof Error) throw outcome;
      if (outcome) snapshot = outcome;
      return rawStatus(snapshot);
    },
    check: async () => {
      counts.check += 1;
      const error = checkQueue.shift();
      if (error) throw error;
    },
    install: async () => {
      counts.install += 1;
      const error = installQueue.shift();
      if (error) throw error;
    },
  };
  const feedback = {
    contributors: async () => {
      counts.contributors += 1;
      const outcome = contributorQueue.shift();
      if (outcome instanceof Error) throw outcome;
      return outcome ?? [];
    },
  } as unknown as DesktopFeedbackBridge;
  const port: UpdateShellPort = desktopUpdateShellPort({
    update,
    updateEnabled: enabled,
    feedback,
    feedbackEnabled: true,
    openExternal: (url) => { opened.push(url); },
  });
  return {
    port,
    setSnapshot: (next) => { snapshot = next; },
    queueStatus: (outcome) => { statusQueue.push(outcome); },
    queueCheck: (error) => { checkQueue.push(error); },
    queueInstall: (error) => { installQueue.push(error); },
    queueContributors: (outcome) => { contributorQueue.push(outcome); },
    openExternalLog: () => opened,
    calls: () => ({ ...counts }),
  };
}
