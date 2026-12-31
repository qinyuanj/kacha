// @vitest-environment jsdom
import { describe, vi } from "vitest";
import { PortError } from "../../../shell/port";
import { createDesktopPack } from "../../../shell/desktopPack";
import { makeBridge } from "../../../shell/testing/portContracts";
import type { BoardPackPortHarness, NonDoneImportResult } from "./boardPackPortContract";
import { boardPackPortContract } from "./boardPackPortContract";
import { createFakeBoardPackPort } from "./fakeBoardPackPort";

const baseName = (p: string) => p.slice(Math.max(p.lastIndexOf("\\"), p.lastIndexOf("/")) + 1);
const progress = (step = "merge", done = 5, total = 10) => ({ step, done, total, detail: "", bytes_done: done, bytes_total: total });
const makeHarness = (port: ReturnType<typeof createFakeBoardPackPort>): BoardPackPortHarness => ({
  port,
  version: "1.8.6",
  userRoot: "C:/data",
  queuePickFile: (name) => port.queuePick(name),
  queueSlots: (slots) => port.setSlots(slots),
  queueImportDone: (summary, written) => port.queueImport({ kind: "done", summary, written: written.map(baseName), writeError: null }, written, ["extract", "boards"]),
  queueImportResult: (result) => port.queueImport(result),
  queueImportMissingOutcome: () => port.queueImport({ kind: "failed", error: "导入没有给出结局" }),
  queueImportMissingReport: () => port.queueImport({ kind: "failed", error: "导入没有给出报告" }),
  queueFacts: (facts) => port.queueFacts(facts),
  queueExportSuccess: (result) => port.queueExport(result),
  queueExportPickCancelled: () => port.queueExport(new PortError({ kind: "cancelled", code: "cancelled", message: "已取消导出", status: 0 })),
  queueExportStartFailure: (kind, message) => port.queueExport(new PortError({ kind: kind === "busy" ? "conflict" : "failed", code: kind, message, status: 0 })),
  queueExportMissingOutcome: () => port.queueExport(new PortError({ kind: "failed", code: "noOutcome", message: "导出没有给出结局", status: 0 })),
  queueExportFailed: (message) => port.queueExport(new PortError({ kind: "failed", code: "other", message, status: 0 })),
  queueExportMissingResult: () => port.queueExport(new PortError({ kind: "failed", code: "noResult", message: "导出没有给出报告", status: 0 })),
  holdNextImport: (summary, written) => port.queueImport({ kind: "done", summary, written: written.map(baseName), writeError: null }, written, ["extract", "boards"], true),
  releaseHeldImport: () => port.releaseImport(),
  holdNextExport: (result) => port.queueExport(result, true),
  releaseHeldExport: () => port.releaseExport(),
  calls: () => {
    const c = port.calls();
    return { pick: c.pick, slots: c.slots, imports: c.imports, facts: c.facts, exports: c.exports, cancel: c.cancel, cancelExport: c.cancelExport, log: c.log, message: c.messages };
  },
  logs: () => port.logs(),
  messages: () => port.messages(),
});

