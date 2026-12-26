import { PASTE_OFFSET, type Clip } from "../core/iterate";
import { isTrackpadPan, nudgeDelta, type WheelLike } from "../core/selection";

let clipboard: Clip | null = null;
export const readClipboard = (): Clip | null => clipboard;
export const writeClipboard = (clip: Clip | null): void => { clipboard = clip; };

export const nextPasteClip = (clip: Clip): Clip => ({
  ...clip,
  nodes: clip.nodes.map((n) => ({ ...n, pos: [n.pos[0] + PASTE_OFFSET, n.pos[1] + PASTE_OFFSET] as [number, number] })),
});

export function placeClipAt(clip: Clip, at: [number, number]): Clip {
  if (!clip.nodes.length) return clip;
  const dx = Math.round(at[0]) - Math.min(...clip.nodes.map((n) => n.pos[0])) - PASTE_OFFSET;
  const dy = Math.round(at[1]) - Math.min(...clip.nodes.map((n) => n.pos[1])) - PASTE_OFFSET;
  return { ...clip, nodes: clip.nodes.map((n) => ({ ...n, pos: [n.pos[0] + dx, n.pos[1] + dy] as [number, number] })) };
}

interface ShortcutInput { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; preventDefault: () => void }
interface ShortcutContext { editable: boolean; connected: boolean; dialogOpen: boolean; modalOpen: boolean; selectedCount: number }
export type ShortcutCommand = { kind: "undo" } | { kind: "redo" } | { kind: "copy" };

export const isMenuShortcut = (e: ShortcutInput): boolean =>
  !(e.ctrlKey || e.metaKey || e.altKey) && ((e.shiftKey && e.key === "F10") || e.key === "ContextMenu" || e.key === "Apps");

function historyCommandOf(key: string, shiftKey: boolean): { kind: "undo" } | { kind: "redo" } | null {
  if (key === "z") return shiftKey ? { kind: "redo" } : { kind: "undo" };
  return key === "y" && !shiftKey ? { kind: "redo" } : null;
}

const modOnly = (e: ShortcutInput) => (e.ctrlKey || e.metaKey) && !e.altKey;
const copyOf = (e: ShortcutInput, ctx: ShortcutContext): ShortcutCommand | null =>
  e.key.toLowerCase() === "c" && ctx.selectedCount > 0 ? { kind: "copy" } : null;

export function shortcutCommand(e: ShortcutInput, ctx: ShortcutContext): ShortcutCommand | null {
  if (!modOnly(e) || ctx.editable || !ctx.connected) return null;
  const blocked = ctx.dialogOpen || ctx.modalOpen;
  const history = historyCommandOf(e.key.toLowerCase(), e.shiftKey);
  if (history) { e.preventDefault(); return blocked ? null : history; }
  if (e.shiftKey || blocked) return null;
  return copyOf(e, ctx);
}

export interface KeyInput { key: string; ctrlKey: boolean; metaKey: boolean; altKey: boolean; shiftKey: boolean; defaultPrevented: boolean }
export interface KeyContext { selected: readonly string[]; connectionInProgress: boolean }
export type CanvasKeyCommand =
  | { kind: "nudge"; ids: string[]; delta: [number, number] }
  | { kind: "editRegion"; id: string }
  | { kind: "fitView" } | { kind: "actualSize" } | { kind: "zoomIn" } | { kind: "zoomOut" } | { kind: "duplicate" } | { kind: "clearSelection" }
  | null;

const MOD_KEYS: Record<string, CanvasKeyCommand> = {
  "0": { kind: "fitView" }, "1": { kind: "actualSize" }, "=": { kind: "zoomIn" }, "+": { kind: "zoomIn" }, "-": { kind: "zoomOut" }, j: { kind: "duplicate" },
};
const arrowNudge = (e: KeyInput, ctx: KeyContext, mod: boolean): CanvasKeyCommand => {
  const delta = mod || e.altKey ? null : nudgeDelta(e.key, e.shiftKey);
  return delta && ctx.selected.length ? { kind: "nudge", ids: [...ctx.selected], delta } : null;
};
const escClear = (e: KeyInput, ctx: KeyContext): CanvasKeyCommand =>
  e.key === "Escape" && !ctx.connectionInProgress ? { kind: "clearSelection" } : null;
const regionShortcut = (e: KeyInput, ctx: KeyContext): CanvasKeyCommand =>
  !e.shiftKey && e.key.toLowerCase() === "r" && ctx.selected.length === 1 && !ctx.connectionInProgress
    ? { kind: "editRegion", id: ctx.selected[0] }
    : null;

export function canvasKeyCommand(e: KeyInput, ctx: KeyContext): CanvasKeyCommand {
  const mod = e.ctrlKey || e.metaKey;
  const nudge = arrowNudge(e, ctx, mod);
  if (nudge) return nudge;
  if (e.defaultPrevented) return null;
  if (mod && !e.altKey && !e.shiftKey) return MOD_KEYS[e.key.toLowerCase()] ?? null;
  if (mod || e.altKey) return null;
  return escClear(e, ctx) ?? regionShortcut(e, ctx);
}

export const wheelPansCanvas = (e: WheelLike, inNoWheel: boolean): boolean => isTrackpadPan(e) && !inNoWheel;
export const pointerKeepsSelection = (shiftKey: boolean, onPane: boolean): boolean => shiftKey && onPane;
