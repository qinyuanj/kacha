// 画板列表视图判定与确认动作。
import { BOARD_EXTENSION } from "../core/board";
import { bySizeDescending, sizeTier, type SizeTier } from "../core/boardSize";
import { errorText } from "../core/errors";
import type { BoardListEntry, BoardListing } from "../shell/port";

export interface PendingAction { entry: BoardListEntry; busy: boolean; error: string | null }
interface BoardRow { entry: BoardListEntry; title: string; isOpen: boolean; tier: SizeTier | null; archived: boolean }

export function boardGroups(listing: BoardListing | null, manage: boolean): { editable: BoardListEntry[]; archived: BoardListEntry[] } {
  const boards = listing?.boards ?? [];
  const sorted = manage ? bySizeDescending(boards) : boards;
  return { editable: sorted.filter((b) => !b.archived), archived: sorted.filter((b) => b.archived) };
}

export const boardRow = (entry: BoardListEntry, openPaths: readonly string[], listing: BoardListing | null): BoardRow => ({
  entry,
  title: entry.name.slice(0, -BOARD_EXTENSION.length),
  isOpen: openPaths.includes(entry.path),
  tier: listing ? sizeTier(entry.bytes, listing.size_lines) : null,
  archived: entry.archived,
});

export const slotsFull = (listing: BoardListing | null): boolean => !!listing && listing.slots.used >= listing.slots.total;
export const overSlots = (listing: BoardListing | null): boolean => !!listing && listing.slots.used > listing.slots.total;
export const listTitle = (manage: boolean, manageTitle: string): string => (manage ? manageTitle : "画板列表");
export const listDescription = (manage: boolean): string =>
  manage
    ? "按画板体量从大到小排列。删除画板不会删除任务目录中的图片；请先备份数据根。"
    : "画板保存在这台电脑的数据根中；更换 API 密钥不会改变已有画板。";

export async function runConfirm(pending: PendingAction | null, run: (entry: BoardListEntry) => Promise<void>): Promise<{ ok: true } | { ok: false; error: string }> {
  if (!pending || pending.busy) return { ok: false, error: "" };
  try { await run(pending.entry); return { ok: true }; }
  catch (e) { return { ok: false, error: errorText(e) }; }
}

export async function runArchivedAction(action: (path: string) => Promise<string | null>, entry: BoardListEntry): Promise<string | null> {
  try { return await action(entry.path); }
  catch (e) { return errorText(e); }
}
