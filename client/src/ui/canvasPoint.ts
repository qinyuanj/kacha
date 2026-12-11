// 画布坐标、DOM 落点、React Flow 固定配置、连线与主题映射。
import { SelectionMode, type BackgroundProps, type Edge, type MiniMapProps, type ReactFlowProps } from "@xyflow/react";
import type { Board, BoardEdge } from "../core/board";
import { edgeHoverInfo } from "../core/hoverInfo";
import { edgeClassName } from "../core/ports";
import type { EffectiveTheme } from "../core/theme";
import { REGION_TEXT } from "./boardText";

export const ZOOM_DURATION_MS = 200;

export const canvasFlowProps: Partial<ReactFlowProps> = {
  selectionOnDrag: true,
  selectionMode: SelectionMode.Partial,
  selectionKeyCode: null,
  multiSelectionKeyCode: "Shift",
  panOnDrag: [1, 2],
  panActivationKeyCode: "Space",
  zoomOnScroll: true,
  zoomOnPinch: true,
  zoomOnDoubleClick: false,
  deleteKeyCode: ["Delete", "Backspace"],
  disableKeyboardA11y: true,
};

export const edgeIdOf = (e: BoardEdge) => `${e.from.join(":")}->${e.to.join(":")}`;
export const posOf = (p: { x: number; y: number }): [number, number] => [Math.round(p.x), Math.round(p.y)];
export const canvasClassName = (drag: boolean): string => (drag ? "canvas connecting" : "canvas");

export function clientPointOf(event: MouseEvent | TouchEvent): { x: number; y: number } {
  if ("changedTouches" in event) {
    const t = event.changedTouches[0];
    return { x: t?.clientX ?? 0, y: t?.clientY ?? 0 };
  }
  return { x: event.clientX, y: event.clientY };
}

export type DropTarget = { kind: "node"; nodeId: string } | { kind: "pane" };

export function dropTargetAt(client: { x: number; y: number }): DropTarget | null {
  const el = document.elementFromPoint(client.x, client.y);
  const nodeId = el?.closest(".react-flow__node")?.getAttribute("data-id");
  if (nodeId) return { kind: "node", nodeId };
  if (!el?.closest(".react-flow") || el.closest(".react-flow__panel, .react-flow__node-toolbar")) return null;
  return { kind: "pane" };
}

export interface CanvasEdgeInput {
  board: Board;
  selectedEdges: ReadonlySet<string>;
  selectedNodes: ReadonlySet<string>;
  lineageEdges: ReadonlySet<BoardEdge>;
  dragging: boolean;
}

export function canvasEdges(input: CanvasEdgeInput): Edge[] {
  return input.board.edges.map((e) => ({
    id: edgeIdOf(e),
    source: e.from[0],
    sourceHandle: e.from[1],
    target: e.to[0],
    targetHandle: e.to[1],
    selected: input.selectedEdges.has(edgeIdOf(e)),
    label: (e.region?.rects.length ?? 0) > 0 ? REGION_TEXT.edgeLabel(e.region!.rects.length) : undefined,
    deletable: !e.system,
    selectable: !e.system,
    className: edgeClassName(e, { lineage: input.lineageEdges.has(e), selecting: input.selectedNodes.size > 0, dragging: input.dragging }),
    data: { hover: edgeHoverInfo(e) },
  }));
}

const BACKGROUND: BackgroundProps = { gap: 20, size: 1.2, color: "var(--rf-dot)", bgColor: "var(--rf-background)" };
const MINIMAP: MiniMapProps = {
  pannable: true, zoomable: true, bgColor: "var(--rf-minimap-bg)", maskColor: "var(--rf-minimap-mask)",
  maskStrokeColor: "var(--rf-controls-border)", maskStrokeWidth: 1, nodeColor: "var(--rf-minimap-node)",
};

export const canvasThemeProps = (theme: EffectiveTheme) => ({ colorMode: theme, background: BACKGROUND, minimap: MINIMAP });
