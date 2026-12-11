// 画板工具栏的按钮文字与悬浮提示。
export const NO_BOARD = "没有打开的画板";
export const RUN_HINT = "有选中时只运行选中子图，否则运行整个画板中需要运行的任务";

export const toolbarHint = (disabled: boolean, text: string): string => (disabled ? NO_BOARD : text);
export const selectedLabel = (selectedCount: number): string => (selectedCount > 0 ? "选中" : "");
export const undoHint = (undoLabel: string | null): string => (undoLabel ? `撤销 ${undoLabel}（Ctrl+Z）` : "没有可撤销的操作");
export const redoHint = (redoLabel: string | null): string => (redoLabel ? `重做 ${redoLabel}（Ctrl+Shift+Z）` : "没有可重做的操作");
