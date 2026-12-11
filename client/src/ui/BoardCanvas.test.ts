// @vitest-environment jsdom
import { act, createElement, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ReactFlowProps } from "@xyflow/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBoard, type Board } from "../core/board";
import { BUILTIN_TABLE } from "../core/capabilities";
import { createFakePort, type FakePort } from "../shell/testing/fakePort";
import { BoardCanvas } from "./BoardCanvas";
import { ShellProvider } from "./shell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const xyflow = vi.hoisted(() => ({
  captured: null as ReactFlowProps | null,
  flow: {
    getViewport: vi.fn(() => ({ x: 0, y: 0, zoom: 1 })),
    setViewport: vi.fn(async () => true),
    fitView: vi.fn(async () => true),
    zoomTo: vi.fn(async () => true),
    zoomIn: vi.fn(async () => true),
    zoomOut: vi.fn(async () => true),
    screenToFlowPosition: vi.fn((p: { x: number; y: number }) => p),
    setCenter: vi.fn(async () => true),
  },
}));

vi.mock("@xyflow/react", () => ({
  SelectionMode: { Partial: "partial", Full: "full" },
  Background: () => null,
  Controls: () => null,
  MiniMap: () => null,
  useReactFlow: () => xyflow.flow,
  useConnection: () => null,
  useStore: () => null,
  useStoreApi: () => ({ getState: () => ({ connection: { inProgress: false } }) }),
  ReactFlow: (props: ReactFlowProps & { children?: ReactNode }) => {
    xyflow.captured = props;
    return createElement("div", { className: "react-flow" }, props.children);
  },
}));

let container: HTMLDivElement;
let slot: HTMLDivElement;
let root: Root;
beforeEach(() => {
  xyflow.captured = null;
  container = document.createElement("div");
  slot = document.createElement("div");
  document.body.append(container, slot);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); slot.remove(); });

function renderCanvas(port: FakePort, patch: Partial<ComponentProps<typeof BoardCanvas>> = {}) {
  const b: Board = {
    ...newBoard("测试"),
    nodes: [
      { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "hi" },
      { id: "r1", type: "reference", pos: [0, 200], size: [200, 150], extra: {}, path: "a.png", sha256: "s", display_name: "a.png" },
    ],
    edges: [],
  };
  const props: ComponentProps<typeof BoardCanvas> = {
    board: b, boardFile: "a.ugcboard.json", userRoot: "/root", table: BUILTIN_TABLE,
    discovery: { source: "live", ids: ["qwen-image-3.0-pro"], fetchedAt: "0" },
    locked: new Set(), runNodes: new Map(), handled: new Set(), concurrency: 3,
    undoLabel: "u", redoLabel: "r", readOnly: false, modalOpen: false, theme: "light",
    toolbarSlot: slot, focus: null,
    apply: vi.fn(() => ({ board: b, step: null })), check: vi.fn(() => ({ board: b, step: null })),
    onUndo: vi.fn(), onRedo: vi.fn(), onRun: vi.fn(), onCancelTask: vi.fn(),
    onRegenerate: vi.fn(), onViewSendText: vi.fn(), toast: vi.fn(),
    ...patch,
  };
  return act(async () => root.render(createElement(ShellProvider, { port, children: createElement(BoardCanvas, props) })));
}

describe("BoardCanvas 顶层接线", () => {
  it("工具栏 portal、上下文菜单、主题与 ReactFlow 回调接线", async () => {
    const port = createFakePort();
    const apply = vi.fn(() => ({ board: newBoard("t"), step: null }));
    await renderCanvas(port, { apply });

    expect(slot.querySelector('[role="toolbar"]')).not.toBeNull();
    expect(xyflow.captured?.colorMode).toBe("light");
    expect(xyflow.captured?.onNodesChange).toBeTypeOf("function");
    expect(xyflow.captured?.onEdgesChange).toBeTypeOf("function");
    expect(xyflow.captured?.onConnect).toBeTypeOf("function");
    expect(xyflow.captured?.onConnectEnd).toBeTypeOf("function");
    expect(xyflow.captured?.onBeforeDelete).toBeTypeOf("function");

    await act(async () => { xyflow.captured?.onPaneContextMenu?.({ preventDefault: vi.fn(), clientX: 40, clientY: 50 } as never); });
    const menuItem = [...container.querySelectorAll('[role="menuitem"]')].find((b) => b.textContent?.includes("新建生成任务")) as HTMLElement | undefined;
    expect(menuItem).toBeDefined();
    await act(async () => menuItem!.click());
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ kind: "newTask" }));

    await renderCanvas(port, { readOnly: true });
    expect(xyflow.captured?.deleteKeyCode).toBeNull();
    expect(slot.querySelector("button")?.getAttribute("aria-disabled")).toBe("true");
  });
});
