// 画板包切片的内存同形端口：独立于桌面壳替身，供控制器、界面与双端端口契约使用。
import { PortError } from "../../../shell/port";
import type { PackEntryFact, PackExportSpec } from "../../../core/boardPack";
import type { BoardPackPort, ImportOptions, ImportPhase, ImportResult, PackFs, PackProgress, PackSlots, PackStore } from "../ports";

export type FakeImportOutcome =
  | { kind: "done"; summary: { imported: number; skipped: number; conflicts: string[]; message: string }; written: string[]; writeError?: string | null }
  | { kind: "partial"; message: string; conflicts: string[] }
  | { kind: "failed"; error: string }
  | { kind: "slotsFull"; message: string }
  | { kind: "corrupt"; reason: string }
  | { kind: "newer"; message: string }
  | { kind: "cancelled" };

export function toImportResult(o: FakeImportOutcome): ImportResult {
  if (o.kind === "done") return { kind: "done", summary: { ...o.summary }, written: o.written, writeError: o.writeError ?? null };
  if (o.kind === "partial") return { kind: "done", summary: { imported: 1, skipped: 1, conflicts: o.conflicts, message: o.message }, written: [], writeError: null };
  if (o.kind === "failed") return { kind: "commitFailed", error: o.error };
  return o;
}

export interface FakeBoardPackPortOptions {
  readonly userRoot?: string | null;
  readonly version?: string;
  readonly fs?: PackFs;
  readonly slots?: PackSlots | null;
  readonly pickFiles?: readonly (File | null)[];
  readonly imports?: readonly FakeImportOutcome[];
  readonly log?: (fields: Record<string, unknown>) => void;
  readonly message?: (text: string) => void;
}

export interface FakeBoardPackCalls {
  pick: number;
  slots: number;
  imports: number;
  facts: number;
  exports: number;
  cancel: number;
  cancelExport: number;
  log: number;
  messages: number;
}

interface QueuedImport {
  result: ImportResult;
  openPaths?: string[];
  phases?: ImportPhase[];
  progress?: PackProgress[];
  hold?: boolean;
}

type ExportResult = { task_dirs: number; bytes: number; target?: string };
interface QueuedExport { result: ExportResult | Error; hold?: boolean }
interface ActiveGate { cancel: () => void; release: () => void }

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => { resolve = r; });
  return { promise, resolve };
}

