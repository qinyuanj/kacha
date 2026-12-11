import type { ConnectionState, Edge, ReactFlowProps } from "@xyflow/react";
import { isVideoResult, type Board } from "../core/board";
import type { CapabilityTable } from "../core/capabilities";
import { menuItems, selectionForMenu, type BoardAction, type MenuFacts, type MenuItem, type MenuTarget } from "../core/contextMenu";
import { readOnlyMenu } from "../core/archive";
import { errorText } from "../core/errors";
import { canConnect, type Connection } from "../core/graph";
import type { HoverInfo } from "../core/hoverInfo";
import { resolveFromRoot } from "../core/paths";
import { dragKind, type DragFrom, type DragState } from "../core/ports";

import type { CSSProperties } from "react";
import type { SaveCopyOutcome } from "../shell/port";
import { SAVE_TEXT } from "./boardText";
import { canvasFlowProps } from "./canvasPoint";
import { edgeIdOf } from "./canvasPoint";
import type { CanvasMenuState, MenuOpenEvent } from "./useCanvasOverlaysState";

export function dragFromOf(c: ConnectionState): DragFrom | null {
  if (!c.inProgress) return null;
  return { nodeId: c.fromHandle.nodeId, handleId: c.fromHandle.id ?? "", type: c.fromHandle.type };
}

export function blockNativeContextMenu(isEditable: (target: EventTarget | null) => boolean, e: { target: EventTarget | null; preventDefault: () => void }): void {
  if (!isEditable(e.target)) e.preventDefault();
}

export function menuViewFor(readOnly: boolean): (items: MenuItem[]) => MenuItem[] {
  return readOnly ? readOnlyMenu : (items) => items;
}

export function menuEntriesOf(
  menu: CanvasMenuState | null,
  factsOf: (selected: ReadonlySet<string>) => MenuFacts,
  selected: ReadonlySet<string>,
  view: (items: MenuItem[]) => MenuItem[],
): MenuItem[] {
  if (!menu) return [];
  return view(menuItems(menu.target, factsOf(selectionOfMenuTarget(menu.target, selected))));
}

function selectionOfMenuTarget(target: MenuTarget, selected: ReadonlySet<string>): ReadonlySet<string> {
  return target.kind === "node" ? selectionForMenu(selected, target.nodeId) : selected;
}

export function isOverlayBlocked(dialogOpen: boolean, modalOpen: boolean): boolean {
  return dialogOpen || modalOpen;
}

export function pruneMeasured<T>(measured: Record<string, T>, nodes: readonly { id: string }[]): Record<string, T> {
  const keys = Object.keys(measured);
  if (keys.length === 0) return measured;
  const live = new Set(nodes.map((n) => n.id));
  if (keys.every((id) => live.has(id))) return measured;
  return Object.fromEntries(keys.filter((id) => live.has(id)).map((id) => [id, measured[id]]));
}

export function deleteKeyCodeFor(overlayBlocked: boolean, readOnly: boolean): ReactFlowProps["deleteKeyCode"] {
  return overlayBlocked || readOnly ? null : canvasFlowProps.deleteKeyCode ?? null;
}

export function connectionLineStyle(board: Board, drag: DragState | null): CSSProperties | undefined {
  return drag ? { stroke: `var(--port-${dragKind(board, drag.from)})` } : undefined;
}

export function toConnection(c: { source: string; sourceHandle?: string | null; target: string; targetHandle?: string | null }): Connection {
  return { source: c.source, sourceHandle: c.sourceHandle ?? "", target: c.target, targetHandle: c.targetHandle ?? "" };
}

export function connectionAllowed(board: Board, table: CapabilityTable, locked: ReadonlySet<string>, c: Edge | { source: string; sourceHandle?: string | null; target: string; targetHandle?: string | null }): boolean {
  return !locked.has(c.target) && canConnect(board, table, toConnection(c)).ok;
}

export function edgeHoverMove(
  e: { buttons: number; clientX: number; clientY: number },
  fe: { id: string; data?: unknown },
  hover: { move: (key: string, info: HoverInfo, x: number, y: number) => void },
): void {
  if (e.buttons !== 0 || !fe.data) return;
  hover.move(`edge:${fe.id}`, (fe.data as { hover: HoverInfo }).hover, e.clientX, e.clientY);
}

export async function saveNodeAsOf(
  nodeId: string,
  deps: { board: Board; userRoot: string; toast: (message: string) => void; save: (absPath: string) => Promise<SaveCopyOutcome> },
): Promise<void> {
  const node = deps.board.nodes.find((n) => n.id === nodeId);
  if (node?.type !== "reference" && node?.type !== "result") return;
  try {
    const outcome = await deps.save(resolveFromRoot(deps.userRoot, node.path));
    if (outcome.kind === "cancelled") return;
    deps.toast(node.type === "result" && isVideoResult(node) ? SAVE_TEXT.videoStarted : SAVE_TEXT.started);
  } catch (e) {
    deps.toast(SAVE_TEXT.failed(errorText(e)));
  }
}

export async function openNodeTaskDirOf(
  nodeId: string,
  deps: { board: Board; userRoot: string; toast: (message: string) => void; openTaskDir: (absPath: string) => Promise<void> },
): Promise<void> {
  const node = deps.board.nodes.find((n) => n.id === nodeId);
  if (node?.type !== "result") return;
  try {
    await deps.openTaskDir(resolveFromRoot(deps.userRoot, node.path));
  } catch (e) {
    deps.toast(SAVE_TEXT.openTaskDirFailed(errorText(e)));
  }
}

export async function pickReferencesOf(
  deps: { pickImages: (multiple: boolean) => Promise<File[]>; importFiles: (files: File[], at: { x: number; y: number }, attach?: { taskId: string; place: "asIs" | "left" }) => Promise<void>; centerPosition: () => { x: number; y: number } },
  at?: { x: number; y: number },
  attachTo?: string,
): Promise<void> {
  const files = await deps.pickImages(!attachTo);
  if (!files.length) return;
  await deps.importFiles(files, at ?? deps.centerPosition(), attachTo ? { taskId: attachTo, place: "asIs" } : undefined);
}

export function pickMenuAction(action: BoardAction, menu: CanvasMenuState | null, commands: CommandTable): void {
  if (!menu) return;
  commands[action]?.(menu.target, menu.at);
}

export type CommandTable = Readonly<Record<BoardAction, ((target: MenuTarget, at?: { x: number; y: number }) => void) | undefined>>;

type MenuEvent = MenuOpenEvent & { target?: EventTarget | null };

type OpenMenu = (e: MenuEvent, target: MenuTarget) => void;

export function openPaneContextMenu(openMenu: OpenMenu, e: MenuEvent): void {
  openMenu(e, { kind: "pane" });
}

export function openNodeContextMenu(openMenu: OpenMenu, isEditable: (target: EventTarget | null) => boolean, e: MenuEvent, nodeId: string): void {
  if (isEditable(e.target ?? null)) return;
  openMenu(e, { kind: "node", nodeId });
}

export function openSelectionContextMenu(openMenu: OpenMenu, e: MenuEvent, ids: readonly { id: string }[]): void {
  const first = ids[0];
  if (first) openMenu(e, { kind: "node", nodeId: first.id });
}

export function openEdgeMenu(openMenu: OpenMenu, board: Board, e: MenuEvent, edgeId: string): void {
  const target = board.edges.find((be) => edgeIdOf(be) === edgeId);
  if (target) openMenu(e, { kind: "edge", edge: target });
}
