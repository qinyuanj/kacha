// 存储用量切片的内存同形端口替身：独立于桌面壳，供控制器、界面与端口共享契约使用。
import type { CleanupResult, RecycleEntry, Usage, UsageCandidate, UsagePort } from "../ports";

export type QueuedUsage = Usage | Error | Promise<Usage>;
export type QueuedRecycle = RecycleEntry[] | Error;
export type QueuedCleanup = CleanupResult | Error;

export interface FakeUsagePortOptions {
  readonly usage?: Partial<Usage>;
  readonly recycle?: RecycleEntry[];
}

export interface UsagePortHarness {
  readonly port: UsagePort;
  readonly fake?: FakeUsagePort;
  setUsage(next: Partial<Usage>): void;
  setRecycle(entries: RecycleEntry[]): void;
  queueUsage(outcome: QueuedUsage): void;
  queueCleanup(outcome: QueuedCleanup): void;
  queueRecycle(outcome: QueuedRecycle): void;
  queueSetLimit(error?: Error): void;
  queueRestore(error?: Error): void;
  queuePurge(error?: Error): void;
  calls(): { usage: number; cleanup: number; setLimit: number; recycle: number; restore: number; purge: number };
  cleanupDirs(): readonly string[];
  limitValues(): readonly number[];
}

export function unreadableCleanupMessage(board: string): string {
  return `画板读不懂（${board}），拒绝清理`;
}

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

function cloneEntries(entries: readonly RecycleEntry[]): RecycleEntry[] {
  return entries.map((entry) => ({ ...entry }));
}

export class FakeUsagePort implements UsagePort {
  currentUsage: Usage;
  currentRecycle: RecycleEntry[];
  private usageQueue: QueuedUsage[] = [];
  private cleanupQueue: QueuedCleanup[] = [];
  private recycleQueue: QueuedRecycle[] = [];
  private setLimitQueue: (Error | undefined)[] = [];
  private restoreQueue: (Error | undefined)[] = [];
  private purgeQueue: (Error | undefined)[] = [];
  private counts = { usage: 0, cleanup: 0, setLimit: 0, recycle: 0, restore: 0, purge: 0 };
  private cleanupHistory: string[][] = [];
  private limitHistory: number[] = [];

  constructor(options: FakeUsagePortOptions = {}) {
    this.currentUsage = cloneUsage({ ...EMPTY_USAGE, ...options.usage });
    this.currentRecycle = cloneEntries(options.recycle ?? []);
  }

  setUsage(next: Partial<Usage>): void {
    this.currentUsage = cloneUsage({ ...this.currentUsage, ...next });
  }

  setRecycle(entries: RecycleEntry[]): void {
    this.currentRecycle = cloneEntries(entries);
  }

  queueUsage(outcome: QueuedUsage): void { this.usageQueue.push(outcome); }
  queueCleanup(outcome: QueuedCleanup): void { this.cleanupQueue.push(outcome); }
  queueRecycle(outcome: QueuedRecycle): void { this.recycleQueue.push(outcome); }
  queueSetLimit(error?: Error): void { this.setLimitQueue.push(error); }
  queueRestore(error?: Error): void { this.restoreQueue.push(error); }
  queuePurge(error?: Error): void { this.purgeQueue.push(error); }

  calls() { return { ...this.counts }; }
  cleanupDirs(): readonly string[] { return this.cleanupHistory.map((dirs) => dirs.join(",")); }
  limitValues(): readonly number[] { return [...this.limitHistory]; }

  async usage(): Promise<Usage> {
    this.counts.usage += 1;
    const outcome = this.usageQueue.shift();
    if (outcome instanceof Error) throw outcome;
    if (outcome) {
      const value = await outcome;
      return cloneUsage(value);
    }
    return cloneUsage(this.currentUsage);
  }

  async cleanupUnreferenced(dirs: string[]): Promise<CleanupResult> {
    this.counts.cleanup += 1;
    this.cleanupHistory.push([...dirs]);
    const outcome = this.cleanupQueue.shift();
    if (outcome instanceof Error) throw outcome;
    if (outcome) return outcome;
    const unreadableBoard = this.currentUsage.unreadable_board;
    if (unreadableBoard) throw new Error(unreadableCleanupMessage(unreadableBoard));
    const candidates = this.currentUsage.unreferenced ?? [];
    const moved: UsageCandidate[] = [];
    const skipped: string[] = [];
    const movedDirs = new Set<string>();
    for (const dir of dirs) {
      const found = candidates.find((candidate) => candidate.dir === dir);
      if (found) { moved.push({ ...found }); movedDirs.add(dir); }
      else skipped.push(dir);
    }
    if (this.currentUsage.unreferenced) {
      this.setUsage({ unreferenced: candidates.filter((candidate) => !movedDirs.has(candidate.dir)) });
    }
    return { ok: true, kind: "cleaned", message: "", moved, skipped, failed: [] };
  }

  async setLimit(bytes: number): Promise<void> {
    this.counts.setLimit += 1;
    this.limitHistory.push(bytes);
    const error = this.setLimitQueue.shift();
    if (error) throw error;
    this.setUsage({ limit_bytes: bytes });
  }

  async recycle(): Promise<RecycleEntry[]> {
    this.counts.recycle += 1;
    const outcome = this.recycleQueue.shift();
    if (outcome instanceof Error) throw outcome;
    if (outcome) return cloneEntries(outcome);
    return cloneEntries(this.currentRecycle);
  }

  async restore(id: string): Promise<void> {
    this.counts.restore += 1;
    const error = this.restoreQueue.shift();
    if (error) throw error;
    const entry = this.currentRecycle.find((candidate) => candidate.id === id);
    if (!entry) throw new Error("回收区条目不存在");
    if (entry.expired) throw new Error("回收区条目已期满");
    this.currentRecycle = this.currentRecycle.filter((candidate) => candidate.id !== id);
  }

  async purgeExpired(): Promise<void> {
    this.counts.purge += 1;
    const error = this.purgeQueue.shift();
    if (error) throw error;
    this.currentRecycle = this.currentRecycle.filter((candidate) => !candidate.expired);
  }
}

export function createFakeUsagePort(options: FakeUsagePortOptions = {}): UsagePortHarness {
  const fake = new FakeUsagePort(options);
  return {
    port: fake,
    fake,
    setUsage: (next) => fake.setUsage(next),
    setRecycle: (entries) => fake.setRecycle(entries),
    queueUsage: (outcome) => fake.queueUsage(outcome),
    queueCleanup: (outcome) => fake.queueCleanup(outcome),
    queueRecycle: (outcome) => fake.queueRecycle(outcome),
    queueSetLimit: (error) => fake.queueSetLimit(error),
    queueRestore: (error) => fake.queueRestore(error),
    queuePurge: (error) => fake.queuePurge(error),
    calls: () => fake.calls(),
    cleanupDirs: () => fake.cleanupDirs(),
    limitValues: () => fake.limitValues(),
  };
}