const defaultFs: PackFs = {
  isFile: async () => false,
  sha256: async () => { throw new Error("文件不存在"); },
};
const baseName = (p: string) => p.slice(Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/")) + 1);
const asError = (error: Error): PortError => error instanceof PortError ? error : new PortError({ kind: "failed", code: "local", message: error.message, status: 0 });

export class FakeBoardPackPort implements BoardPackPort {
  readonly userRoot: string | null;
  readonly fs: PackFs;
  readonly store: PackStore;
  private readonly pickQueue: (File | null | Error)[] = [];
  private readonly importQueue: QueuedImport[] = [];
  private readonly factsQueue: (PackEntryFact[] | Error)[] = [];
  private readonly exportQueue: QueuedExport[] = [];
  private slots: PackSlots | null;
  private readonly picked = new WeakSet<File>();
  private readonly handlers = new Set<(progress: PackProgress) => void>();
  private readonly logEntries: Record<string, unknown>[] = [];
  private readonly messageLog: string[] = [];
  private readonly counts: FakeBoardPackCalls = { pick: 0, slots: 0, imports: 0, facts: 0, exports: 0, cancel: 0, cancelExport: 0, log: 0, messages: 0 };
  private readonly versionText: string;
  private activeImport: ActiveGate | null = null;
  private activeExport: ActiveGate | null = null;

  constructor(private readonly options: FakeBoardPackPortOptions = {}) {
    this.userRoot = options.userRoot ?? null;
    this.fs = options.fs ?? defaultFs;
    this.slots = options.slots ?? null;
    this.versionText = options.version ?? "1.8.6";
    this.pickQueue.push(...(options.pickFiles ?? []));
    this.importQueue.push(...(options.imports ?? []).map((outcome) => ({ result: toImportResult(outcome) })));
    this.store = {
      io: {
        cancel: async (cancelled) => {
          if (!cancelled) return;
          this.counts.cancel += 1;
          this.counts.cancelExport += 1;
          this.activeImport?.cancel();
          this.activeExport?.cancel();
        },
      },
      import: (file, importOptions) => this.importFile(file, importOptions),
      facts: async (spec) => this.facts(spec),
      exportPack: async (target, spec) => this.exportPack(target, spec),
    };
  }

  queuePick(outcome: File | string | null | Error): void {
    this.pickQueue.push(typeof outcome === "string" ? new File([], outcome, { type: "application/zip" }) : outcome);
  }
  queueImport(result: ImportResult | Error, openPaths?: string[], phases?: ImportPhase[], hold = false): void {
    if (result instanceof Error) { this.importQueue.push({ result: { kind: "failed", error: result.message } }); return; }
    this.importQueue.push({ result, openPaths, phases, hold });
  }
  queueFacts(facts: PackEntryFact[] | Error): void { this.factsQueue.push(facts); }
  queueExport(result: ExportResult | Error, hold = false): void { this.exportQueue.push({ result, hold }); }
  releaseImport(): void { this.activeImport?.release(); }
  releaseExport(): void { this.activeExport?.release(); }
  setSlots(slots: PackSlots | null): void { this.slots = slots; }
  emitProgress(progress: PackProgress): void { for (const handler of [...this.handlers]) handler(progress); }
  logs(): readonly Record<string, unknown>[] { return [...this.logEntries]; }
  messages(): readonly string[] { return [...this.messageLog]; }
  calls(): FakeBoardPackCalls { return { ...this.counts }; }

  async pickFile(): Promise<File | null> {
    this.counts.pick += 1;
    const next = this.pickQueue.shift() ?? null;
    if (next instanceof Error) throw asError(next);
    if (next) this.picked.add(next);
    return next;
  }

  async listSlots(): Promise<PackSlots | null> {
    this.counts.slots += 1;
    return this.slots ? { ...this.slots } : null;
  }

  onProgress(handler: (progress: PackProgress) => void): () => void {
    this.handlers.add(handler);
    return () => { this.handlers.delete(handler); };
  }

  async version(): Promise<string> { return this.versionText; }

  log(fields: Record<string, unknown>): void {
    this.counts.log += 1;
    this.logEntries.push({ ...fields });
    this.options.log?.(fields);
  }

  async message(text: string): Promise<void> {
    this.counts.messages += 1;
    this.messageLog.push(text);
    this.options.message?.(text);
  }

  private async importFile(file: File, options: ImportOptions): Promise<ImportResult> {
    this.counts.imports += 1;
    if (!this.picked.has(file)) return { kind: "failed", error: "没有选中画板包" };
    options.onStage("progress");
    const queued = this.importQueue.shift() ?? { result: { kind: "done" as const, summary: { imported: 0, skipped: 0, conflicts: [], message: "已导入" }, written: [], writeError: null } };
    if (queued.hold) {
      const gate = deferred();
      let cancelled = false;
      const active: ActiveGate = {
        cancel: () => { cancelled = true; gate.resolve(); },
        release: () => { gate.resolve(); },
      };
      this.activeImport = active;
      try { await gate.promise; } finally { if (this.activeImport === active) this.activeImport = null; }
      if (cancelled) return { kind: "cancelled" };
    }
    if (queued.result.kind === "done") {
      for (const phase of queued.phases ?? ["extract", "boards"]) options.onPhase?.(phase);
      for (const progress of queued.progress ?? [{ done: 1, total: 2 }, { done: 2, total: 2 }]) this.emitProgress(progress);
    }
    if (queued.result.kind !== "done") return { ...queued.result };
    const written: string[] = [];
    try {
      for (const path of queued.openPaths ?? []) {
        await options.openBoard(path);
        written.push(baseName(path));
      }
    } catch (e) {
      return { ...queued.result, written, writeError: e instanceof Error ? e.message : String(e) };
    }
    return { ...queued.result, summary: { ...queued.result.summary }, written: queued.openPaths ? written : queued.result.written };
  }

  private async facts(_spec: Pick<PackExportSpec, "task_dirs" | "files">): Promise<PackEntryFact[]> {
    this.counts.facts += 1;
    const next = this.factsQueue.shift() ?? [];
    if (next instanceof Error) throw asError(next);
    return next.map((fact) => ({ ...fact }));
  }

  private async exportPack(target: string, _spec: PackExportSpec): Promise<ExportResult> {
    this.counts.exports += 1;
    const next = this.exportQueue.shift() ?? { result: { task_dirs: 0, bytes: 0, target } };
    if (next.hold) {
      const gate = deferred();
      let cancelled = false;
      const active: ActiveGate = {
        cancel: () => { cancelled = true; gate.resolve(); },
        release: () => { gate.resolve(); },
      };
      this.activeExport = active;
      try { await gate.promise; } finally { if (this.activeExport === active) this.activeExport = null; }
      if (cancelled) throw new PortError({ kind: "cancelled", code: "cancelled", message: "已取消导出", status: 0 });
    }
    const value = next.result;
    if (value instanceof Error) throw asError(value);
    this.emitProgress({ done: 1, total: 1 });
    return { ...value, target: value.target ?? target };
  }
}

export function createFakeBoardPackPort(options: FakeBoardPackPortOptions = {}): FakeBoardPackPort {
  return new FakeBoardPackPort(options);
}
