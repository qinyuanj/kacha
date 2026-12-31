// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type PromptNode, type ReferenceNode, type TaskNode } from "../core/board";
import { BUILTIN_TABLE } from "../core/capabilities";
import { createFakePort } from "../shell/testing/fakePort";
import { canvasNodes } from "./canvasNodes";
import { BoardContext, type BoardActions } from "./context";
import { HoverProvider, useHoverLayer } from "./hoverInfo";
import { PromptNodeView, ReferenceNodeView, TaskNodeView } from "./nodes";
import { DragContext } from "./ports";
import { ShellProvider } from "./shell";
import { ModelSourcesProvider } from "../slices/modelSources";
import { createModelSourcesViewFixture } from "../slices/modelSources/testing/modelSourcesViewFixture";
import { DEFAULT_SETTINGS } from "../core/settings";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@xyflow/react", () => ({
  Handle: ({ id }: { id: string }) => createElement("div", { "data-handle": id }),
  NodeResizer: () => null,
  Position: { Left: "left", Right: "right", Top: "top", Bottom: "bottom" },
  useUpdateNodeInternals: () => () => undefined,
  useNodeId: () => "n1",
}));

const SLICE = await createModelSourcesViewFixture({
  sources: [{ prefix: "lzxsvn", base_url: DEFAULT_SETTINGS.model_sources[0].base_url, protocol: "openai-compatible", enabled: true }],
  discovered: { lzxsvn: BUILTIN_TABLE.models.map((model) => model.model_id) },
  concurrency: 3,
});
let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

function Wrap({ actions, children }: { actions: BoardActions; children: React.ReactNode }) {
  const hover = useHoverLayer();
  return createElement(
    ShellProvider,
    {
      port: createFakePort(),
      children: createElement(
        ModelSourcesProvider,
        {
          controller: SLICE.controller,
          table: BUILTIN_TABLE,
          children: createElement(
            BoardContext.Provider,
        {
              value: actions,
              children: createElement(HoverProvider, { value: hover.controller, children: createElement(DragContext.Provider, { value: null, children }) }),
            },
          ),
        },
      ),
    },
  );
}

function mockActions(patch: Partial<BoardActions> = {}): BoardActions {
  return {
    table: BUILTIN_TABLE,
    userRoot: "/root",
    apply: vi.fn(() => null),
    switchModel: vi.fn(),
    switchVideoMode: vi.fn(),
    continueEditing: vi.fn(),
    addAsReference: vi.fn(),
    generateVariant: vi.fn(),
    relocate: vi.fn(),
    previewNode: vi.fn(),
    editRegion: vi.fn(),
    startRegionEdit: vi.fn(),
    perform: vi.fn(),
    setPromptDraft: vi.fn(),
    takePromptFocus: vi.fn(() => false),
    ...patch,
  };
}

