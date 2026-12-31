// 画板包切片的桌面窄端口适配器：只实现 BoardPackPort，不再把能力散落到 UI / 媒体 / 画板 / core 宽端口。
import { PortError } from "./port";
import type { PackEntryFact, PackExportSpec } from "../core/boardPack";
import type { BoardPackPort, ImportOptions, ImportPhase, ImportResult, PackFs, PackProgress } from "../slices/boardPack/ports";
import { localRun } from "./desktopStores";
import type { DesktopBridge, DesktopExportOutcome, DesktopPackBridge, DesktopPackOutcome, DesktopPackSnapshot } from "./desktop";

export interface DesktopPackDeps {
  readonly userRoot: string | null;
  readonly fs: PackFs;
  readonly version: string;
  readonly log: (fields: Record<string, unknown>) => void;
  readonly message: (text: string) => void | Promise<void>;
}

const POLL_MS = 100;
const PHASES: Record<string, ImportPhase> = { extract: "extract", restore: "restore", merge: "merge", boards: "boards" };
const COMMIT_FAILED_KINDS = new Set(["conflict", "failed"]);
const EXPORT_KIND_BY_GO: Record<string, "cancelled" | "invalid" | "conflict"> = {
  cancelled: "cancelled", invalid: "invalid", moving: "conflict", busy: "conflict",
};

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));
const baseName = (p: string) => p.slice(Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/")) + 1);

function failureResult(outcome: DesktopPackOutcome): ImportResult {
  if (outcome.kind === "corrupt") return { kind: "corrupt", reason: outcome.message };
  if (outcome.kind === "newer") return { kind: "newer", message: outcome.message };
  if (outcome.kind === "cancelled") return { kind: "cancelled" };
  if (outcome.kind === "slotsFull") return { kind: "slotsFull", message: outcome.message };
  if (COMMIT_FAILED_KINDS.has(outcome.kind)) return { kind: "commitFailed", error: outcome.message };
  return { kind: "failed", error: outcome.message };
}

async function openImportedBoards(boards: string[], open: (path: string) => Promise<void>) {
  const written: string[] = [];
  try {
    for (const path of boards) {
      await open(path);
      written.push(baseName(path));
    }
    return { written, writeError: null };
  } catch (e) {
    return { written, writeError: e instanceof Error ? e.message : String(e) };
  }
}

async function resultOf(snapshot: DesktopPackSnapshot, options: ImportOptions): Promise<ImportResult> {
  const o = snapshot.outcome;
  if (!o) return { kind: "failed", error: "导入没有给出结局" };
  if (!o.ok) return failureResult(o);
  if (!o.report) return { kind: "failed", error: "导入没有给出报告" };
  const { written, writeError } = await openImportedBoards(o.report.boards, (p) => options.openBoard(p));
  const { imported, skipped, conflicts, message } = o.report;
  return { kind: "done", summary: { imported, skipped, conflicts, message }, written, writeError };
}

async function awaitImport(
  pack: DesktopPackBridge,
  options: ImportOptions,
  publish: (progress: { bytes_done: number; bytes_total: number }) => void,
): Promise<DesktopPackSnapshot> {
  let lastStep = "";
  for (;;) {
    const snapshot = await localRun(() => pack.snapshot());
    publish(snapshot.progress);
    const phase = PHASES[snapshot.progress.step];
    if (phase && snapshot.progress.step !== lastStep) {
      options.onPhase?.(phase);
      lastStep = snapshot.progress.step;
    }
    if (!snapshot.running) return snapshot;
    await sleep(POLL_MS);
  }
}

function exportFailure(outcome: DesktopExportOutcome): PortError {
  return new PortError({ kind: EXPORT_KIND_BY_GO[outcome.kind] ?? "failed", code: outcome.kind || "failed", message: outcome.message || "导出失败", status: 0 });
}

async function awaitExport(
  pack: DesktopPackBridge,
  publish: (progress: { bytes_done: number; bytes_total: number }) => void,
): Promise<{ task_dirs: number; bytes: number }> {
  for (;;) {
    const snapshot = await localRun(() => pack.exportSnapshot());
    publish(snapshot.progress);
    if (snapshot.running) { await sleep(POLL_MS); continue; }
    const o = snapshot.outcome;
    if (!o) throw new PortError({ kind: "failed", code: "noOutcome", message: "导出没有给出结局", status: 0 });
    if (!o.ok) throw exportFailure(o);
    if (!o.result) throw new PortError({ kind: "failed", code: "noResult", message: "导出没有给出报告", status: 0 });
    return o.result;
  }
}

async function exportPackThroughGo(
  pack: DesktopPackBridge,
  name: string,
  spec: PackExportSpec,
  publish: (progress: { bytes_done: number; bytes_total: number }) => void,
): Promise<{ task_dirs: number; bytes: number; target: string }> {
  const picked = await localRun(() => pack.pickExport(name));
  if (!picked?.path) throw new PortError({ kind: "cancelled", code: "cancelled", message: "已取消导出", status: 0 });
  const started = await localRun(() => pack.exportPack(picked.path, spec, picked.overwrite));
  if (!started.ok) throw exportFailure(started);
  return { ...(await awaitExport(pack, publish)), target: picked.path };
}

export function createDesktopPack(bridge: DesktopBridge, deps: DesktopPackDeps): BoardPackPort {
  const { pack } = bridge;
  const pickedPacks = new WeakMap<File, string>();
  const handlers = new Set<(progress: PackProgress) => void>();
  const publish = (p: { bytes_done: number; bytes_total: number }) => {
    for (const h of handlers) h({ done: p.bytes_done, total: p.bytes_total });
  };

  return {
    userRoot: deps.userRoot,
    fs: deps.fs,
    store: {
      io: {
        cancel: async (cancelled) => {
          if (!cancelled) return;
          await localRun(() => pack.cancel()).catch(() => undefined);
          await localRun(() => pack.cancelExport()).catch(() => undefined);
        },
      },
      import: async (file, options) => {
        const path = pickedPacks.get(file);
        if (!path) return { kind: "failed", error: "没有选中画板包" };
        options.onStage("progress");
        const started = await localRun(() => pack.start(path));
        if (!started.ok) {
          return resultOf({ running: false, progress: { step: started.step, done: 0, total: 0, detail: "", bytes_done: 0, bytes_total: 0 }, outcome: started }, options);
        }
        return resultOf(await awaitImport(pack, options, publish), options);
      },
      facts: (spec: Pick<PackExportSpec, "task_dirs" | "files">): Promise<PackEntryFact[]> => localRun(() => pack.facts(spec)),
      exportPack: (name, spec) => exportPackThroughGo(pack, name, spec, publish),
    },
    pickFile: async () => {
      const path = await localRun(() => pack.pick());
      if (!path) return null;
      const file = new File([], baseName(path), { type: "application/zip" });
      pickedPacks.set(file, path);
      return file;
    },
    listSlots: async () => {
      try { return (await localRun(() => bridge.local.listBoards())).slots; }
      catch { return null; }
    },
    onProgress: (handler) => {
      handlers.add(handler);
      return () => { handlers.delete(handler); };
    },
    version: async () => deps.version,
    log: (fields) => deps.log(fields),
    message: async (text) => { await deps.message(text); },
  };
}
