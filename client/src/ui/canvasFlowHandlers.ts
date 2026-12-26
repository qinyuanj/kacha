import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import type { Edge, EdgeChange, Node, NodeChange, Viewport } from "@xyflow/react";
import type { Board } from "../core/board";
import type { CapabilityTable } from "../core/capabilities";
import type { BoardAction } from "../core/contextMenu";
import { cardDropConnection, dragCreateItems } from "../core/dragCreate";
import type { BoardChange, EditResult, EdgeRef } from "../core/edit";
import { canConnect } from "../core/graph";
import { LOCKED_HINT } from "../core/iterate";
import type { DragFrom } from "../core/ports";
import type { BrowserOptions } from "../shell/port";
import type { SelectChange } from "../core/selection";
import { DELETE_TASK_TEXT } from "./boardText";
import { clientPointOf, dropTargetAt, edgeIdOf, type DropTarget } from "./canvasPoint";
import { toConnection } from "./canvasFrame";

type HandleEnd = { nodeId: string; id?: string | null; type: "source" | "target" };

type PlainHandleEnd = { nodeId: string; id?: string | null };

export interface DropState {
  isValid: boolean | null;
  fromHandle: HandleEnd | null;
  toHandle: PlainHandleEnd | null;
  fromNode: unknown;
  toNode: unknown;
}

type ConnectEnds = { source: string; sourceHandle: string | null; target: string; targetHandle: string | null };

type FocusRequest = { nodeId: string; nonce: number };

export interface FlowNav {
  selectNodes: (changes: SelectChange[]) => void;
  selectEdges: (changes: SelectChange[]) => void;
  startDrag: (event: { altKey: boolean }, dragged: Node[], dragId: number) => number;
  stopDrag: (dragId: number) => void;
}

export interface FlowBookkeeping {
  dragId: number;
  dragSeq: number;
  dragCopies: number;
  resizeId: number;
  resizeSeq: number;
  cancelled: string[];
}

export function flowBookkeeping(): FlowBookkeeping {
  return { dragId: 0, dragSeq: 0, dragCopies: 0, resizeId: 0, resizeSeq: 0, cancelled: [] };
}

export interface FlowHandlerDeps {
  board: Board;
  table: CapabilityTable;
  locked: ReadonlySet<string>;
  apply: (change: BoardChange) => void;
  check: (change: BoardChange) => EditResult | null;
  toast: (message: string) => void;
  ask: (message: string, options?: BrowserOptions) => Promise<boolean>;
  onCancelTask: (taskId: string) => void;
  nav: FlowNav;
  setMeasured: Dispatch<SetStateAction<Record<string, { width?: number; height?: number }>>>;
  setSelectedNodes: Dispatch<SetStateAction<ReadonlySet<string>>>;
  onResizingChange?: (resizing: boolean) => void;
  performDragCreate: MutableRefObject<(action: BoardAction, from: DragFrom, at: { x: number; y: number }) => void>;
  screenToFlowPosition: (client: { x: number; y: number }) => { x: number; y: number };
  setCenter: (x: number, y: number, options: { zoom: number; duration: number }) => Promise<boolean>;
  getZoom: () => number;
  wrapper: MutableRefObject<HTMLDivElement | null>;
  measured: Readonly<Record<string, { width?: number; height?: number }>>;
  refs: FlowBookkeeping;
}

interface NodeChangeFacts {
  selects: SelectChange[];
  moves: Map<string, { x: number; y: number }>;
  measured: Map<string, { width?: number; height?: number }>;
  resized: Map<string, { width: number; height: number }>;
  resizeEnded: boolean;
}

function nodeChangeFacts(changes: NodeChange[]): NodeChangeFacts {
  const facts: NodeChangeFacts = { selects: [], moves: new Map(), measured: new Map(), resized: new Map(), resizeEnded: false };
  for (const c of changes) {
    if (c.type === "select") facts.selects.push(c);
    else if (c.type === "position" && c.position) facts.moves.set(c.id, c.position);
    else if (c.type === "dimensions" && c.dimensions) {
      facts.measured.set(c.id, { width: c.dimensions.width, height: c.dimensions.height });
      if (c.resizing) facts.resized.set(c.id, c.dimensions);
      else if (c.resizing === false) facts.resizeEnded = true;
    }
  }
  return facts;
}

