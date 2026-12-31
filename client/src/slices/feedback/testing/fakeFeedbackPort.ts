// 反馈与诊断切片的同形内存端口替身：独立于单体 fakePort 模拟反馈状态与回执已读游标，供控制器、视图与双端契约使用。
import {
  cleanContributors, degradedFeedbackList, degradedFeedbackThread, unavailableFeedbackList, unavailableFeedbackSend, unavailableFeedbackThread,
} from "../outcomes";
import type {
  DiagnosticsOutcome, DiagnosticsPackOutcome, FeedbackAuthStart, FeedbackAuthStatus, FeedbackDiagnosticsPort,
  FeedbackListOutcome, FeedbackOutcome, FeedbackPort, FeedbackReadSpec, FeedbackSpec, FeedbackThreadOutcome,
} from "../ports";
import type { DiagnosticsContractHarness, FeedbackContractHarness } from "./feedbackPortContract";
import { FEEDBACK_SUCCESS } from "./feedbackPortContract";

const DEFAULT_LIST: FeedbackListOutcome = {
  ok: true, kind: "ok", message: "", identity_ready: true, from_cache: false, degraded: false,
  items: [], unread_count: 0, needs_info_count: 0,
};

export function markListRead(list: FeedbackListOutcome, spec: FeedbackReadSpec): FeedbackListOutcome {
  const items = list.items.map((item) => item.number === spec.number ? { ...item, unread: false } : item);
  return {
    ...list, items,
    unread_count: items.filter((item) => item.unread).length,
    needs_info_count: items.filter((item) => item.unread && item.status === "needs_info").length,
  };
}

export interface FakeFeedbackPortOptions {
  readonly enabled?: boolean;
  readonly outcome?: FeedbackOutcome;
  readonly send?: (spec: FeedbackSpec) => Promise<FeedbackOutcome> | FeedbackOutcome;
  readonly authStatus?: FeedbackAuthStatus | (() => Promise<FeedbackAuthStatus>);
  readonly authStart?: FeedbackAuthStart;
  readonly authReset?: () => Promise<void> | void;
  readonly contributors?: readonly string[];
  readonly list?: FeedbackListOutcome | ((force?: boolean) => Promise<FeedbackListOutcome> | FeedbackListOutcome);
  readonly thread?: FeedbackThreadOutcome | ((number: number) => Promise<FeedbackThreadOutcome> | FeedbackThreadOutcome);
  readonly markRead?: (spec: FeedbackReadSpec) => Promise<void> | void;
}

type ListSource = NonNullable<FakeFeedbackPortOptions["list"]>;

function defaultFakeThread(number: number): FeedbackThreadOutcome {
  return {
    ok: true, kind: "ok", message: "", number, title: "", body: "", html_url: "",
    status: "queued", status_label: "排队处理中", created_at: "", updated_at: "", comments: [],
  };
}

export class FakeFeedbackPort implements FeedbackPort {
  private enabledFlag: boolean;
  private outcome: FeedbackOutcome;
  private sendFn?: (spec: FeedbackSpec) => Promise<FeedbackOutcome> | FeedbackOutcome;
  private authStatusSource: FeedbackAuthStatus | (() => Promise<FeedbackAuthStatus>);
  private authStartValue: FeedbackAuthStart;
  private authResetHandler: () => Promise<void> | void;
  private contributorsSource: () => Promise<unknown>;
  private contributorsCallsCount = 0;
  private listFn?: (force?: boolean) => Promise<FeedbackListOutcome> | FeedbackListOutcome;
  private listState: FeedbackListOutcome = { ...DEFAULT_LIST, items: [] };
  private threadFn?: (number: number) => Promise<FeedbackThreadOutcome> | FeedbackThreadOutcome;
  private threadState: FeedbackThreadOutcome | undefined;
  private readonly markReadHook?: (spec: FeedbackReadSpec) => Promise<void> | void;
  readonly sentSpecs: FeedbackSpec[] = [];
  readonly listCalls: { force: boolean }[] = [];
  readonly threadCalls: number[] = [];
  readonly markReadCalls: FeedbackReadSpec[] = [];
  authStartCount = 0;
  authResetCount = 0;

  constructor(options: FakeFeedbackPortOptions = {}) {
    this.enabledFlag = options.enabled !== false;
    this.outcome = options.outcome ?? FEEDBACK_SUCCESS;
    this.sendFn = options.send;
    this.authStatusSource = options.authStatus ?? { authorized: true, pending: false, message: "已授权" };
    this.authStartValue = options.authStart ?? { ok: true, url: "", message: "已开始授权" };
    this.authResetHandler = options.authReset ?? (() => undefined);
    const initialNames = options.contributors ?? [];
    this.contributorsSource = async () => [...initialNames];
    this.setList(options.list);
    if (typeof options.thread === "function") { this.threadFn = options.thread; this.threadState = undefined; }
    else { this.threadFn = undefined; this.threadState = options.thread; }
    this.markReadHook = options.markRead;
  }

  private setList(source: ListSource | undefined): void {
    if (typeof source === "function") { this.listFn = source; this.listState = { ...DEFAULT_LIST, items: [] }; }
    else { this.listFn = undefined; this.listState = source ? { ...source, items: [...source.items] } : { ...DEFAULT_LIST, items: [] }; }
  }

