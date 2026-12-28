import { useReactFlow, useStoreApi, type Node } from "@xyflow/react";
import { useCallback, useEffect, useRef, type Dispatch, type MutableRefObject, type RefObject, type SetStateAction } from "react";
import type { Board } from "../core/board";
import type { BoardChange, EditResult } from "../core/edit";
import { applySelection, type SelectChange } from "../core/selection";
import { altDragPending, altDragSettle, altDragStart, type AltDrag } from "./altDrag";
import { canvasFlowProps, ZOOM_DURATION_MS } from "./canvasPoint";
import { canvasKeyCommand, pointerKeepsSelection, wheelPansCanvas, type CanvasKeyCommand, type KeyContext } from "./canvasKeyboard";
import { isCanvasOverlayTarget } from "../shell/pageInput";

type Ids = ReadonlySet<string>;

export interface Selection {
  nodes: MutableRefObject<Ids>;
  edges: MutableRefObject<Ids>;
  setNodes: Dispatch<SetStateAction<Ids>>;
  setEdges: Dispatch<SetStateAction<Ids>>;
}

interface Options {
  wrapper: RefObject<HTMLDivElement | null>;
  boardRef: MutableRefObject<Board>;
  selection: Selection;
  dialogOpen: MutableRefObject<boolean>;
  modalOpen?: boolean;
  apply: (change: BoardChange) => EditResult | null;
  isEditableTarget: (target: EventTarget | null) => boolean;
  onStartRegionEdit?: (nodeId: string) => void;
}

const NONE: { nodes: Ids; edges: Ids } = { nodes: new Set(), edges: new Set() };

type Flow = ReturnType<typeof useReactFlow>;

const ZOOM_ACTIONS: Record<"fitView" | "actualSize" | "zoomIn" | "zoomOut", (flow: Flow) => void> = {
  fitView: (flow) => void flow.fitView({ duration: ZOOM_DURATION_MS }),
  actualSize: (flow) => void flow.zoomTo(1, { duration: ZOOM_DURATION_MS }),
  zoomIn: (flow) => void flow.zoomIn({ duration: ZOOM_DURATION_MS }),
  zoomOut: (flow) => void flow.zoomOut({ duration: ZOOM_DURATION_MS }),
};

interface KeyCommandDeps {
  flow: Flow;
  apply: (change: BoardChange) => EditResult | null;
  onStartRegionEdit?: (nodeId: string) => void;
  selected: readonly string[];
  setNodes: Dispatch<SetStateAction<Ids>>;
  setEdges: Dispatch<SetStateAction<Ids>>;
}

function runKeyCommand(cmd: NonNullable<CanvasKeyCommand>, e: KeyboardEvent, deps: KeyCommandDeps): void {
  if (cmd.kind !== "clearSelection") e.preventDefault();
  if (cmd.kind === "nudge") {
    deps.apply({ kind: "nudge", ids: cmd.ids, delta: cmd.delta });
    return;
  }
  if (cmd.kind === "editRegion") {
    deps.onStartRegionEdit?.(cmd.id);
    return;
  }
  if (cmd.kind === "duplicate") {
    deps.apply({ kind: "duplicate", ids: [...deps.selected], drag: null });
    return;
  }
  if (cmd.kind === "clearSelection") {
    deps.setNodes(new Set());
    deps.setEdges(new Set());
    return;
  }
  ZOOM_ACTIONS[cmd.kind](deps.flow);
}

function insideNoWheel(target: EventTarget | null): boolean {
  return target instanceof Element && target.closest(".nowheel") !== null;
}

function onPane(target: EventTarget | null): boolean {
  return target instanceof Element && target.classList.contains("react-flow__pane");
}

function applyChange(apply: (change: BoardChange) => EditResult | null, change: BoardChange | null): EditResult | null {
  return change ? apply(change) : null;
}