function mergeMeasured(deps: FlowHandlerDeps, measured: NodeChangeFacts["measured"]): void {
  deps.setMeasured((m) => {
    let next = m;
    for (const [id, dims] of measured) {
      if (next[id]?.width === dims.width && next[id]?.height === dims.height) continue;
      next = { ...next, [id]: dims };
    }
    return next;
  });
}

function applyResize(deps: FlowHandlerDeps, facts: NodeChangeFacts): void {
  if (!deps.refs.resizeId) deps.refs.resizeId = ++deps.refs.resizeSeq;
  const at = new Map([...facts.resized.keys()].flatMap((id) => (facts.moves.has(id) ? [[id, facts.moves.get(id)!] as const] : [])));
  facts.resized.forEach((_, id) => facts.moves.delete(id));
  const boxes = [...facts.resized].map(([id, { width, height }]) => {
    const p = at.get(id);
    return { id, width, height, pos: p ? ([p.x, p.y] as [number, number]) : null };
  });
  deps.apply({ kind: "resize", resize: deps.refs.resizeId, boxes });
}

function applyMove(deps: FlowHandlerDeps, moves: NodeChangeFacts["moves"]): void {
  const drag = deps.refs.dragId ? { id: deps.refs.dragId, copies: deps.refs.dragCopies } : null;
  deps.apply({ kind: "move", moves: [...moves].map(([id, p]) => [id, [p.x, p.y]]), drag });
}

function nodesChangeAction(deps: FlowHandlerDeps): (changes: NodeChange[]) => void {
  return (changes) => {
    const facts = nodeChangeFacts(changes);
    deps.nav.selectNodes(facts.selects);
    if (facts.measured.size) mergeMeasured(deps, facts.measured);
    if (facts.resizeEnded) {
      deps.refs.resizeId = 0;
      deps.onResizingChange?.(false);
    }
    if (facts.resized.size) {
      deps.onResizingChange?.(true);
      applyResize(deps, facts);
    }
    if (facts.moves.size) applyMove(deps, facts.moves);
  };
}

function edgesChangeAction(deps: FlowHandlerDeps): (changes: EdgeChange[]) => void {
  return (changes) => deps.nav.selectEdges(changes.flatMap((c) => (c.type === "select" ? [c] : [])));
}

function dragStartAction(deps: FlowHandlerDeps): (event: { altKey: boolean }, ...rest: [Node, Node[]] | [Node[]]) => void {
  return (event, ...rest) => {
    deps.refs.dragId = ++deps.refs.dragSeq;
    deps.refs.dragCopies = deps.nav.startDrag(event, rest.length === 2 ? rest[1] : rest[0], deps.refs.dragId);
  };
}

function dragStopAction(deps: FlowHandlerDeps): () => void {
  return () => {
    deps.nav.stopDrag(deps.refs.dragId);
    deps.refs.dragId = 0;
    deps.refs.dragCopies = 0;
  };
}

function connectAction(deps: FlowHandlerDeps): (c: ConnectEnds) => void {
  return (c) => deps.apply({ kind: "connect", connection: toConnection(c) });
}

function dragFromHandle(h: HandleEnd): DragFrom {
  return { nodeId: h.nodeId, handleId: h.id ?? "", type: h.type };
}

function rejectPortDrop(deps: FlowHandlerDeps, fromHandle: HandleEnd, toHandle: PlainHandleEnd): void {
  const [src, dst] = fromHandle.type === "source" ? [fromHandle, toHandle] : [toHandle, fromHandle];
  if (deps.locked.has(dst.nodeId)) return deps.toast(LOCKED_HINT);
  const verdict = canConnect(deps.board, deps.table, { source: src.nodeId, sourceHandle: src.id ?? "", target: dst.nodeId, targetHandle: dst.id ?? "" });
  if (!verdict.ok) deps.toast(verdict.reason);
}

function dropOnCard(deps: FlowHandlerDeps, from: DragFrom, cardId: string, onConnect: (c: ConnectEnds) => void): void {
  const r = cardDropConnection(deps.board, deps.table, from, cardId, deps.locked);
  if (!r) return;
  if (!r.ok) return deps.toast(r.reason);
  onConnect(r.connection);
}

function dropOnCanvas(deps: FlowHandlerDeps, from: DragFrom, client: { x: number; y: number }, onConnect: (c: ConnectEnds) => void): void {
  const hit: DropTarget | null = dropTargetAt(client);
  if (hit?.kind === "node") return dropOnCard(deps, from, hit.nodeId, onConnect);
  if (hit?.kind !== "pane") return;
  const [item] = dragCreateItems(deps.board, from);
  if (item) deps.performDragCreate.current(item.action, from, deps.screenToFlowPosition(client));
}

