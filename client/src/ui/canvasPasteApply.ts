import { dispatchClipboardPaste, type ClipboardContent, type ClipboardNotice, type ClipboardPasteAction } from "../core/clipboardDispatch";
import type { BoardChange } from "../core/edit";
import type { Clip } from "../core/iterate";
import type { PasteAction, PastePos, PasteRefusal } from "../core/pageInput";

export interface PastePlacement { pointer: { x: number; y: number } | null; center(): { x: number; y: number }; toFlow(client: { x: number; y: number }): { x: number; y: number } }
export interface PasteUiState { readOnly: boolean; modal: boolean; textFocus: boolean; hasNodeClip: boolean; at: PastePos }

export function pastePosition(placement: PastePlacement): PastePos {
  const at = placement.pointer ? placement.toFlow(placement.pointer) : placement.center();
  return [Math.round(at.x), Math.round(at.y)];
}

export const decideClipboardPaste = (content: ClipboardContent, context: PasteUiState): ClipboardPasteAction =>
  dispatchClipboardPaste(content, { board: true, ...context });

export type PasteEffect =
  | { kind: "pass" }
  | { kind: "toast"; text: string }
  | { kind: "importImages"; files: File[]; at: [number, number] }
  | { kind: "pasteNodes"; clip: Clip }
  | { kind: "pastePromptParams"; text: string; at: [number, number] }
  | { kind: "swallow" };

export function pasteEffect(
  action: PasteAction | ClipboardPasteAction,
  deps: { images: () => File[]; readClipboard: () => Clip | null; refuseText: (r: PasteRefusal) => string; noticeText: (n: ClipboardNotice) => string },
): PasteEffect {
  if (action.kind === "pass") return { kind: "pass" };
  if (action.kind === "refuse") return { kind: "toast", text: deps.refuseText(action.reason) };
  if (action.kind === "notice") return { kind: "toast", text: deps.noticeText(action.notice) };
  if (action.kind === "importImages") {
    const files = deps.images();
    return files.length ? { kind: "importImages", files, at: action.at } : { kind: "swallow" };
  }
  if (action.kind === "pastePromptParams") return { kind: "pastePromptParams", text: action.text, at: action.at };
  const clip = deps.readClipboard();
  return clip?.nodes.length ? { kind: "pasteNodes", clip } : { kind: "swallow" };
}

export interface PasteSinks {
  toast: (message: string) => void;
  importPastedImages: (files: File[], at: { x: number; y: number }) => void;
  apply: (change: BoardChange) => void;
  writeClipboard: (clip: Clip) => void;
}

export function applyPasteEffect(effect: PasteEffect, sinks: PasteSinks): boolean {
  if (effect.kind === "pass") return false;
  if (effect.kind === "toast") sinks.toast(effect.text);
  else if (effect.kind === "importImages") sinks.importPastedImages(effect.files, { x: effect.at[0], y: effect.at[1] });
  else if (effect.kind === "pastePromptParams") sinks.apply({ kind: "pastePromptParams", text: effect.text, at: effect.at });
  else if (effect.kind === "pasteNodes") {
    sinks.apply({ kind: "paste", clip: effect.clip });
    sinks.writeClipboard(effect.clip);
  }
  return true;
}
