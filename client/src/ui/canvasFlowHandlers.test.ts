// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type TaskNode } from "../core/board";
import { BUILTIN_TABLE } from "../core/capabilities";
import { flowBookkeeping, flowHandlers, type DropState, type FlowHandlerDeps } from "./canvasFlowHandlers";

const SPEC = { tier: "1K", ratio: "1:1", width: null, height: null } as const;
const task = (id: string): TaskNode => ({ id, type: "task", pos: [300, 0], size: [240, 200], extra: {}, model: "qwen-image-3.0-pro", size_spec: SPEC, image_ports: 1, layer_decomposition: false, transparent_background: false, last_submitted: null });

function makeDeps(patch: Partial<FlowHandlerDeps> = {}) {
  const b: Board = {
    ...newBoard("t"),
    nodes: [{ id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "hi" }, task("t1")],
    edges: [{ from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} }],
  };
  let measured: Record<string, { width?: number; height?: number }> = { p1: { width: 200, height: 100 } };
  const refs = flowBookkeeping();
  const nav = { selectNodes: vi.fn(), selectEdges: vi.fn(), startDrag: vi.fn(() => 0), stopDrag: vi.fn() };
  const deps: FlowHandlerDeps = {
    board: b, table: BUILTIN_TABLE, locked: new Set<string>(),
    apply: vi.fn(), check: vi.fn(() => ({ board: b, step: null })),
    toast: vi.fn(), ask: vi.fn(async () => true), onCancelTask: vi.fn(), nav,
    setMeasured: vi.fn((fn) => { measured = typeof fn === "function" ? fn(measured) : fn; }),
    setSelectedNodes: vi.fn(),
    performDragCreate: { current: vi.fn() },
    screenToFlowPosition: (p) => p, setCenter: vi.fn(async () => true), getZoom: () => 1,
    wrapper: { current: { getBoundingClientRect: () => ({ width: 800, height: 600, left: 0, top: 0 }) } as HTMLDivElement },
    measured, refs,
    ...patch,
  };
  return { deps, handlers: flowHandlers(deps), getMeasured: () => measured };
}

describe("canvasFlowHandlers 事件与回调契约", () => {
  it("节点变更（选中/移动/缩放/测量）、连线变更、拖拽与连线", () => {
    const { deps, handlers, getMeasured } = makeDeps();
    handlers.onNodesChange([
      { type: "select", id: "p1", selected: true },
      { type: "dimensions", id: "p1", dimensions: { width: 200, height: 100 } },
      { type: "dimensions", id: "p1", dimensions: { width: 220, height: 100 } },
      { type: "position", id: "p1", position: { x: 10, y: 20 } },
    ]);
    expect(deps.nav.selectNodes).toHaveBeenCalled();
    expect(getMeasured().p1).toEqual({ width: 220, height: 100 });
    expect(deps.apply).toHaveBeenCalledWith(expect.objectContaining({ kind: "move" }));

    handlers.onNodesChange([
      { type: "dimensions", id: "p1", dimensions: { width: 260, height: 140 }, resizing: true },
      { type: "position", id: "p1", position: { x: 5, y: 5 } },
    ]);
    handlers.onNodesChange([{ type: "dimensions", id: "p1", resizing: false }]);
    expect(deps.apply).toHaveBeenCalledWith(expect.objectContaining({ kind: "resize" }));

    handlers.onNodeDragStart({ altKey: true } as MouseEvent, { id: "p1" } as never, [{ id: "p1" } as never]);
    handlers.onNodesChange([{ type: "position", id: "p1", position: { x: 15, y: 25 } }]);
    handlers.onNodeDragStop();
    expect(deps.nav.stopDrag).toHaveBeenCalled();
    handlers.onEdgesChange([{ type: "select", id: "e1", selected: true }]);
    expect(deps.nav.selectEdges).toHaveBeenCalled();
    handlers.onConnect({ source: "p1", sourceHandle: null, target: "t1", targetHandle: "negative" });
    expect(deps.apply).toHaveBeenCalledWith(expect.objectContaining({ kind: "connect" }));
  });

  it("拖线松手（端口拒绝/卡片落点/空白建节点）、删除确认、视口与聚焦跳转", async () => {
    const { deps, handlers } = makeDeps({ locked: new Set(["t1"]) });
    const ev = { clientX: 50, clientY: 60 } as MouseEvent;
    const state = (patch: Partial<DropState> = {}): DropState => ({
      isValid: false, fromNode: { id: "p1" }, fromHandle: { nodeId: "p1", id: "out", type: "source" },
      toNode: null, toHandle: null, ...patch,
    });

    handlers.onConnectEnd(ev, state({ toNode: { id: "t1" }, toHandle: { nodeId: "t1", id: "negative" } }));
    handlers.onConnectEnd(ev, state({ fromNode: { id: "t1" }, fromHandle: { nodeId: "t1", id: "positive", type: "target" }, toNode: { id: "p1" }, toHandle: { nodeId: "p1", id: "out" } }));
    const rf = document.createElement("div");
    rf.className = "react-flow";
    const card = document.createElement("div");
    card.className = "react-flow__node";
    card.setAttribute("data-id", "t1");
    rf.appendChild(card);
    document.body.appendChild(rf);
    document.elementFromPoint = vi.fn(() => card);
    handlers.onConnectEnd(ev, state());
    document.elementFromPoint = vi.fn(() => rf);
    handlers.onConnectEnd(ev, state());
    expect(deps.performDragCreate.current).toHaveBeenCalled();
    rf.remove();

    vi.mocked(deps.check).mockReturnValueOnce({ board: deps.board, step: null, hint: "被锁" });
    expect(await handlers.onBeforeDelete({ nodes: [{ id: "t1" } as never], edges: [] })).toBe(false);
    expect(await handlers.onBeforeDelete({ nodes: [{ id: "t1" } as never], edges: [] })).toBeTruthy();
    expect(deps.onCancelTask).toHaveBeenCalledWith("t1");
    handlers.onDelete({ nodes: [{ id: "t1" } as never], edges: [{ id: "p1:out->t1:positive" } as never] });

    handlers.onMoveEnd(null, { x: 1, y: 2, zoom: 1.2 });
    expect(handlers.centerPosition()).toEqual({ x: 280, y: 220 });
    handlers.focusNode({ nodeId: "p1", nonce: 1 });
    handlers.focusNode({ nodeId: "missing", nonce: 2 });
    expect(deps.setCenter).toHaveBeenCalled();
  });
});
