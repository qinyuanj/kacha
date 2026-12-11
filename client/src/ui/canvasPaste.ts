import { useEffect, useRef, type RefObject } from "react";
import type { BoardChange } from "../core/edit";
import type { ClipboardContent } from "../core/clipboardDispatch";
import type { PasteContext } from "../core/pageInput";
import { clipboardNoticeText, pasteRefusalText, PASTE_TEXT } from "./boardText";
import { nextPasteClip, placeClipAt, readClipboard, writeClipboard } from "./canvasKeyboard";
import { applyPasteEffect, pasteEffect, type PasteSinks } from "./canvasPasteApply";
import { decideClipboardPaste, pastePosition } from "./canvasPasteApply";

interface Options {
  wrapper: RefObject<HTMLDivElement | null>;
  dialogOpen: RefObject<boolean>;
  modalOpen: boolean;
  readOnly: boolean;
  screenToFlowPosition: (client: { x: number; y: number }) => { x: number; y: number };
  centerPosition: () => { x: number; y: number };
  apply: (change: BoardChange) => void;
  toast: (message: string) => void;
  importPastedImages: (files: File[], at: { x: number; y: number }) => void;
  isEditableTarget: (target: EventTarget | null) => boolean;
  readClipboard: () => Promise<ClipboardContent | null>;
}

export interface ExecuteCanvasPasteOptions {
  at: [number, number];
  readOnly: boolean;
  modal: boolean;
  textFocus: boolean;
  explicit?: boolean;
  readClipboard: () => Promise<ClipboardContent | null>;
  apply: (change: BoardChange) => void;
  toast: (message: string) => void;
  importPastedImages: (files: File[], at: { x: number; y: number }) => void;
}

export async function executeCanvasPaste(opts: ExecuteCanvasPasteOptions): Promise<void> {
  const snapshot = await opts.readClipboard().catch(() => null);
  if (!snapshot) {
    opts.toast(PASTE_TEXT.unavailable);
    return;
  }
  const context: PasteContext = {
    board: true,
    readOnly: opts.readOnly,
    modal: opts.modal,
    textFocus: opts.textFocus,
    hasNodeClip: (readClipboard()?.nodes.length ?? 0) > 0,
    at: opts.at,
  };
  const action = decideClipboardPaste(snapshot, context);
  if (opts.explicit && action.kind === "pass") {
    opts.toast(PASTE_TEXT.unsupported);
    return;
  }
  const readClip = () => {
    const clip = readClipboard();
    return clip && opts.explicit ? placeClipAt(clip, opts.at) : clip;
  };
  const effect = pasteEffect(action, {
    images: () => snapshot.images,
    readClipboard: readClip,
    refuseText: pasteRefusalText,
    noticeText: clipboardNoticeText,
  });
  const sinks: PasteSinks = {
    toast: opts.toast,
    importPastedImages: opts.importPastedImages,
    apply: opts.apply,
    writeClipboard: (clip) => writeClipboard(nextPasteClip(clip)),
  };
  applyPasteEffect(effect, sinks);
}

export function useCanvasPaste({
  wrapper,
  dialogOpen,
  modalOpen,
  readOnly,
  screenToFlowPosition,
  centerPosition,
  apply,
  toast,
  importPastedImages,
  isEditableTarget,
  readClipboard: readClipboardPort,
}: Options): void {
  const lastPointer = useRef<{ x: number; y: number } | null>(null);
  const positionOf = useRef(screenToFlowPosition);
  positionOf.current = screenToFlowPosition;
  useEffect(() => {
    const el = wrapper.current;
    if (!el) return;
    const move = (e: PointerEvent) => {
      lastPointer.current = { x: e.clientX, y: e.clientY };
    };
    const leave = () => {
      lastPointer.current = null;
    };
    el.addEventListener("pointermove", move);
    el.addEventListener("pointerleave", leave);
    return () => {
      el.removeEventListener("pointermove", move);
      el.removeEventListener("pointerleave", leave);
    };
  }, [wrapper]);

  useEffect(() => {
    const landing = () =>
      pastePosition({
        pointer: lastPointer.current,
        center: centerPosition,
        toFlow: (client) => positionOf.current(client),
      });

    const onPaste = (event: ClipboardEvent) => {
      if (modalOpen || dialogOpen.current) return;
      if (isEditableTarget(document.activeElement) && (event.clipboardData?.getData("text/plain") ?? "") !== "") return;
      event.preventDefault();
      void executeCanvasPaste({
        at: landing(),
        readOnly,
        modal: modalOpen || dialogOpen.current,
        textFocus: isEditableTarget(document.activeElement),
        readClipboard: readClipboardPort,
        apply,
        toast,
        importPastedImages,
      });
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [apply, centerPosition, dialogOpen, importPastedImages, isEditableTarget, modalOpen, readClipboardPort, readOnly, toast]);
}
