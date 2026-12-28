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
import { isCanvasOverlayTarget } from "../shell/pageInput";

interface Options {
  wrapper: RefObject<HTMLDivElement | null>;
  boardRef: RefObject<Board>;
  selectedRef: RefObject<ReadonlySet<string>>;
  dialogOpen: RefObject<boolean>;
  modalOpen?: boolean;
  onUndo: () => void;
  onRedo: () => void;
  onOpenMenu: (client: { x: number; y: number }) => void;
  toast: (message: string) => void;
  port: ShellPort;
}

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

function shortcutContextOf(e: KeyboardEvent, opts: Options) {
  const connected = !!opts.wrapper.current?.isConnected;
  return {
    editable: opts.port.ui.isEditableTarget(e.target) || isCanvasOverlayTarget(e.target),
    connected,
    dialogOpen: opts.dialogOpen.current,
    modalOpen: opts.modalOpen ?? false,
    selectedCount: opts.selectedRef.current.size,
  };
}

function copyImageToClipboard(path: string, format: string, port: ShellPort, toast: (message: string) => void): void {
  const absPath = resolveFromRoot(port.userRoot, path);
  void port.media
    .copyImage(absPath, format)
    .then((result) => {
      if (!result.ok) toast(imageCopyFailureText(result.reason, result.detail));
    })
    .catch((error) => toast(imageCopyFailureText(errorText(error))));
}

function copyNodesToClipboard(board: Board, selectedIds: string[], port: ShellPort, toast: (message: string) => void): boolean {
  const clip = copySelection(board, selectedIds);
  writeClipboard(clip);
  if (!clip.nodes.length) return false;
  void port.media.copyText(nodeMarker(clip.nodes.length)).catch(() => toast(PASTE_TEXT.markerUnwritable));
  return true;
}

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

function copyShortcut(e: KeyboardEvent, opts: Options): void {
  if (hasSelectedText()) return;
  if (executeCopySelection(opts.boardRef.current, [...opts.selectedRef.current], opts.port, opts.toast)) {
    e.preventDefault();
  }
}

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
