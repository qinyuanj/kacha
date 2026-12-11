// 画板包导入与导出的步骤、结局映射与日志字段。
import { BOARD_EXTENSION, type Board } from "../core/board";
import {
  buildExportSpec, exportSources, PACK_EXTENSION, planExport, planPackContents, runCancellable,
  type ExportPlan, type ImportOptions, type ImportPhase, type ImportResult, type PackContents, type PackEntryFact,
} from "../core/boardPack";
import { errorText } from "../core/errors";
import type { LogKind } from "../shell/port";
import type { PackDialogState } from "./BoardPackDialog";
import { isSlotsFullText, PACK_IMPORT_TEXT, slotsRefusal } from "./boardText";

export interface ExportDeps {
  packFs: Parameters<typeof planExport>[2];
  io: Parameters<typeof runCancellable>[0];
  facts(spec: ReturnType<typeof exportSources>): Promise<PackEntryFact[]>;
  exportPack(target: string, spec: ReturnType<typeof buildExportSpec>): Promise<{ task_dirs: number; bytes: number; target?: string }>;
  version(): Promise<string>;
  log(kind: LogKind, fields: Record<string, unknown>): void;
}

export interface PackImportDeps {
  pickPackFile(): Promise<File | null>;
  import(file: File, options: ImportOptions): Promise<{ kind: string } & Record<string, unknown>>;
  listSlots(): Promise<{ used: number; total: number } | null>;
  openBoard(path: string): Promise<void>;
  log(kind: LogKind, fields: Record<string, unknown>): void;
}

export type ImportOutcome =
  | { kind: "toast"; text: string }
  | { kind: "message"; text: string }
  | { kind: "dialog"; state: PackDialogState };

type PackImportResult = ImportOutcome | { kind: "failed"; text: string };
type ExportStep =
  | { kind: "failed"; text: string }
  | { kind: "confirm"; boardFile: string; plan: Awaited<ReturnType<typeof planExport>>; contents: ReturnType<typeof planPackContents> };

export const IMPORT_PHASES: Record<ImportPhase, string> = {
  check: "正在检查画板包…", merge: "正在合并任务目录…", extract: "正在解压画板包…",
  restore: "正在还原重复内容…", boards: "正在写入画板…",
};

const exportTargetOf = (boardFile: string) => {
  const stem = boardFile.slice(0, -BOARD_EXTENSION.length);
  return { stem, target: `${stem}${PACK_EXTENSION}` };
};

const exportLogFields = (boardFile: string, plan: ExportPlan, contents: PackContents): Record<string, unknown> => ({
  action: "export", board_file: boardFile, task_dirs: plan.taskDirs.length,
  missing: plan.missing.length, duplicates: contents.bytes < contents.totalBytes ? 1 : 0, estimated_bytes: contents.bytes,
});

export async function exportPlanStep(deps: ExportDeps, board: Board, boardFile: string, userRoot: string, progress: (title: string) => () => void): Promise<ExportStep> {
  let plan;
  try { plan = await planExport(board, userRoot, deps.packFs); }
  catch (e) { return { kind: "failed", text: `无法导出画板包：${errorText(e)}` }; }
  const { stem } = exportTargetOf(boardFile);
  const outcome = await runCancellable(deps.io, progress(`正在计算画板包大小：${stem}`), () => deps.facts(exportSources(plan)));
  if (!outcome.ok) {
    deps.log("board_pack", { action: "export", board_file: boardFile, stage: "hash", result: outcome.result });
    return { kind: "failed", text: outcome.result === "cancelled" ? "已取消导出画板包" : `无法导出画板包：${outcome.error}` };
  }
  return { kind: "confirm", boardFile, plan, contents: planPackContents(outcome.value) };
}

export async function exportPackStep(
  deps: ExportDeps, boardFile: string, plan: Awaited<ReturnType<typeof planExport>>,
  contents: ReturnType<typeof planPackContents>, progress: (title: string) => () => void,
): Promise<{ ok: true; text: string } | { ok: false; text: string }> {
  const { stem, target } = exportTargetOf(boardFile);
  const spec = buildExportSpec(await deps.version(), boardFile, plan, contents);
  const fields = { ...exportLogFields(boardFile, plan, contents), duplicates: spec.omitted.length };
  const outcome = await runCancellable(deps.io, progress(`正在导出画板包：${stem}`), () => deps.exportPack(target, spec));
  if (!outcome.ok) {
    deps.log("board_pack", { ...fields, result: outcome.result });
    return { ok: false, text: outcome.result === "cancelled" ? "已取消导出画板包" : `导出画板包失败：${outcome.error}` };
  }
  deps.log("board_pack", { ...fields, task_dirs: outcome.value.task_dirs, bytes: outcome.value.bytes, result: "ok" });
  return { ok: true, text: `已导出画板包 ${outcome.value.target ?? target}` };
}

export const progressDialog = (title: string): PackDialogState => ({ stage: "progress", title });
export const confirmDialog = (boardFile: string, plan: Awaited<ReturnType<typeof planExport>>, contents: ReturnType<typeof planPackContents>): PackDialogState =>
  ({ stage: "confirmExport", boardFile, plan, contents });

function doneOutcome(result: Extract<ImportResult, { kind: "done" }>): ImportOutcome {
  const { summary, writeError } = result;
  if (writeError || summary.conflicts.length) {
    return { kind: "dialog", state: { stage: "importDone", message: summary.message, conflicts: summary.conflicts, notice: writeError ? PACK_IMPORT_TEXT.openFailed(writeError) : null } };
  }
  return { kind: "toast", text: summary.message };
}

export function importOutcome(result: ImportResult): ImportOutcome {
  if (result.kind === "newer") return { kind: "message", text: result.message };
  if (result.kind === "corrupt") return { kind: "toast", text: `无法导入画板包：${result.reason}` };
  if (result.kind === "cancelled") return { kind: "toast", text: PACK_IMPORT_TEXT.cancelled };
  if (result.kind === "slotsFull") return { kind: "toast", text: result.message };
  if (result.kind === "failed") return { kind: "toast", text: isSlotsFullText(result.error) ? result.error : PACK_IMPORT_TEXT.failed(result.error) };
  if (result.kind === "commitFailed") {
    return isSlotsFullText(result.error)
      ? { kind: "toast", text: result.error }
      : { kind: "dialog", state: { stage: "importDone", message: PACK_IMPORT_TEXT.failed(result.error), conflicts: [], notice: PACK_IMPORT_TEXT.commitFailed } };
  }
  return doneOutcome(result);
}

export async function packImportOutcome(deps: PackImportDeps, progress: (title: string) => () => void, onPhase: (phase: ImportPhase) => void): Promise<PackImportResult> {
  let file: File | null;
  try { file = await deps.pickPackFile(); }
  catch (e) { return { kind: "failed", text: `导入画板包失败：${errorText(e)}` }; }
  if (!file) return { kind: "failed", text: "" };
  try {
    const result = await deps.import(file, {
      file,
      openBoard: (p) => deps.openBoard(p),
      slotsRefusal: async (adding) => { const slots = await deps.listSlots(); return slots ? slotsRefusal(slots, adding) : null; },
      onStage: progress(`正在导入画板包：${file.name}`),
      onPhase,
      log: (k, f) => deps.log(k, f),
    });
    return importOutcome(result as never);
  } catch (e) {
    return { kind: "failed", text: `导入画板包失败：${errorText(e)}` };
  }
}
