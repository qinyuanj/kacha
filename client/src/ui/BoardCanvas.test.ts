// @vitest-environment jsdom
import { act, createElement, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ReactFlowProps } from "@xyflow/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type ResultNode, type TaskNode } from "../core/board";
import { BUILTIN_TABLE } from "../core/capabilities";
import { TEST_VIDEO_MODEL_ID as VIDEO_MODEL_ID, tableWithTestVideoModels } from "../core/testing/videoCapabilities";

const TABLE_WITH_VIDEO = tableWithTestVideoModels();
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

  it("视频结果节点在画布中旁路 inspectImage（按 isFile 判活）并正确分派右键审片动作", async () => {
    const port = createFakePort({
      userRoot: "/root",
      files: {
        "/root/2026-12-11/t1/result.mp4": new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
      },
    });
    const task: TaskNode = {
      id: "t1",
      type: "task",
      pos: [0, 0],
      size: [260, 200],
      extra: {},
      model: VIDEO_MODEL_ID,
      size_spec: { tier: "1K", ratio: "16:9", width: null, height: null },
      image_ports: 0,
      layer_decomposition: false,
      transparent_background: false,
      last_submitted: null,
    };
    const okVideo: ResultNode = {
      id: "v-ok",
      type: "result",
      pos: [320, 0],
      size: [240, 160],
      extra: {},
      task_id: "t1",
      file: "result.mp4",
      path: "2026-12-11/t1/result.mp4",
      layer_count: 0,
      media_type: "video",
      video: { duration_sec: 5, resolution: "720P", has_poster: false },
      record: {
        model: VIDEO_MODEL_ID,
        prompt: "海浪",
        negative_prompt: "",
        size_spec: { tier: "1K", ratio: "16:9", width: null, height: null },
        submitted_at: "2026-12-11T12:00:00Z",
      },
    };
    const missingVideo: ResultNode = {
      ...okVideo,
      id: "v-miss",
      task_id: "t2",
      path: "2026-12-11/t2/missing.mp4",
      file: "missing.mp4",
    };
    const board: Board = {
      ...newBoard("视频画布"),
      nodes: [task, okVideo, missingVideo],
      edges: [{ from: ["t1", "out"], to: ["v-ok", "in"], source_layer: null, region: null, system: true, extra: {} }],
    };
    const toast = vi.fn();
    await renderCanvas(port, { board, table: TABLE_WITH_VIDEO, toast });
    await act(async () => { await Promise.resolve(); });

    // 关键回归：合法 .mp4 不进 inspectImage，按 isFile 判活（存在 = false，缺失 = true）
    expect(port.calls.inspectImage).toEqual([]);
    const okFlow = xyflow.captured?.nodes?.find((n) => n.id === "v-ok")?.data as { missing?: boolean } | undefined;
    const missFlow = xyflow.captured?.nodes?.find((n) => n.id === "v-miss")?.data as { missing?: boolean } | undefined;
    expect(okFlow?.missing).toBe(false);
    expect(missFlow?.missing).toBe(true);

    // 打开视频节点右键菜单：验证允许项与屏蔽项，并触发「打开所在任务目录」
    await act(async () => {
      xyflow.captured?.onNodeContextMenu?.({ preventDefault: vi.fn(), clientX: 60, clientY: 80 } as never, { id: "v-ok" } as never);
    });
    const labels = [...container.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent?.trim());
    expect(labels).toEqual(["生成变体", "播放预览", "另存为…", "打开所在任务目录", "重新定位", "删除"]);

    const openDirItem = [...container.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes("打开所在任务目录")) as HTMLElement;
    await act(async () => openDirItem.click());
    expect(port.calls.openTaskDir).toEqual(["/root/2026-12-11/t1/result.mp4"]);
  });
});