function isKeyBlocked(
  isEditableTarget: (target: EventTarget | null) => boolean,
  target: EventTarget | null,
  blocked: boolean,
  el: HTMLDivElement | null,
): boolean {
  return isEditableTarget(target) || blocked || !el?.isConnected;
}

export function useCanvasInteraction({ wrapper, boardRef, selection, dialogOpen, modalOpen = false, apply, isEditableTarget, onStartRegionEdit }: Options) {
  const flow = useReactFlow();
  const store = useStoreApi();

  const keep = useRef(NONE);
  const releaseKeepRef = useRef<(() => void) | null>(null);
  const clearKeep = useCallback(() => {
    keep.current = NONE;
    releaseKeepRef.current?.();
    releaseKeepRef.current = null;
  }, []);
  const onPointerDownCapture = useCallback(
    (e: React.PointerEvent) => {
      clearKeep();
      if (!pointerKeepsSelection(e.shiftKey, onPane(e.target))) return;
      keep.current = { nodes: selection.nodes.current, edges: selection.edges.current };
      window.addEventListener("pointerup", clearKeep);
      window.addEventListener("pointercancel", clearKeep);
      window.addEventListener("blur", clearKeep);
      releaseKeepRef.current = () => {
        window.removeEventListener("pointerup", clearKeep);
        window.removeEventListener("pointercancel", clearKeep);
        window.removeEventListener("blur", clearKeep);
      };
    },
    [selection, clearKeep],
  );
  const onPointerUpCapture = clearKeep;
  useEffect(() => () => clearKeep(), [clearKeep]);
  const selectNodes = useCallback((changes: SelectChange[]) => selection.setNodes((s) => applySelection(s, changes, keep.current.nodes)), [selection]);
  const selectEdges = useCallback((changes: SelectChange[]) => selection.setEdges((s) => applySelection(s, changes, keep.current.edges)), [selection]);

  const altDrag = useRef<AltDrag | null>(null);
  const startDrag = useCallback(
    (event: { altKey: boolean }, dragged: Node[], dragId: number): number => {
      const before = boardRef.current;
      const start = altDragStart(event.altKey, dragged.map((n) => n.id), before, dragId);
      const r = applyChange(apply, start.change);
      const pending = altDragPending(before, start.originals, r);
      altDrag.current = pending;
      return pending?.pairs.length ?? 0;
    },
    [boardRef, apply],
  );
  const stopDrag = useCallback(
    (dragId: number) => {
      const change = altDragSettle(altDrag.current, dragId);
      altDrag.current = null;
      applyChange(apply, change);
    },
    [apply],
  );

  useEffect(() => {
    const el = wrapper.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (!wheelPansCanvas(e, insideNoWheel(e.target))) return;
      e.preventDefault();
      e.stopPropagation();
      const vp = flow.getViewport();
      void flow.setViewport({ x: vp.x - e.deltaX, y: vp.y - e.deltaY, zoom: vp.zoom });
    };
    el.addEventListener("wheel", onWheel, { capture: true, passive: false });
    return () => el.removeEventListener("wheel", onWheel, { capture: true });
  }, [wrapper, flow]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (isCanvasOverlayTarget(e.target)) return;
      if (isKeyBlocked(isEditableTarget, e.target, dialogOpen.current || modalOpen, wrapper.current)) return;
      const ctx: KeyContext = { selected: [...selection.nodes.current], connectionInProgress: store.getState().connection.inProgress };
      const cmd = canvasKeyCommand(e, ctx);
      if (!cmd) return;
      runKeyCommand(cmd, e, { flow, apply, onStartRegionEdit, selected: ctx.selected, setNodes: selection.setNodes, setEdges: selection.setEdges });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [wrapper, flow, store, selection, dialogOpen, modalOpen, apply, isEditableTarget, onStartRegionEdit]);

  return { flowProps: canvasFlowProps, selectNodes, selectEdges, startDrag, stopDrag, onPointerDownCapture, onPointerUpCapture };
}
