import type { SizeTier } from "../../core/boardSize";
import { errorText } from "../../core/errors";
import { formatBytes } from "../../core/formatBytes";
import type { Usage, UsageCandidate, UsagePort } from "./ports";

const MIB = 1024 * 1024;

export interface UsageLimitNotice { level: SizeTier; total: number; limit: number }
export type ParsedLimit = { ok: true; bytes: number } | { ok: false; error: string };
export type CleanResult = { kind: "done"; note: string } | { kind: "failed"; error: string };

export const usageNoticeOf = (usage: Usage): UsageLimitNotice | null =>
  !usage.limit_level || usage.limit_bytes === null ? null : { level: usage.limit_level, total: usage.total_bytes, limit: usage.limit_bytes };

/** 忽略过 warn 后更高一级 alert 仍要出现；忽略过 alert 后本会话不再提醒。 */
export const usageNoticeVisible = (level: SizeTier | null, dismissed: SizeTier | null): boolean =>
  !!level && !(dismissed === "alert" || dismissed === level);

export const usageLimitText = (level: "warn" | "alert", total: number, limit: number) =>
  level === "alert"
    ? `用量已满（${formatBytes(total)} / 上限 ${formatBytes(limit)}），生成不受影响。`
    : `用量接近上限（${formatBytes(total)} / 上限 ${formatBytes(limit)}），生成不受影响。`;

export const limitDraftOf = (bytes: number | null): string =>
  bytes === null ? "" : String(Math.round((bytes / MIB) * 100) / 100);

export function parseLimitDraft(draft: string): ParsedLimit {
  const text = draft.trim();
  if (!text) return { ok: true, bytes: 0 };
  const value = Number(text);
  if (!Number.isFinite(value) || value < 0) return { ok: false, error: "容量提醒阈值要填非负数字（MiB）" };
  const bytes = Math.round(value * MIB);
  if (!Number.isSafeInteger(bytes)) return { ok: false, error: "容量提醒阈值太大" };
  return { ok: true, bytes };
}

export const unreferencedBytes = (dirs: readonly UsageCandidate[]): number => dirs.reduce((n, d) => n + d.bytes, 0);
export const unreferencedSummary = (dirs: readonly UsageCandidate[]): string =>
  dirs.length === 0 ? "没有未引用任务目录" : `${dirs.length} 个未引用任务目录，共 ${formatBytes(unreferencedBytes(dirs))}`;
export const cleanupNote = (result: { moved: UsageCandidate[]; skipped: string[] }): string => {
  const moved = `已把 ${result.moved.length} 个任务目录移入回收区`;
  return result.skipped.length ? `${moved}；${result.skipped.length} 个已不符合条件，未动` : moved;
};
export const canClean = (usage: Usage | null, busy: boolean): boolean =>
  !!usage && !busy && !usage.unreadable_board && (usage.unreferenced?.length ?? 0) > 0;
export const unreadableNotice = (board: string): string =>
  `画板读不懂（${board}），为避免误删暂不清理；仍被画板引用的结果不会按时间清理。`;
export const usageBreakdown = (usage: Usage): string =>
  `画板 ${formatBytes(usage.boards_bytes)}；设置与缓存 ${formatBytes(usage.meta_bytes)}；最后访问 ${new Date(usage.last_access * 1000).toLocaleString()}`;
export const usageByDate = (usage: Usage): string =>
  usage.by_date.length === 0 ? "还没有任务目录" : usage.by_date.map((d) => `${d.date}：${formatBytes(d.bytes)}`).join("；");

export async function cleanUnreferenced(port: Pick<UsagePort, "cleanupUnreferenced">, usage: Usage | null): Promise<CleanResult> {
  if (!usage?.unreferenced) return { kind: "done", note: "" };
  try {
    return { kind: "done", note: cleanupNote(await port.cleanupUnreferenced(usage.unreferenced.map((d) => d.dir))) };
  } catch (e) {
    return { kind: "failed", error: errorText(e) };
  }
}
