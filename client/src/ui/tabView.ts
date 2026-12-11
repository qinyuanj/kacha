// 标签页的纯函数判定。
import { basename } from "../core/paths";
import type { Session } from "./useBoardSessions";

export const tabTitleOf = (s: Session): string => (s.status === "ok" ? s.board.title : basename(s.path));
export const tabClassOf = (s: Session, activeKey: string | null): string =>
  `tab ${s.key === activeKey ? "tab-active" : ""} ${s.status !== "ok" || s.saveError ? "tab-bad" : ""}`;
export const canRename = (s: Session): boolean => s.status === "ok";
export const renameDraftOf = (s: Session): string | null => (s.status === "ok" ? s.board.title : null);
export const renameKeyOf = (key: string): "commit" | "cancel" | null => (key === "Enter" ? "commit" : key === "Escape" ? "cancel" : null);
export const tabPackMenu = (s: Session): { label: string; disabledReason: string | null }[] => [
  { label: "导出画板包…", disabledReason: s.status === "ok" ? null : "画板无法打开，不能导出" },
];