  setEnabled(enabled: boolean): void { this.enabledFlag = enabled; }
  setOutcome(outcome: FeedbackOutcome): void { this.outcome = outcome; this.sendFn = undefined; }
  setAuthStatus(status: FeedbackAuthStatus | (() => Promise<FeedbackAuthStatus>)): void { this.authStatusSource = status; }
  setAuthStart(result: FeedbackAuthStart): void { this.authStartValue = result; }
  setAuthReset(handler: () => Promise<void> | void): void { this.authResetHandler = handler; }
  setContributorsSource(source: () => Promise<unknown>): void { this.contributorsSource = source; }
  setListOutcome(outcome: FeedbackListOutcome): void { this.setList(outcome); }
  failList(error: Error): void { this.listFn = async () => { throw error; }; }
  setThreadOutcome(outcome: FeedbackThreadOutcome): void { this.threadFn = undefined; this.threadState = outcome; }
  failThread(error: Error): void { this.threadFn = async () => { throw error; }; }

  async send(spec: FeedbackSpec): Promise<FeedbackOutcome> {
    if (!this.enabledFlag) return unavailableFeedbackSend();
    this.sentSpecs.push(spec);
    if (this.sendFn) return this.sendFn(spec);
    return this.outcome;
  }

  async authStatus(): Promise<FeedbackAuthStatus> {
    return typeof this.authStatusSource === "function" ? this.authStatusSource() : this.authStatusSource;
  }

  async authStart(): Promise<FeedbackAuthStart> {
    this.authStartCount += 1;
    return this.authStartValue;
  }

  async authReset(): Promise<void> {
    this.authResetCount += 1;
    await this.authResetHandler();
  }

  async contributors(): Promise<string[]> {
    if (!this.enabledFlag) return [];
    this.contributorsCallsCount += 1;
    try { return cleanContributors(await this.contributorsSource()); } catch { return []; }
  }

  async listMine(options?: { force?: boolean }): Promise<FeedbackListOutcome> {
    if (!this.enabledFlag) return unavailableFeedbackList();
    const force = options?.force === true;
    this.listCalls.push({ force });
    try {
      if (this.listFn) return await this.listFn(force);
      return { ...this.listState, items: this.listState.items.map((item) => ({ ...item })) };
    } catch {
      return degradedFeedbackList();
    }
  }

  async thread(number: number): Promise<FeedbackThreadOutcome> {
    if (!this.enabledFlag) return unavailableFeedbackThread(number);
    this.threadCalls.push(number);
    try {
      if (this.threadFn) return await this.threadFn(number);
      if (this.threadState) return { ...this.threadState, comments: [...this.threadState.comments] };
      return defaultFakeThread(number);
    } catch {
      return degradedFeedbackThread(number);
    }
  }

  async markRead(spec: FeedbackReadSpec): Promise<void> {
    this.markReadCalls.push(spec);
    await this.markReadHook?.(spec);
    this.listState = markListRead(this.listState, spec);
  }

  contributorsCalls(): number { return this.contributorsCallsCount; }
}

export interface FakeFeedbackDiagnosticsOptions {
  readonly exportOutcome?: DiagnosticsOutcome;
  readonly packOutcome?: DiagnosticsPackOutcome;
}

export class FakeFeedbackDiagnostics implements FeedbackDiagnosticsPort {
  private exportOutcome: DiagnosticsOutcome;
  private packOutcome: DiagnosticsPackOutcome;
  private exportError?: Error;
  private packError?: Error;
  exportCallCount = 0;
  packCallCount = 0;

  constructor(options: FakeFeedbackDiagnosticsOptions = {}) {
    this.exportOutcome = options.exportOutcome ?? { kind: "saved", bytes: 0 };
    this.packOutcome = options.packOutcome ?? { kind: "saved", name: "diagnostics.zip", contentType: "application/zip", data: "UEsDBA==" };
  }

  setExportOutcome(outcome: DiagnosticsOutcome): void { this.exportOutcome = outcome; }
  setExportError(error?: Error): void { this.exportError = error; }
  setPackOutcome(outcome: DiagnosticsPackOutcome): void { this.packOutcome = outcome; }
  setPackError(error?: Error): void { this.packError = error; }

  async exportDiagnostics(): Promise<DiagnosticsOutcome> {
    this.exportCallCount += 1;
    if (this.exportError) throw this.exportError;
    return { ...this.exportOutcome };
  }

  async diagnosticsPack(): Promise<DiagnosticsPackOutcome> {
    this.packCallCount += 1;
    if (this.packError) throw this.packError;
    return { ...this.packOutcome };
  }
}

export function createFakeFeedbackHarness(options: { enabled: boolean }): FeedbackContractHarness {
  const fake = new FakeFeedbackPort({ enabled: options.enabled });
  return {
    feedback: fake,
    sentSpecs: () => fake.sentSpecs,
    lastListForce: () => fake.listCalls.at(-1)?.force,
    lastMarkRead: () => fake.markReadCalls.at(-1),
    listCallCount: () => fake.listCalls.length,
    threadCallCount: () => fake.threadCalls.length,
    contributorsSourceCalls: () => fake.contributorsCalls(),
    setAuthStatus: (status) => fake.setAuthStatus(status),
    setAuthStart: (result) => fake.setAuthStart(result),
    setAuthReset: (handler) => fake.setAuthReset(handler),
    setSendOutcome: (outcome) => fake.setOutcome(outcome),
    setContributorsSource: (source) => fake.setContributorsSource(source),
    setListOutcome: (outcome) => fake.setListOutcome(outcome),
    failListSource: (error) => fake.failList(error),
    setThreadOutcome: (outcome) => fake.setThreadOutcome(outcome),
    failThreadSource: (error) => fake.failThread(error),
  };
}

export function createFakeDiagnosticsHarness(): DiagnosticsContractHarness {
  const fake = new FakeFeedbackDiagnostics();
  return {
    diagnostics: fake,
    setExportOutcome: (outcome) => fake.setExportOutcome(outcome),
    setExportError: (error) => fake.setExportError(error),
    setPackOutcome: (outcome) => fake.setPackOutcome(outcome),
    setPackError: (error) => fake.setPackError(error),
  };
}
