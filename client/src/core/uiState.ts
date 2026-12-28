// 本机界面偏好：恢复画板标签页、记住用户上次看过的版本（「已更新」提示条用）与模型收藏。
// 旧桌面版遗留的 window 字段读取时忽略，下次写回即去掉；未知的新偏好字段原样保留。
import { normalizeFavoriteModels } from "./modelFavorites";

export interface UiState {
  open_boards: string[];
  active_board: string | null;
  /** 用户上次确认看过更新说明的版本；旧文件或新用户没有该字段。 */
  last_seen_version?: string;
  /** 本机收藏的完整来源模型标识；暂时不可用的收藏也保留，由选择器按当前候选隐藏。 */
  favorite_models?: string[];
  /** 本版本不认识的顶层偏好字段，写回时原样保留。 */
  extra?: Record<string, unknown>;
}

export const DEFAULT_UI_STATE: UiState = { open_boards: [], active_board: null };

export function parseUiState(text: string | null): UiState {
  if (text === null) return DEFAULT_UI_STATE;
  try {
    const raw = JSON.parse(text);
    const boardsOk = Array.isArray(raw.open_boards) && raw.open_boards.every((p: unknown) => typeof p === "string");
    if (!boardsOk) return DEFAULT_UI_STATE;
    const open: string[] = raw.open_boards;
    const active = open.includes(raw.active_board) ? raw.active_board : (open[0] ?? null);
    const state: UiState = { open_boards: open, active_board: active };
    if (typeof raw.last_seen_version === "string") state.last_seen_version = raw.last_seen_version;
    const favorites = normalizeFavoriteModels(raw.favorite_models);
    if (favorites.length > 0) state.favorite_models = favorites;
    const { open_boards: _open, active_board: _active, last_seen_version: _version, favorite_models: _favorites, window: _window, ...extra } = raw;
    if (Object.keys(extra).length > 0) state.extra = extra;
    return state;
  } catch {
    return DEFAULT_UI_STATE;
  }
}

export function serializeUiState(state: UiState): string {
  const { extra, favorite_models, ...known } = state;
  const favorites = normalizeFavoriteModels(favorite_models);
  return `${JSON.stringify({
    ...(extra ?? {}),
    ...known,
    ...(favorites.length > 0 ? { favorite_models: favorites } : {}),
  }, null, 2)}\n`;
}