function connectEndAction(deps: FlowHandlerDeps, onConnect: (c: ConnectEnds) => void) {
  return (event: MouseEvent | TouchEvent, state: DropState) => {
    if (state.isValid || !state.fromHandle) return;
    if (state.toHandle && state.fromNode && state.toNode) return rejectPortDrop(deps, state.fromHandle, state.toHandle);
    dropOnCanvas(deps, dragFromHandle(state.fromHandle), clientPointOf(event), onConnect);
  };
}

function edgeRefsOf(board: Board, es: Edge[]): EdgeRef[] {
  const ids = new Set(es.map((e) => e.id));
  return board.edges.filter((e) => ids.has(edgeIdOf(e))).map((e) => ({ from: e.from, to: e.to }));
}

function beforeDeleteAction(deps: FlowHandlerDeps): (input: { nodes: Node[]; edges: Edge[] }) => Promise<boolean | { nodes: Node[]; edges: Edge[] }> {
  return async ({ nodes: ns, edges: es }) => {
    const ids = ns.map((n) => n.id);
    const running = ids.filter((id) => deps.locked.has(id));
    const trial = deps.check({ kind: "delete", nodes: ids, edges: edgeRefsOf(deps.board, es), cancelled: running });
    if (trial && !trial.step && trial.hint) {
      deps.toast(trial.hint);
      return false;
    }
    if (running.length) {
      const confirmed = await deps.ask(DELETE_TASK_TEXT.confirm(running.length), {
        title: DELETE_TASK_TEXT.title,
        kind: "warning",
        okLabel: DELETE_TASK_TEXT.ok,
        cancelLabel: DELETE_TASK_TEXT.cancel,
      });
      if (!confirmed) return false;
      running.forEach((id) => deps.onCancelTask(id));
    }
    deps.refs.cancelled = running;
    return { nodes: ns, edges: es };
  };
}

function deleteAction(deps: FlowHandlerDeps): (input: { nodes: Node[]; edges: Edge[] }) => void {
  return ({ nodes: ns, edges: es }) => {
    const cancelled = deps.refs.cancelled;
    deps.refs.cancelled = [];
    deps.apply({ kind: "delete", nodes: ns.map((n) => n.id), edges: edgeRefsOf(deps.board, es), cancelled });
  };
}

function moveEndAction(deps: FlowHandlerDeps): (_: unknown, vp: Viewport) => void {
  return (_event, vp) => deps.apply({ kind: "viewport", viewport: { x: vp.x, y: vp.y, zoom: vp.zoom } });
}

function centerPositionAction(deps: FlowHandlerDeps): () => { x: number; y: number } {
  return () => {
    const rect = deps.wrapper.current?.getBoundingClientRect();
    if (!rect) return { x: 0, y: 0 };
    return deps.screenToFlowPosition({ x: rect.left + rect.width / 2 - 120, y: rect.top + rect.height / 2 - 80 });
  };
}

function focusNodeAction(deps: FlowHandlerDeps): (focus: FocusRequest | null) => void {
  return (focus) => {
    if (!focus) return;
    const node = deps.board.nodes.find((n) => n.id === focus.nodeId);
    if (!node || node.type === "unknown") return;
    const size = deps.measured[node.id];
    void deps.setCenter(node.pos[0] + (size?.width ?? node.size[0]) / 2, node.pos[1] + (size?.height ?? node.size[1]) / 2, { zoom: Math.max(deps.getZoom(), 0.8), duration: 300 });
    deps.setSelectedNodes(new Set([node.id]));
  };
}

export function flowHandlers(deps: FlowHandlerDeps) {
  const onConnect = connectAction(deps);
  return {
    onNodesChange: nodesChangeAction(deps),
    onEdgesChange: edgesChangeAction(deps),
    onNodeDragStart: dragStartAction(deps),
    onNodeDragStop: dragStopAction(deps),
    onConnect,
    onConnectEnd: connectEndAction(deps, onConnect),
    onBeforeDelete: beforeDeleteAction(deps),
    onDelete: deleteAction(deps),
    onMoveEnd: moveEndAction(deps),
    centerPosition: centerPositionAction(deps),
    focusNode: focusNodeAction(deps),
  };
}
