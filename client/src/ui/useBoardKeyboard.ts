// 画板快捷键的挂载点：判定在 canvasKeyboard（纯逻辑），这里把 window 的 keydown 接上撤销 / 重做 / 复制。
// 粘贴不在这里：键盘事件里拦默认行为会连 paste 事件一起压掉，粘贴改由 canvasPaste 的页面级 paste 接管（#96）。
import { useEffect, type RefObject } from "react";
import type { Board } from "../core/board";
import { errorText } from "../core/errors";
import { copySelection } from "../core/iterate";
import { nodeMarker } from "../core/pageInput";
import { resolveFromRoot } from "../core/paths";
import type { ShellPort } from "../shell/port";
import { PASTE_TEXT } from "./boardText";
import { copyOutcome } from "./copySelection";
import { imageCopyFailureText } from "./copySelection";
import { isMenuShortcut, shortcutCommand, writeClipboard, type ShortcutCommand } from "./canvasKeyboard";

interface Options {
  /** 画布根元素：还没挂上 / 已卸载时快捷键不作用（画板正在换掉的那一刻）。 */
  wrapper: RefObject<HTMLDivElement | null>;
  /** 当前画板：复制的来源。 */
  boardRef: RefObject<Board>;
  /** 选区的同步视图：Ctrl / ⌘+C 复制它。 */
  selectedRef: RefObject<ReadonlySet<string>>;
  /** 画布内弹层（预览、上下文菜单）开着时快捷键不作用于背后的画板。 */
  dialogOpen: RefObject<boolean>;
  /** 页面级模态（设置、画板列表、确认框等）开着时同样不作用于背后的画板（#268）。 */
  modalOpen?: boolean;
  onUndo: () => void;
  onRedo: () => void;
  /** Shift+F10 / 菜单键：在画布中心打开画板菜单。 */
  onOpenMenu: (client: { x: number; y: number }) => void;
  toast: (message: string) => void;
  /** 壳端口：系统剪贴板读写与图片地址。 */
  port: ShellPort;
}

/** 键盘事件 → 判定输入：preventDefault 交给判定按原时机调用。 */
function keyInputOf(e: KeyboardEvent) {
  return {
    key: e.key,
    ctrlKey: e.ctrlKey,
    metaKey: e.metaKey,
    altKey: e.altKey,
    shiftKey: e.shiftKey,
    preventDefault: () => e.preventDefault(),
  };
}

/** 判定上下文：焦点在不在输入区、画布是否还挂着、两类弹层、选区大小。 */
function shortcutContextOf(e: KeyboardEvent, opts: Options) {
  const connected = !!opts.wrapper.current?.isConnected;
  return {
    editable: opts.port.ui.isEditableTarget(e.target),
    connected,
    dialogOpen: opts.dialogOpen.current,
    modalOpen: opts.modalOpen ?? false,
    selectedCount: opts.selectedRef.current.size,
  };
}

/**
 * 复制图片（#130）：把这张图写进系统剪贴板。
 *
 * 失败只说一句话并指向「另存为…」，不改画板、不新增节点、不构成撤销步，
 * 也不碰应用内的节点剪贴板（ADR 0021 / 0023）。
 */
function copyImageToClipboard(path: string, format: string, port: ShellPort, toast: (message: string) => void): void {
  const absPath = resolveFromRoot(port.userRoot, path);
  void port.media
    .copyImage(absPath, format)
    .then((result) => {
      if (!result.ok) toast(imageCopyFailureText(result.reason, result.detail));
    })
    .catch((error) => toast(imageCopyFailureText(errorText(error))));
}

/** 复制节点：写应用内剪贴板与系统剪贴板里的节点标记（#96）。返回是否写入了节点。 */
function copyNodesToClipboard(board: Board, selectedIds: string[], port: ShellPort, toast: (message: string) => void): boolean {
  const clip = copySelection(board, selectedIds);
  writeClipboard(clip);
  if (!clip.nodes.length) return false;
  // 同时向系统剪贴板写一段节点标记（#96）：Ctrl+V 靠它分辨该粘节点还是该落一张剪贴板里的图。
  // 写不进去时粘贴节点会失效，所以给一句话和一条可用的替代动作，而不是静默失败。
  void port.media.copyText(nodeMarker(clip.nodes.length)).catch(() => toast(PASTE_TEXT.markerUnwritable));
  return true;
}

