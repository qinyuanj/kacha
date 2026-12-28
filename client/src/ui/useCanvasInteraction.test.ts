// @vitest-environment jsdom
import { act, createElement, type RefObject } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBoard, type Board } from "../core/board";
import { useCanvasInteraction } from "./useCanvasInteraction";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const flowStub = vi.hoisted(() => ({
  getViewport: vi.fn(() => ({ x: 10, y: 20, zoom: 1.5 })),
  setViewport: vi.fn(async () => true),
  fitView: vi.fn(async () => true),
  zoomTo: vi.fn(async () => true),
  zoomIn: vi.fn(async () => true),
  zoomOut: vi.fn(async () => true),
}));
const connState = vi.hoisted(() => ({ inProgress: false }));
vi.mock("@xyflow/react", () => ({
  SelectionMode: { Partial: "partial", Full: "full" },
  useReactFlow: () => flowStub,
  useStoreApi: () => ({ getState: () => ({ connection: connState }) }),
}));

let container: HTMLDivElement;
let wrapper: HTMLDivElement;
let root: Root;
beforeEach(() => {
  connState.inProgress = false;
  Object.values(flowStub).forEach((m) => m.mockClear());
  container = document.createElement("div");
  wrapper = document.createElement("div");
  wrapper.className = "react-flow__pane";
  document.body.append(container, wrapper);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); wrapper.remove(); });

describe("useCanvasInteraction 键盘、双指平移、Shift 框选与 Alt 拖复制", () => {
  it("覆盖全部交互分支", async () => {
    const p1 = { id: "p1", type: "prompt" as const, pos: [0, 0] as [number, number], size: [100, 100] as [number, number], extra: {}, text: "hi" };
    const b: Board = { ...newBoard("t"), nodes: [p1] };
    const apply = vi.fn(() => ({ board: { ...b, nodes: [p1, { ...p1, id: "p2" }] }, step: { label: "复制" } }));
    const setNodes = vi.fn(), setEdges = vi.fn();
    let api: ReturnType<typeof useCanvasInteraction> | null = null;
    function Probe({ modalOpen }: { modalOpen: boolean }) {
      api = useCanvasInteraction({
        wrapper: { current: wrapper } as RefObject<HTMLDivElement | null>,
        boardRef: { current: b },
        selection: { nodes: { current: new Set(["p1"]) }, edges: { current: new Set(["e1"]) }, setNodes, setEdges },
        dialogOpen: { current: false }, modalOpen,
        apply, isEditableTarget: (t) => t instanceof HTMLInputElement,
      });
      return null;
    }
    await act(async () => root.render(createElement(Probe, { modalOpen: false })));

    for (const init of [
      { key: "ArrowRight", shiftKey: true }, { key: "0", ctrlKey: true }, { key: "1", ctrlKey: true },
      { key: "=", ctrlKey: true }, { key: "-", ctrlKey: true }, { key: "j", ctrlKey: true },
      { key: "x", ctrlKey: true }, { key: "Escape" },
    ]) {
      window.dispatchEvent(new KeyboardEvent("keydown", { ...init, cancelable: true }));
    }
    expect(flowStub.fitView).toHaveBeenCalled();
    expect(flowStub.zoomTo).toHaveBeenCalled();
    expect(flowStub.zoomIn).toHaveBeenCalled();
    expect(flowStub.zoomOut).toHaveBeenCalled();
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ kind: "nudge" }));
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ kind: "duplicate" }));
    expect(setNodes).toHaveBeenCalled();

    wrapper.dispatchEvent(new WheelEvent("wheel", { deltaX: 5, deltaY: 10, deltaMode: 0, cancelable: true }));
    expect(flowStub.setViewport).toHaveBeenCalled();
    const nw = document.createElement("div");
    nw.className = "nowheel";
    wrapper.appendChild(nw);
    nw.dispatchEvent(new WheelEvent("wheel", { deltaX: 5, deltaY: 10, deltaMode: 0, bubbles: true, cancelable: true }));

    api!.onPointerDownCapture({ shiftKey: true, target: wrapper } as never);
    api!.selectNodes([{ id: "p1", selected: false }, { id: "p2", selected: true }]);
    api!.selectEdges([{ id: "e1", selected: false }]);
    api!.onPointerUpCapture();
    expect(api!.startDrag({ altKey: true }, [{ id: "p1" } as never], 1)).toBe(1);
    api!.stopDrag(1);
    expect(api!.startDrag({ altKey: false }, [{ id: "p1" } as never], 2)).toBe(0);
    api!.stopDrag(2);

    await act(async () => root.render(createElement(Probe, { modalOpen: true })));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
  });

  it("浮层内按钮聚焦时方向键与画板快捷键不触发画板微移或复制", async () => {
    const p1 = { id: "p1", type: "prompt" as const, pos: [0, 0] as [number, number], size: [100, 100] as [number, number], extra: {}, text: "hi" };
    const b: Board = { ...newBoard("t"), nodes: [p1] };
    const apply = vi.fn(() => ({ board: b, step: null }));
    const setNodes = vi.fn(), setEdges = vi.fn();
    function Probe() {
      useCanvasInteraction({
        wrapper: { current: wrapper } as RefObject<HTMLDivElement | null>,
        boardRef: { current: b },
        selection: { nodes: { current: new Set(["p1"]) }, edges: { current: new Set() }, setNodes, setEdges },
        dialogOpen: { current: false }, modalOpen: false,
        apply, isEditableTarget: (t) => t instanceof HTMLInputElement,
      });
      return null;
    }
    await act(async () => root.render(createElement(Probe)));
    const overlay = document.createElement("div");
    overlay.dataset.canvasOverlay = "";
    const button = document.createElement("button");
    overlay.appendChild(button);
    wrapper.appendChild(overlay);
    button.focus();
    await act(async () => {
      for (const init of [{ key: "ArrowRight" }, { key: "ArrowDown", shiftKey: true }, { key: "j", ctrlKey: true }]) {
        button.dispatchEvent(new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true }));
      }
    });
    expect(document.activeElement).toBe(button);
    expect(apply).not.toHaveBeenCalled();
    expect(setNodes).not.toHaveBeenCalled();
  });
});
