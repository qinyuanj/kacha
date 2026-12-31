// 画板包弹窗的可渲染状态与可见判定（从 ui/boardPackView.ts 迁入切片）。
import type { ExportPlan, PackContents } from "./plan";

export type PackDialogState =
  | { stage: "confirmExport"; boardFile: string; plan: ExportPlan; contents: PackContents }
  /** detail：进度阶段内正在做的一步（导入时按 ImportPhase 换）。 */
  | { stage: "progress"; title: string; detail?: string }
  /** 有冲突、本机存储导入请求失败或打开画板失败时才弹：message 是结局，notice 是完整的补充说明。 */
  | { stage: "importDone"; message: string; conflicts: string[]; notice: string | null };

const formatSize = (bytes: number) => (bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${(bytes / 1024 / 1024).toFixed(1)} MB`);

export const progressText = (p: { done: number; total: number }): string => (p.total ? `${formatSize(p.done)} / ${formatSize(p.total)}` : "准备中…");
export const progressMax = (p: { done: number; total: number }): number => p.total || 1;
export const estimateText = (bytes: number, totalBytes: number): string => {
  const saved = totalBytes - bytes;
  return saved > 0 ? `预估大小：${formatSize(bytes)}（重复内容只存一份，省去 ${formatSize(saved)}）` : `预估大小：${formatSize(bytes)}`;
};
export const exportSummary = (taskDirs: number, files: number): string =>
  `将打包画板与它引用的 ${taskDirs} 个任务目录${files > 0 ? `、${files} 张参考图` : ""}。`;
export const exportButtonLabel = (missing: number): string => (missing ? "仍然导出…" : "导出并下载…");
export const dismissible = (state: PackDialogState): boolean => state.stage !== "progress";