/**
 * 执行一次画板复制（Ctrl+C 与右键菜单「复制」共用）：
 * 单选一张参考图或结果图 → 复制图片；其余非空选区 → 复制节点并写系统标记。
 * 返回 true 表示已处理（键盘通道据此拦掉浏览器原生复制）。
 */
export function executeCopySelection(board: Board, selectedIds: string[], port: ShellPort, toast: (message: string) => void): boolean {
  const outcome = copyOutcome(board, selectedIds);
  if (outcome.kind === "nothing") return false;
  if (outcome.kind === "image") {
    copyImageToClipboard(outcome.path, outcome.format, port, toast);
    return true;
  }
  return copyNodesToClipboard(board, selectedIds, port, toast);
}

function hasSelectedText(): boolean {
  return (window.getSelection()?.toString() ?? "").length > 0;
}

/**
 * 复制：Ctrl+C 的语义只看选区（#98 / #130），判定在 copySelection（纯逻辑），这里只执行。
 *
 * 用户已在卡片内选中只读文本（如实际发送载荷 JSON）时，把 Ctrl+C 让给浏览器原生文本复制。
 * 立即拦掉原生复制，避免默认动作在异步写入完成后把刚写好的图片或标记冲掉。
 */
function copyShortcut(e: KeyboardEvent, opts: Options): void {
  if (hasSelectedText()) return;
  if (executeCopySelection(opts.boardRef.current, [...opts.selectedRef.current], opts.port, opts.toast)) {
    e.preventDefault();
  }
}

/** 执行一条命令：撤销 / 重做交给画板会话；复制按目标写图片，或写应用内节点剪贴板与系统标记。 */
function runShortcut(cmd: ShortcutCommand, e: KeyboardEvent, opts: Options): void {
  if (cmd.kind === "undo") return opts.onUndo();
  if (cmd.kind === "redo") return opts.onRedo();
  copyShortcut(e, opts);
}

function canOpenMenu(ctx: ReturnType<typeof shortcutContextOf>): boolean {
  return !ctx.editable && ctx.connected && !ctx.dialogOpen && !ctx.modalOpen;
}

function openMenuShortcut(e: KeyboardEvent, opts: Options): void {
  e.preventDefault();
  const el = opts.wrapper.current!;
  el.focus();
  const rect = el.getBoundingClientRect();
  opts.onOpenMenu({ x: rect.left + rect.width / 2, y: rect.top + rect.height / 2 });
}

/**
 * 画布的键盘快捷键：Ctrl / ⌘+C 按选区复制图片，或记录节点到应用内剪贴板并写系统标记。
 * Ctrl / ⌘+Z 撤销，Ctrl / ⌘+Shift+Z、Ctrl / ⌘+Y 重做；文本框聚焦时交给原生撤销。
 * Ctrl / ⌘+V 不在这里处理：粘贴由页面级 paste 接管（见 canvasPaste）。
 */
export function useBoardKeyboard({ wrapper, boardRef, selectedRef, dialogOpen, modalOpen, onUndo, onRedo, onOpenMenu, toast, port }: Options): void {
  useEffect(() => {
    const opts: Options = { wrapper, boardRef, selectedRef, dialogOpen, modalOpen, onUndo, onRedo, onOpenMenu, toast, port };
    const onKey = (e: KeyboardEvent) => {
      const input = keyInputOf(e);
      const ctx = shortcutContextOf(e, opts);
      if (isMenuShortcut(input) && canOpenMenu(ctx)) return openMenuShortcut(e, opts);
      const cmd = shortcutCommand(input, ctx);
      if (cmd !== null) runShortcut(cmd, e, opts);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onUndo, onRedo, onOpenMenu, toast, wrapper, boardRef, selectedRef, dialogOpen, modalOpen, port]);
}
