// 桌面生产适配器：把反馈桥与诊断桥收成反馈切片的窄端口；内存同形适配器与共享参数化契约见 slices/feedback/testing。
import {
  cleanContributors, degradedFeedbackList, degradedFeedbackThread, diagnosticsOutcomeOf, diagnosticsPackOutcomeOf,
  normalizeMineOutcome, normalizeThreadOutcome, unavailableFeedbackList, unavailableFeedbackSend, unavailableFeedbackThread,
} from "../slices/feedback/outcomes";
import type {
  FeedbackDiagnosticsPort, FeedbackListOutcome, FeedbackPort, FeedbackThreadOutcome,
} from "../slices/feedback/ports";
import type { DesktopDiagnosticsBridge, DesktopFeedbackBridge } from "./desktop";

export async function readFeedbackContributors(bridge: Pick<DesktopFeedbackBridge, "contributors">): Promise<string[]> {
  try {
    return cleanContributors(await bridge.contributors());
  } catch {
    return [];
  }
}

async function readFeedbackList(bridge: DesktopFeedbackBridge, force: boolean): Promise<FeedbackListOutcome> {
  try { return normalizeMineOutcome(await bridge.listMine(force)); } catch { return degradedFeedbackList(); }
}

async function readFeedbackThread(bridge: DesktopFeedbackBridge, number: number): Promise<FeedbackThreadOutcome> {
  try { return normalizeThreadOutcome(number, await bridge.thread(number)); } catch { return degradedFeedbackThread(number); }
}

export function desktopFeedbackPort(bridge: DesktopFeedbackBridge, enabled: boolean): FeedbackPort {
  return {
    send: enabled ? (spec) => bridge.send(spec) : async () => unavailableFeedbackSend(),
    authStatus: () => bridge.authStatus(),
    authStart: () => bridge.authStart(),
    authReset: () => bridge.authReset(),
    contributors: enabled ? () => readFeedbackContributors(bridge) : async () => [],
    listMine: enabled ? (options) => readFeedbackList(bridge, options?.force === true) : async () => unavailableFeedbackList(),
    thread: enabled ? (number) => readFeedbackThread(bridge, number) : async (number) => unavailableFeedbackThread(number),
    markRead: enabled ? (spec) => bridge.markRead(spec) : async () => undefined,
  };
}

export function desktopFeedbackDiagnosticsPort(bridge: DesktopDiagnosticsBridge): FeedbackDiagnosticsPort {
  return {
    exportDiagnostics: () => bridge.export().then(diagnosticsOutcomeOf),
    diagnosticsPack: async () => diagnosticsPackOutcomeOf(await bridge.pack()),
  };
}
