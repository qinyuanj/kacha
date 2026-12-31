// 存储用量与回收区的无头控制器：10 分钟周期刷新、竞态序号、超限忽略、清理后复查与回收区状态都在这里。
import type { SizeTier } from "../../core/boardSize";
import { errorText } from "../../core/errors";
import type { RecycleEntry, Usage, UsagePort } from "./ports";
import { canClean, cleanUnreferenced, usageNoticeOf, usageNoticeVisible, type UsageLimitNotice } from "./usageView";

export const USAGE_REFRESH_INTERVAL_MS = 10 * 60 * 1000;

export interface UsageClock {
  schedule(ms: number, run: () => void): () => void;
}

function browserClock(): UsageClock {
  return {
    schedule: (ms, run) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
  };
}

export type UsageLimitSaveResult = { readonly ok: true } | { readonly ok: false; readonly error: string };

export interface UsageSliceView {
  readonly usage: Usage | null;
  readonly error: string | null;
  readonly rawNotice: UsageLimitNotice | null;
  /** 已应用忽略状态的顶栏超限提醒；null 表示不显示。 */
  readonly notice: UsageLimitNotice | null;
  readonly dismissed: SizeTier | null;
  readonly recycleEntries: readonly RecycleEntry[];
  readonly recycleNote: string | null;
  readonly recycleBusy: boolean;
  readonly cleanupBusy: boolean;
  readonly cleanupNote: string | null;
  readonly cleanupConfirmOpen: boolean;
  readonly enabled: boolean;
}

const INITIAL_VIEW: UsageSliceView = {
  usage: null, error: null, rawNotice: null, notice: null, dismissed: null,
  recycleEntries: [], recycleNote: null, recycleBusy: false,
  cleanupBusy: false, cleanupNote: null, cleanupConfirmOpen: false, enabled: false,
};

export class UsageController {
  private readonly listeners = new Set<() => void>();
  private view: UsageSliceView = INITIAL_VIEW;
  private started = false;
  private timer: (() => void) | null = null;
  private refreshSeq = 0;
  private recycleSeq = 0;
  private recycleLoaded = false;

  constructor(private readonly ports: UsagePort, private readonly clock: UsageClock = browserClock()) {}

  readonly subscribe = (listener: () => void): (() => void) => this.attachListener(listener);

  private attachListener(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  readonly getView = (): UsageSliceView => this.view;

  start(): void {
    if (this.started) return;
    this.started = true;
    if (this.view.enabled) this.activate();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.cancelTimer();
  }

  setEnabled(enabled: boolean): void {
    if (this.view.enabled === enabled) return;
    this.publish({ enabled });
    if (!this.started) return;
    if (enabled) this.activate();
    else this.cancelTimer();
  }

  private activate(): void {
    void this.refresh();
    this.arm();
  }

  private arm(): void {
    this.cancelTimer();
    this.timer = this.clock.schedule(USAGE_REFRESH_INTERVAL_MS, () => {
      this.timer = null;
      if (!this.started || !this.view.enabled) return;
      void this.refresh();
      this.arm();
    });
  }

  private cancelTimer(): void {
    this.timer?.();
    this.timer = null;
  }

  /** 立即复查用量；只有最新一次请求可写入状态，旧响应与旧错误都丢弃。 */
  async refresh(): Promise<void> {
    const mine = ++this.refreshSeq;
    try {
      const usage = await this.ports.usage();
      if (mine !== this.refreshSeq) return;
      this.publish({ usage, error: null });
    } catch (e) {
      if (mine !== this.refreshSeq) return;
      this.publish({ error: errorText(e) });
    }
  }

  /** 忽略当前可见档位：忽略 warn 后 alert 仍会提醒，忽略 alert 后本会话全部安静。 */
  dismissNotice(): void {
    const visible = this.view.notice;
    if (!visible) return;
    this.publish({ dismissed: visible.level });
  }

  requestCleanup(): void {
    if (!canClean(this.view.usage, this.view.cleanupBusy)) return;
    this.publish({ cleanupConfirmOpen: true });
  }

  cancelCleanup(): void {
    if (this.view.cleanupBusy) return;
    this.publish({ cleanupConfirmOpen: false });
  }

  async confirmCleanup(): Promise<void> {
    if (!canClean(this.view.usage, this.view.cleanupBusy)) {
      if (this.view.cleanupConfirmOpen) this.publish({ cleanupConfirmOpen: false });
      return;
    }
    if (!this.view.usage) return;
    this.publish({ cleanupBusy: true, error: null });
    const result = await cleanUnreferenced(this.ports, this.view.usage);
    if (result.kind === "failed") {
      this.publish({ cleanupBusy: false, error: result.error });
      return;
    }
    this.publish({ cleanupBusy: false, cleanupConfirmOpen: false, cleanupNote: result.note });
    await Promise.all([this.refresh(), this.loadRecycle(true)]);
  }

  async setLimit(bytes: number): Promise<UsageLimitSaveResult> {
    try {
      await this.ports.setLimit(bytes);
      await this.refresh();
      return { ok: true };
    } catch (e) {
      return { ok: false, error: errorText(e) };
    }
  }

  async loadRecycle(force = false): Promise<void> {
    if (this.recycleLoaded && !force) return;
    const mine = ++this.recycleSeq;
    try {
      const entries = await this.ports.recycle();
      if (mine !== this.recycleSeq) return;
      this.recycleLoaded = true;
      this.publish({ recycleEntries: entries });
    } catch (e) {
      if (mine !== this.recycleSeq) return;
      this.publish({ recycleNote: errorText(e) });
    }
  }

  async restore(id: string): Promise<void> {
    await this.runRecycle(() => this.ports.restore(id));
  }

  async purgeExpired(): Promise<void> {
    await this.runRecycle(() => this.ports.purgeExpired());
  }

  private async runRecycle(action: () => Promise<void>): Promise<void> {
    if (this.view.recycleBusy) return;
    this.publish({ recycleBusy: true, recycleNote: null });
    try {
      await action();
      await Promise.all([this.loadRecycle(true), this.refresh()]);
    } catch (e) {
      this.publish({ recycleNote: errorText(e) });
    } finally {
      this.publish({ recycleBusy: false });
    }
  }

  private publish(patch: Partial<UsageSliceView>): void {
    const next = { ...this.view, ...patch };
    const rawNotice = next.usage ? usageNoticeOf(next.usage) : null;
    const notice = rawNotice && usageNoticeVisible(rawNotice.level, next.dismissed) ? rawNotice : null;
    this.view = { ...next, rawNotice, notice };
    for (const listener of [...this.listeners]) listener();
  }
}
