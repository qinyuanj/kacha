// 桌面生产适配器：把 MyGo 更新桥与反馈贡献者 RPC 收成更新切片的窄端口。
// 与 slices/update/testing 的内存适配器共享同一套端口契约测试。
import { emptySnapshot, type UpdatePhase, type UpdateSnapshot } from "../slices/update/update";
import type { UpdateContributorsPort, UpdateLocalPort, UpdateShellPort } from "../slices/update/ports";
import type { DesktopFeedbackBridge, DesktopUpdateBridge } from "./desktop";
import { PortError } from "./port";
import { localRun } from "./desktopStores";

const UPDATE_PHASES = new Set<UpdatePhase>(["disabled", "idle", "checking", "up_to_date", "available", "downloading", "ready", "installing", "error"]);

export function updateSnapshotOf(raw: Awaited<ReturnType<DesktopUpdateBridge["status"]>>): UpdateSnapshot {
  return {
    ...emptySnapshot(),
    phase: UPDATE_PHASES.has(raw.phase as UpdatePhase) ? (raw.phase as UpdatePhase) : "error",
    current: raw.current ?? "", version: raw.version ?? "", notes: raw.notes ?? "", page_url: raw.page_url ?? "",
    downloaded: raw.downloaded ?? 0, total: raw.total ?? 0,
    verified: raw.verified === true, installable: raw.installable === true,
    error: raw.error ?? "", checked_at: raw.checked_at ?? "",
  };
}

function unavailableLocalPort(openExternal: (url: string) => void): UpdateLocalPort {
  const reject = async (): Promise<never> => {
    throw new PortError({ kind: "unavailable", code: "unavailable", message: "桌面客户端：自动更新尚不可用", status: 0 });
  };
  return { enabled: false, status: reject, check: reject, install: reject, openExternal };
}

export function desktopUpdateLocalPort(update: DesktopUpdateBridge, openExternal: (url: string) => void): UpdateLocalPort {
  return {
    enabled: true,
    status: () => localRun(async () => updateSnapshotOf(await update.status())),
    check: () => localRun(() => update.check()),
    install: () => localRun(() => update.install()),
    openExternal,
  };
}

async function readContributors(bridge: DesktopFeedbackBridge): Promise<string[]> {
  try {
    const names = await bridge.contributors();
    return Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [];
  } catch {
    return [];
  }
}

export function desktopContributorsPort(bridge: DesktopFeedbackBridge, enabled: boolean): UpdateContributorsPort {
  return { contributors: enabled ? () => readContributors(bridge) : async () => [] };
}

export function desktopUpdateShellPort(input: {
  readonly update: DesktopUpdateBridge | undefined;
  readonly updateEnabled: boolean;
  readonly feedback: DesktopFeedbackBridge;
  readonly feedbackEnabled: boolean;
  readonly openExternal: (url: string) => void;
}): UpdateShellPort {
  const local = input.updateEnabled && input.update
    ? desktopUpdateLocalPort(input.update, input.openExternal)
    : unavailableLocalPort(input.openExternal);
  return { local, contributors: desktopContributorsPort(input.feedback, input.feedbackEnabled) };
}
