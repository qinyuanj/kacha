// 桌面反馈与诊断窄端口契约夹具：只替换桥接边界，被测的 desktopFeedbackPort / desktopFeedbackDiagnosticsPort 保持生产实现。
import { desktopFeedbackDiagnosticsPort, desktopFeedbackPort } from "../desktopFeedback";
import type {
  DiagnosticsOutcome, DiagnosticsPackOutcome, FeedbackAuthStart, FeedbackAuthStatus, FeedbackListOutcome,
  FeedbackOutcome, FeedbackReadSpec, FeedbackSpec, FeedbackThreadOutcome,
} from "../../slices/feedback/ports";
import { markListRead } from "../../slices/feedback/testing/fakeFeedbackPort";
import { FEEDBACK_LIST, FEEDBACK_SUCCESS, FEEDBACK_THREAD } from "../../slices/feedback/testing/feedbackPortContract";
import type { DiagnosticsContractHarness, FeedbackContractHarness } from "../../slices/feedback/testing/feedbackPortContract";
import type { DesktopDiagnosticsBridge, DesktopFeedbackBridge } from "../desktop";

function exportRawOf(outcome: DiagnosticsOutcome) {
  if (outcome.kind === "saved") return { ok: true, kind: "saved", message: "", bytes: outcome.bytes };
  if (outcome.kind === "cancelled") return { ok: false, kind: "cancelled", message: "", bytes: 0 };
  return { ok: false, kind: "failed", message: outcome.message, bytes: 0 };
}

function packRawOf(outcome: DiagnosticsPackOutcome) {
  if (outcome.kind === "saved") return { ok: true, kind: "saved", message: "", name: outcome.name, data: outcome.data, bytes: 0 };
  return { ok: false, kind: "failed", message: outcome.message, name: "", data: "", bytes: 0 };
}

export function createDesktopFeedbackHarness(options: { enabled: boolean }): FeedbackContractHarness {
  let sendOutcome: FeedbackOutcome = FEEDBACK_SUCCESS;
  const sent: FeedbackSpec[] = [];
  let status: FeedbackAuthStatus = { authorized: true, pending: false, message: "已授权" };
  let start: FeedbackAuthStart = { ok: true, url: "", message: "" };
  let resetHandler: () => Promise<void> = async () => undefined;
  let contributorsSource: () => Promise<unknown> = async () => [];
  let contributorsCalls = 0;
  let listOutcome: FeedbackListOutcome = { ...FEEDBACK_LIST };
  let listError: Error | undefined;
  let listCalls = 0;
  let lastForce: boolean | undefined;
  let threadOutcome: FeedbackThreadOutcome = FEEDBACK_THREAD;
  let threadError: Error | undefined;
  let threadCalls = 0;
  let lastMarkRead: FeedbackReadSpec | undefined;

  const bridge: DesktopFeedbackBridge = {
    send: async (spec) => { sent.push(spec); return sendOutcome; },
    authStatus: async () => status,
    authStart: async () => start,
    authReset: () => resetHandler(),
    contributors: async () => { contributorsCalls += 1; return contributorsSource() as Promise<string[]>; },
    listMine: async (force) => { listCalls += 1; lastForce = force; if (listError) throw listError; return listOutcome; },
    thread: async () => { threadCalls += 1; if (threadError) throw threadError; return threadOutcome; },
    markRead: async (spec) => { lastMarkRead = spec; listOutcome = markListRead(listOutcome, spec); },
  };
  return {
    feedback: desktopFeedbackPort(bridge, options.enabled),
    sentSpecs: () => sent,
    lastListForce: () => lastForce,
    lastMarkRead: () => lastMarkRead,
    listCallCount: () => listCalls,
    threadCallCount: () => threadCalls,
    contributorsSourceCalls: () => contributorsCalls,
    setAuthStatus: (next) => { status = next; },
    setAuthStart: (next) => { start = next; },
    setAuthReset: (handler) => { resetHandler = handler; },
    setSendOutcome: (next) => { sendOutcome = next; },
    setContributorsSource: (source) => { contributorsSource = source; },
    setListOutcome: (next) => { listOutcome = next; listError = undefined; },
    failListSource: (error) => { listError = error; },
    setThreadOutcome: (next) => { threadOutcome = next; threadError = undefined; },
    failThreadSource: (error) => { threadError = error; },
  };
}

export function createDesktopDiagnosticsHarness(): DiagnosticsContractHarness {
  let exportRaw = exportRawOf({ kind: "saved", bytes: 0 });
  let packRaw = packRawOf({ kind: "saved", name: "diagnostics.zip", contentType: "application/zip", data: "UEsDBA==" });
  let exportError: Error | undefined;
  let packError: Error | undefined;
  const bridge: DesktopDiagnosticsBridge = {
    log: () => undefined,
    export: async () => { if (exportError) throw exportError; return exportRaw; },
    pack: async () => { if (packError) throw packError; return packRaw; },
  };
  return {
    diagnostics: desktopFeedbackDiagnosticsPort(bridge),
    setExportOutcome: (outcome) => { exportRaw = exportRawOf(outcome); exportError = undefined; },
    setExportError: (error) => { exportError = error; },
    setPackOutcome: (outcome) => { packRaw = packRawOf(outcome); packError = undefined; },
    setPackError: (error) => { packError = error; },
  };
}