function createDesktopHarness(): BoardPackPortHarness {
  const bridge = makeBridge();
  const logs: Record<string, unknown>[] = [];
  const messages: string[] = [];
  const port = createDesktopPack(bridge, {
    userRoot: "C:/data",
    fs: { isFile: vi.fn(async () => true), sha256: vi.fn(async () => "hash") },
    version: "1.8.6",
    log: (fields) => logs.push({ ...fields }),
    message: (text) => { messages.push(text); },
  });
  const report = (summary: { imported: number; skipped: number; conflicts: string[]; message: string }, written: string[]) => ({
    outcomes: [], bytes: 10, boards: written, imported: summary.imported, skipped: summary.skipped, conflicts: summary.conflicts, missing: [], message: summary.message,
  });
  let onImportCancel: (() => void) | null = null;
  let onExportCancel: (() => void) | null = null;
  let releaseImport: () => void = () => undefined;
  let releaseExport: () => void = () => undefined;
  vi.mocked(bridge.pack.cancel).mockImplementation(async () => { onImportCancel?.(); });
  vi.mocked(bridge.pack.cancelExport).mockImplementation(async () => { onExportCancel?.(); });
  const failImport = (result: NonDoneImportResult) => {
    const mapped = result.kind === "newer" ? { ok: false, kind: "newer", step: "", message: result.message }
      : result.kind === "corrupt" ? { ok: false, kind: "corrupt", step: "", message: result.reason }
      : result.kind === "cancelled" ? { ok: false, kind: "cancelled", step: "", message: "" }
      : result.kind === "slotsFull" ? { ok: false, kind: "slotsFull", step: "", message: result.message }
      : result.kind === "commitFailed" ? { ok: false, kind: "conflict", step: "", message: result.error }
      : { ok: false, kind: "other", step: "", message: result.error };
    vi.mocked(bridge.pack.start).mockResolvedValueOnce(mapped);
  };
  return {
    port, version: "1.8.6", userRoot: "C:/data",
    queuePickFile: (name) => { vi.mocked(bridge.pack.pick).mockResolvedValueOnce(name ? `C:/packs/${name}` : ""); },
    queueSlots: (slots) => {
      if (!slots) { vi.mocked(bridge.local.listBoards).mockRejectedValueOnce(new Error("read failed")); return; }
      vi.mocked(bridge.local.listBoards).mockResolvedValueOnce({ boards: [], slots, size_lines: { warn: 1, alert: 2 } });
    },
    queueImportDone: (summary, written) => {
      vi.mocked(bridge.pack.start).mockResolvedValueOnce({ ok: true, kind: "", step: "extract", message: "" });
      vi.mocked(bridge.pack.snapshot)
        .mockResolvedValueOnce({ running: true, progress: progress("extract", 1, 2), outcome: null })
        .mockResolvedValueOnce({ running: false, progress: progress("boards", 2, 2), outcome: { ok: true, kind: "", step: "boards", message: "", report: report(summary, written) } });
    },
    queueImportResult: failImport,
    queueImportMissingOutcome: () => {
      vi.mocked(bridge.pack.start).mockResolvedValueOnce({ ok: true, kind: "", step: "", message: "" });
      vi.mocked(bridge.pack.snapshot).mockResolvedValueOnce({ running: false, progress: progress(), outcome: null });
    },
    queueImportMissingReport: () => {
      vi.mocked(bridge.pack.start).mockResolvedValueOnce({ ok: true, kind: "", step: "", message: "" });
      vi.mocked(bridge.pack.snapshot).mockResolvedValueOnce({ running: false, progress: progress(), outcome: { ok: true, kind: "", step: "", message: "", report: null } });
    },
    queueFacts: (facts) => { vi.mocked(bridge.pack.facts).mockResolvedValueOnce(facts); },
    queueExportSuccess: (result) => {
      vi.mocked(bridge.pack.pickExport).mockResolvedValueOnce({ path: result.target, overwrite: false });
      vi.mocked(bridge.pack.exportPack).mockResolvedValueOnce({ ok: true, kind: "", step: "", message: "" });
      vi.mocked(bridge.pack.exportSnapshot)
        .mockResolvedValueOnce({ running: true, progress: progress("zip", 1, 2), outcome: null })
        .mockResolvedValueOnce({ running: false, progress: progress("zip", 2, 2), outcome: { ok: true, kind: "", step: "", message: "", result: { task_dirs: result.task_dirs, bytes: result.bytes } } });
    },
    queueExportPickCancelled: () => { vi.mocked(bridge.pack.pickExport).mockResolvedValueOnce({ path: "", overwrite: false }); },
    queueExportStartFailure: (kind, message) => {
      vi.mocked(bridge.pack.pickExport).mockResolvedValueOnce({ path: "C:/out.ugcpack", overwrite: false });
      vi.mocked(bridge.pack.exportPack).mockResolvedValueOnce({ ok: false, kind, step: "", message });
    },
    queueExportMissingOutcome: () => {
      vi.mocked(bridge.pack.pickExport).mockResolvedValueOnce({ path: "C:/out.ugcpack", overwrite: false });
      vi.mocked(bridge.pack.exportPack).mockResolvedValueOnce({ ok: true, kind: "", step: "", message: "" });
      vi.mocked(bridge.pack.exportSnapshot).mockResolvedValueOnce({ running: false, progress: progress(), outcome: null });
    },
    queueExportFailed: (message) => {
      vi.mocked(bridge.pack.pickExport).mockResolvedValueOnce({ path: "C:/out.ugcpack", overwrite: false });
      vi.mocked(bridge.pack.exportPack).mockResolvedValueOnce({ ok: true, kind: "", step: "", message: "" });
      vi.mocked(bridge.pack.exportSnapshot).mockResolvedValueOnce({ running: false, progress: progress(), outcome: { ok: false, kind: "other", step: "", message } });
    },
    queueExportMissingResult: () => {
      vi.mocked(bridge.pack.pickExport).mockResolvedValueOnce({ path: "C:/out.ugcpack", overwrite: false });
      vi.mocked(bridge.pack.exportPack).mockResolvedValueOnce({ ok: true, kind: "", step: "", message: "" });
      vi.mocked(bridge.pack.exportSnapshot).mockResolvedValueOnce({ running: false, progress: progress(), outcome: { ok: true, kind: "", step: "", message: "", result: null } });
    },
    holdNextImport: (summary, written) => {
      let mode: "running" | "cancelled" | "released" = "running";
      onImportCancel = () => { mode = "cancelled"; onImportCancel = null; };
      releaseImport = () => { mode = "released"; onImportCancel = null; };
      vi.mocked(bridge.pack.start).mockResolvedValueOnce({ ok: true, kind: "", step: "extract", message: "" });
      vi.mocked(bridge.pack.snapshot).mockImplementation(async () => {
        if (mode === "running") return { running: true, progress: progress("extract", 1, 2), outcome: null };
        if (mode === "cancelled") return { running: false, progress: progress("extract", 1, 2), outcome: { ok: false, kind: "cancelled", step: "extract", message: "" } };
        return { running: false, progress: progress("boards", 2, 2), outcome: { ok: true, kind: "", step: "boards", message: "", report: report(summary, written) } };
      });
    },
    releaseHeldImport: () => releaseImport(),
    holdNextExport: (result) => {
      let mode: "running" | "cancelled" | "released" = "running";
      onExportCancel = () => { mode = "cancelled"; onExportCancel = null; };
      releaseExport = () => { mode = "released"; onExportCancel = null; };
      vi.mocked(bridge.pack.pickExport).mockResolvedValueOnce({ path: result.target, overwrite: false });
      vi.mocked(bridge.pack.exportPack).mockResolvedValueOnce({ ok: true, kind: "", step: "", message: "" });
      vi.mocked(bridge.pack.exportSnapshot).mockImplementation(async () => {
        if (mode === "running") return { running: true, progress: progress("zip", 1, 2), outcome: null };
        if (mode === "cancelled") return { running: false, progress: progress("zip", 1, 2), outcome: { ok: false, kind: "cancelled", step: "zip", message: "已取消导出" } };
        return { running: false, progress: progress("zip", 2, 2), outcome: { ok: true, kind: "", step: "zip", message: "", result: { task_dirs: result.task_dirs, bytes: result.bytes } } };
      });
    },
    releaseHeldExport: () => releaseExport(),
    calls: () => ({
      pick: vi.mocked(bridge.pack.pick).mock.calls.length,
      slots: vi.mocked(bridge.local.listBoards).mock.calls.length,
      imports: vi.mocked(bridge.pack.start).mock.calls.length,
      facts: vi.mocked(bridge.pack.facts).mock.calls.length,
      exports: vi.mocked(bridge.pack.exportPack).mock.calls.length,
      cancel: vi.mocked(bridge.pack.cancel).mock.calls.length,
      cancelExport: vi.mocked(bridge.pack.cancelExport).mock.calls.length,
      log: logs.length,
      message: messages.length,
    }),
    logs: () => logs,
    messages: () => messages,
  };
}

describe("BoardPackPort 双端共享契约", () => {
  boardPackPortContract("FakeBoardPackPort", () => makeHarness(createFakeBoardPackPort({
    userRoot: "C:/data", version: "1.8.6", fs: { isFile: vi.fn(async () => true), sha256: vi.fn(async () => "hash") },
  })));
  boardPackPortContract("desktopPack", () => createDesktopHarness());
});
