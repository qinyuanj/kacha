// 数据根迁移的纯逻辑：阻断判定、路径重映射、结局文案与确认文案。不碰端口与 DOM。
import type { UiState } from "../../core/uiState";

/** 迁移前要问的三件事：有没有在途任务、打包是否在跑、是不是已经在迁移。 */
export interface MoveGuard {
  /** 在途生成任务数（读图中、排队、执行、退避）。 */
  pending: number;
  /** 画板包导入 / 导出是否在跑。 */
  packBusy: boolean;
  /** 这一次点击是否已经在迁移中（按钮防重入与提交阻断）。 */
  moving: boolean;
}

export const DATA_ROOT_BLOCKED_TOAST = "正在迁移数据位置，请等它结束";
export const DATA_ROOT_UNSAVED_MESSAGE = "仍有未保存的画板改动，请先保存后再迁移数据位置";

/** 不能开始迁移的原因；能开始返回 null。 */
export function moveBlockedReason(guard: MoveGuard): string | null {
  if (guard.moving) return "正在迁移数据位置";
  if (guard.pending > 0) return `还有 ${guard.pending} 个任务没结束；等它们跑完或取消后再迁移`;
  if (guard.packBusy) return "正在导入或导出画板包；等它结束再迁移";
  return null;
}

const norm = (p: string) => p.replace(/[\\/]+/g, "/").replace(/\/+$/, "").toLowerCase();

/** 把数据根内的绝对路径从旧位置换到新位置；根外的路径原样保留。 */
export function remapPath(path: string, fromRoot: string, toRoot: string): string {
  const from = norm(fromRoot);
  const target = norm(path);
  if (target === from) return toRoot;
  if (!target.startsWith(`${from}/`)) return path;
  const rest = path.replace(/[\\/]+/g, "/").slice(from.length + 1);
  const sep = /^[a-zA-Z]:[\\/]/.test(toRoot) ? "\\" : "/";
  return [toRoot.replace(/[\\/]+$/, ""), ...rest.split("/")].join(sep);
}

/** 迁移后界面状态里的路径跟着换位置：只改与数据根相关的两类字段，其余偏好原样保留。 */
export function remapUiState(state: UiState, fromRoot: string, toRoot: string): UiState {
  return {
    ...state,
    open_boards: state.open_boards.map((p) => remapPath(p, fromRoot, toRoot)),
    active_board: state.active_board ? remapPath(state.active_board, fromRoot, toRoot) : null,
  };
}

/** 迁移结局的说法：成功说清新位置与文件数，取消是中性说明，失败给底层原因。 */
export function moveMessageOf(outcome: { kind: "moved"; root: string; files: number } | { kind: "cancelled" } | { kind: "failed"; message: string }): string {
  if (outcome.kind === "moved") return `已迁移 ${outcome.files} 个文件到 ${outcome.root}`;
  if (outcome.kind === "cancelled") return "已取消迁移；数据仍在原来的位置";
  return outcome.message;
}

export function confirmTextOf(target: string): string {
  return `把本机数据迁到 ${target}？\n\n数据会完整复制到新位置，确认无误后再切换；旧位置会保留不动。`;
}
