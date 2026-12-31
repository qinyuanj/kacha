// 画板包导入导出的无界面编排（从 ui/boardPackOps.ts 迁入切片）。
import { BOARD_EXTENSION, type Board } from "../../core/board";
import { PACK_EXTENSION } from "../../core/boardPack";
import { errorText } from "../../core/errors";
import { isSlotsFullText, slotsRefusal } from "../../ui/boardText";
import {
  buildExportSpec, exportSources, planExport, planPackContents, runCancellable,
  type ExportPlan, type PackContents,
} from "./plan";
import type { PackExportSpec } from "../../core/boardPack";
import type { BoardPackBoards, BoardPackPort, ImportPhase, ImportResult } from "./ports";
import { PACK_IMPORT_TEXT } from "./text";
import type { PackDialogState } from "./view";

export type ImportOutcome =
  | { kind: "toast"; text: string }
  | { kind: "message"; text: string }
  | { kind: "dialog"; state: PackDialogState };

type PackImportResult = ImportOutcome | { kind: "failed"; text: string };
type ExportStep =
  | { kind: "failed"; text: string }
  | { kind: "confirm"; boardFile: string; plan: ExportPlan; contents: PackContents };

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

export async function exportPlanStep(
  port: Pick<BoardPackPort, "fs" | "store" | "log">,
  board: Board,
  boardFile: string,
  userRoot: string,
  showProgress: (title: string) => void,
): Promise<ExportStep> {
  let plan: ExportPlan;
  try { plan = await planExport(board, userRoot, port.fs); }
  catch (e) { return { kind: "failed", text: `无法导出画板包：${errorText(e)}` }; }
  const { stem } = exportTargetOf(boardFile);
  const outcome = await runCancellable(port.store.io, () => showProgress(`正在计算画板包大小：${stem}`), () => port.store.facts(exportSources(plan)));
  if (!outcome.ok) {
    port.log({ action: "export", board_file: boardFile, stage: "hash", result: outcome.result });
    return { kind: "failed", text: outcome.result === "cancelled" ? "已取消导出画板包" : `无法导出画板包：${outcome.error}` };
  }
  return { kind: "confirm", boardFile, plan, contents: planPackContents(outcome.value) };
}

export async function exportPackStep(
  port: Pick<BoardPackPort, "store" | "log" | "version">,
  boardFile: string,
  plan: ExportPlan,
  contents: PackContents,
  showProgress: (title: string) => void,
): Promise<{ ok: true; text: string } | { ok: false; text: string }> {
  const { stem, target } = exportTargetOf(boardFile);
  const spec: PackExportSpec = buildExportSpec(await port.version(), boardFile, plan, contents);
  const fields = { ...exportLogFields(boardFile, plan, contents), duplicates: spec.omitted.length };
  const outcome = await runCancellable(port.store.io, () => showProgress(`正在导出画板包：${stem}`), () => port.store.exportPack(target, spec));
  if (!outcome.ok) {
    port.log({ ...fields, result: outcome.result });
    return { ok: false, text: outcome.result === "cancelled" ? "已取消导出画板包" : `导出画板包失败：${outcome.error}` };
  }
  port.log({ ...fields, task_dirs: outcome.value.task_dirs, bytes: outcome.value.bytes, result: "ok" });
  return { ok: true, text: `已导出画板包 ${outcome.value.target ?? target}` };
}

export const progressDialog = (title: string): PackDialogState => ({ stage: "progress", title });
export const confirmDialog = (boardFile: string, plan: ExportPlan, contents: PackContents): PackDialogState =>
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

export async function packImportOutcome(
  port: Pick<BoardPackPort, "pickFile" | "listSlots" | "log"> & { readonly store: Pick<BoardPackPort["store"], "import"> },
  boards: Pick<BoardPackBoards, "openImportedBoard">,
  showProgress: (title: string) => void,
  onPhase: (phase: ImportPhase) => void,
): Promise<PackImportResult> {
  let file: File | null;
  try { file = await port.pickFile(); }
  catch (e) { return { kind: "failed", text: `导入画板包失败：${errorText(e)}` }; }
  if (!file) return { kind: "failed", text: "" };
  try {
    const result = await port.store.import(file, {
      file,
      openBoard: (p) => boards.openImportedBoard(p),
      slotsRefusal: async (adding) => { const slots = await port.listSlots(); return slots ? slotsRefusal(slots, adding) : null; },
      onStage: () => showProgress(`正在导入画板包：${file!.name}`),
      onPhase,
      log: (_kind, fields) => port.log(fields),
    });
    return importOutcome(result);
  } catch (e) {
    return { kind: "failed", text: `导入画板包失败：${errorText(e)}` };
  }
}
