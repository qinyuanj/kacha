// 存储用量与回收区切片的窄端口契约：切片只认识用量统计、未引用目录清理、提醒上限与回收区操作。
import type { SizeTier } from "../../core/boardSize";

export interface UsageCandidate { dir: string; bytes: number; last_write: number }
export interface Usage {
  total_bytes: number; boards_bytes: number; meta_bytes: number; last_access: number;
  by_date: { date: string; bytes: number }[];
  unreferenced: UsageCandidate[] | null; unreadable_board: string | null;
  limit_bytes: number | null; limit_level: SizeTier | null;
}
export interface RecycleEntry { id: string; dir: string; bytes: number; cleaned_at: number; location: string; expired: boolean }
export interface CleanupResult { ok: boolean; kind: string; message: string; moved: UsageCandidate[]; skipped: string[]; failed: string[] }

/** 存储用量切片的唯一外部能力端口；不暴露整棵 ShellPort。 */
export interface UsagePort {
  usage(): Promise<Usage>;
  cleanupUnreferenced(dirs: string[]): Promise<CleanupResult>;
  setLimit(bytes: number): Promise<void>;
  recycle(): Promise<RecycleEntry[]>;
  restore(id: string): Promise<void>;
  purgeExpired(): Promise<void>;
}
