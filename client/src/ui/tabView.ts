import { DEFAULT_BOARD_TITLE } from "../core/board";
import { basename } from "../core/paths";
import { ARCHIVE_TEXT } from "./boardText";
import { isReadOnly } from "./boardSessions";
import type { Session } from "./useBoardSessions";

export const tabTitleOf = (s: Session): string => (s.status === "ok" ? s.board.title : basename(s.path));
export const tabClassOf = (s: Session, activeKey: string | null): string =>
  `tab ${s.key === activeKey ? "tab-active" : ""} ${s.status !== "ok" || s.saveError ? "tab-bad" : ""}`;
/** 标签对应的画板在归档目录里（只读）。 */
export const isTabArchived = (s: Session, userRoot: string | null): boolean => isReadOnly(userRoot, s.path);
/** 进入内联改名的草稿：画板打不开时为 null。 */
export const renameDraftOf = (s: Session): string | null => (s.status === "ok" ? s.board.title : null);
/** 改名提交的标题：去首尾空白，空白回落默认标题。 */
export const normalizeTitle = (raw: string): string => raw.trim() || DEFAULT_BOARD_TITLE;
export const renameKeyOf = (key: string): "commit" | "cancel" | null => (key === "Enter" ? "commit" : key === "Escape" ? "cancel" : null);

/** 改名入口被拦的原因：归档只读优先（按调用场景给菜单或提示文案），其次画板打不开或保存异常。 */
const renameBlocked = (s: Session, archived: boolean, archivedText: string): string | null => {
  if (archived) return archivedText;
  if (s.status !== "ok") return "画板无法打开，不能重命名";
  if (s.saveError) return `画板保存异常，不能重命名：${s.saveError}`;
  return null;
};

/** 右键菜单里「重命名」的置灰原因：归档只读优先，其次画板打不开。 */
export const renameDisabledReason = (s: Session, archived: boolean): string | null => renameBlocked(s, archived, ARCHIVE_TEXT.banner);

/** 前置拦阻（双击 / F2）时给用户的提示：归档说只读，打不开说原因；可改名为 null。 */
export const renameBlockedNotice = (s: Session, archived: boolean): string | null => renameBlocked(s, archived, ARCHIVE_TEXT.readOnly);

/** 导出画板包的禁用原因：画板打不开或保存异常。 */
function exportDisabledReason(s: Session): string | null {
  if (s.status !== "ok") return "画板无法打开，不能导出";
  if (s.saveError) return `画板保存异常，不能导出：${s.saveError}`;
  return null;
}

export const tabPackMenu = (s: Session): { label: string; disabledReason: string | null }[] => [
  { label: "导出画板包…", disabledReason: exportDisabledReason(s) },
];

export type TabMenuAction = "rename" | "copy" | "exportPack" | "archive" | "unarchive" | "close" | "closeOthers";

export interface TabMenuItem {
  action: TabMenuAction;
  label: string;
  disabledReason: string | null;
  separatorBefore?: boolean;
}

/** 标签右键菜单：重命名、复制为新画板、导出画板包…、归档 / 取消归档、关闭标签、关闭其他标签。 */
export const tabMenuItems = (s: Session, archived: boolean, hasOthers = true): TabMenuItem[] => [
  { action: "rename", label: "重命名", disabledReason: renameDisabledReason(s, archived) },
  { action: "copy", label: ARCHIVE_TEXT.copy, disabledReason: null },
  { action: "exportPack", ...tabPackMenu(s)[0] },
  archived
    ? { action: "unarchive", label: ARCHIVE_TEXT.unarchive, disabledReason: null, separatorBefore: true }
    : { action: "archive", label: ARCHIVE_TEXT.action, disabledReason: null, separatorBefore: true },
  { action: "close", label: "关闭标签", disabledReason: null, separatorBefore: true },
  { action: "closeOthers", label: "关闭其他标签", disabledReason: hasOthers ? null : "没有其他已打开的画板" },
];