describe("区域指示交互闭环（节点浮条、端口拆分与提示词分色芯片）", () => {
  it("参考图单选展示顶部浮动动作条，未选中仅展示分色点徽标", async () => {
    const ref: ReferenceNode = { id: "r1", type: "reference", pos: [0, 0], size: [200, 150], extra: {}, path: "references/a.png", sha256: "x", display_name: "a.png" };
    const task: TaskNode = {
      id: "t1", type: "task", pos: [300, 0], size: [240, 200], extra: {},
      model: "doubao-seedream-5-0-flash-260915", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
      image_ports: 1, layer_decomposition: false, transparent_background: false, count: 1, last_submitted: null,
    };
    const board: Board = {
      ...newBoard("测试"),
      nodes: [ref, task],
      edges: [{ from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null, region: { rects: [[0.1, 0.1, 0.4, 0.4]], render: "highlight_overlay" }, system: false, extra: {} }],
    };
    const startRegionEdit = vi.fn();
    const previewNode = vi.fn();
    const continueEditing = vi.fn();
    const actions = mockActions({ startRegionEdit, previewNode, continueEditing });

    // 单选：显示顶部浮动条，不显示右上角分色点徽标
    const selectedFlow = canvasNodes({
      board, table: BUILTIN_TABLE, userRoot: "/root", selected: new Set(["r1"]), measured: {},
      lineageNodes: new Set(), drag: null, focusPrompt: null, promptDrafts: new Map(), missing: new Set(),
      imageInfos: new Map(), alphaByNode: new Map(), discovery: { source: "none" }, concurrency: 3,
      expanded: new Set(), locked: new Set(), runStateOf: () => undefined, statusOf: () => null,
      menuFacts: () => ({ board, table: BUILTIN_TABLE, selected: new Set(["r1"]), locked: new Set(), expanded: new Set(), undoLabel: null, redoLabel: null }),
    }).find((n) => n.id === "r1")!;

    await act(async () => root.render(createElement(Wrap, { actions, children: createElement(ReferenceNodeView, { id: "r1", selected: true, width: 200, height: 150, data: selectedFlow.data } as never) })));
    const toolbar = container.querySelector(".image-node-toolbar")!;
    expect(toolbar).not.toBeNull();
    expect(container.querySelector(".image-region-marks")).toBeNull();
    await act(async () => ([...toolbar.querySelectorAll("button")].find((b) => b.textContent?.includes("框选修改区域"))!).click());
    expect(startRegionEdit).toHaveBeenCalledWith("r1");

    // 未选中：隐藏浮动条，右上角显示紧凑分色点徽标
    const idleFlow = canvasNodes({
      board, table: BUILTIN_TABLE, userRoot: "/root", selected: new Set(), measured: {},
      lineageNodes: new Set(), drag: null, focusPrompt: null, promptDrafts: new Map(), missing: new Set(),
      imageInfos: new Map(), alphaByNode: new Map(), discovery: { source: "none" }, concurrency: 3,
      expanded: new Set(), locked: new Set(), runStateOf: () => undefined, statusOf: () => null,
      menuFacts: () => ({ board, table: BUILTIN_TABLE, selected: new Set(), locked: new Set(), expanded: new Set(), undoLabel: null, redoLabel: null }),
    }).find((n) => n.id === "r1")!;

    await act(async () => root.render(createElement(Wrap, { actions, children: createElement(ReferenceNodeView, { id: "r1", selected: false, width: 200, height: 150, data: idleFlow.data } as never) })));
    expect(container.querySelector(".image-node-toolbar")).toBeNull();
    expect(container.querySelector(".image-region-marks")).not.toBeNull();
  });

  it("任务端口缩略图恒定只触发放大预览，右侧胶囊按钮承载框选与不支持模型暂存态", async () => {
    const ref: ReferenceNode = { id: "r1", type: "reference", pos: [0, 0], size: [200, 150], extra: {}, path: "references/a.png", sha256: "x", display_name: "a.png" };
    const task: TaskNode = {
      id: "t1", type: "task", pos: [300, 0], size: [240, 200], extra: {},
      model: "doubao-seedream-5-0-flash-260915", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
      image_ports: 1, layer_decomposition: false, transparent_background: false, count: 1, last_submitted: null,
    };
    const board: Board = {
      ...newBoard("测试"),
      nodes: [ref, task],
      edges: [{ from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null, region: { rects: [[0.1, 0.1, 0.4, 0.4]], render: "highlight_overlay" }, system: false, extra: {} }],
    };
    const previewNode = vi.fn();
    const editRegion = vi.fn();
    const actions = mockActions({ previewNode, editRegion });
    const flowNode = canvasNodes({
      board, table: BUILTIN_TABLE, userRoot: "/root", selected: new Set(), measured: {},
      lineageNodes: new Set(), drag: null, focusPrompt: null, promptDrafts: new Map(), missing: new Set(),
      imageInfos: new Map(), alphaByNode: new Map(), discovery: { source: "live", ids: ["doubao-seedream-5-0-flash-260915"], fetchedAt: "0" }, concurrency: 3,
      expanded: new Set(), locked: new Set(), runStateOf: () => undefined, statusOf: () => null,
      menuFacts: () => ({ board, table: BUILTIN_TABLE, selected: new Set(), locked: new Set(), expanded: new Set(), undoLabel: null, redoLabel: null }),
    }).find((n) => n.id === "t1")!;

    await act(async () => root.render(createElement(Wrap, { actions, children: createElement(TaskNodeView, { id: "t1", selected: false, data: flowNode.data } as never) })));
    const thumb = container.querySelector(".port-thumb") as HTMLButtonElement;
    expect(thumb.getAttribute("aria-label")).toBe("放大预览");
    await act(async () => thumb.click());
    expect(previewNode).toHaveBeenCalledWith("r1");
    expect(editRegion).not.toHaveBeenCalled();

    const pill = container.querySelector(".port-region-pill") as HTMLButtonElement;
    expect(pill.textContent).toContain("1 区域");
    await act(async () => pill.click());
    expect(editRegion).toHaveBeenCalledWith("t1", { from: ["r1", "out"], to: ["t1", "image:0"] });
  });

  it("提示词引导区渲染分色「区域N」芯片，点击插入且未提及区域时给出非阻断提醒", async () => {
    const prompt: PromptNode = { id: "p1", type: "prompt", pos: [0, 0], size: [220, 120], extra: {}, text: "把这里变亮" };
    const ref: ReferenceNode = { id: "r1", type: "reference", pos: [0, 160], size: [200, 150], extra: {}, path: "references/a.png", sha256: "x", display_name: "a.png" };
    const task: TaskNode = {
      id: "t1", type: "task", pos: [300, 0], size: [240, 200], extra: {},
      model: "doubao-seedream-5-0-flash-260915", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
      image_ports: 1, layer_decomposition: false, transparent_background: false, count: 1, last_submitted: null,
    };
    const board: Board = {
      ...newBoard("测试"),
      nodes: [prompt, ref, task],
      edges: [
        { from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} },
        { from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null, region: { rects: [[0.1, 0.2, 0.5, 0.6]], render: "highlight_overlay" }, system: false, extra: {} },
      ],
    };
    const apply = vi.fn(() => null);
    const actions = mockActions({ apply });
    const flowNode = canvasNodes({
      board, table: BUILTIN_TABLE, userRoot: "/root", selected: new Set(), measured: {},
      lineageNodes: new Set(), drag: null, focusPrompt: null, promptDrafts: new Map(), missing: new Set(),
      imageInfos: new Map(), alphaByNode: new Map(), discovery: { source: "none" }, concurrency: 3,
      expanded: new Set(), locked: new Set(), runStateOf: () => undefined, statusOf: () => null,
      menuFacts: () => ({ board, table: BUILTIN_TABLE, selected: new Set(), locked: new Set(), expanded: new Set(), undoLabel: null, redoLabel: null }),
    }).find((n) => n.id === "p1")!;

    await act(async () => root.render(createElement(Wrap, { actions, children: createElement(PromptNodeView, { id: "p1", width: 220, height: 120, data: flowNode.data } as never) })));
    expect(container.querySelector(".reference-guide-thumb-box")).not.toBeNull();
    expect(container.textContent).toContain("尚未提及区域1");
    const ta = container.querySelector("textarea") as HTMLTextAreaElement;
    ta.setSelectionRange(1, 1);
    const chip = container.querySelector(".reference-guide-chip") as HTMLButtonElement;
    expect(chip.textContent).toContain("区域1");
    await act(async () => chip.click());
    expect(apply).toHaveBeenCalledWith({ kind: "editPrompt", promptId: "p1", text: "把区域1这里变亮" });
  });
});
