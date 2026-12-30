// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_TABLE } from "../core/capabilities";
import { newBoard, type Board } from "../core/board";
import { availableModels, DEFAULT_SETTINGS } from "../core/settings";
import type { SizeSpec } from "../core/size";
import { createFakePort } from "../shell/testing/fakePort";
import { BoardContext } from "./context";
import { canvasNodes } from "./canvasNodes";
import { TaskNodeView, type TaskFlowNode } from "./nodes";
import { ShellProvider } from "./shell";
import { ModelSourcesProvider } from "../slices/modelSources";
import { createModelSourcesViewFixture } from "../slices/modelSources/testing/modelSourcesViewFixture";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@xyflow/react", async () => {
  const { createElement: h } = await import("react");
  return {
    NodeResizer: (props: { isVisible?: boolean }) => h("div", { "data-testid": "resizer", "data-visible": String(Boolean(props.isVisible)) }),
    Handle: (props: { id?: string }) => h("div", { "data-handle": props.id }),
    Position: { Left: "left", Right: "right", Top: "top", Bottom: "bottom" },
    useNodeId: () => "n1",
    useUpdateNodeInternals: () => () => {},
  };
});

const GPT = "gpt-image-2.6-sunburst";
const FLARE = "gpt-image-2.6-flare";
const FLASH = "doubao-seedream-5-0-flash-260915";

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

const SLICE = await createModelSourcesViewFixture({
  sources: [{ prefix: "lzxsvn", base_url: DEFAULT_SETTINGS.model_sources[0].base_url, protocol: "openai-compatible", enabled: true }],
  discovered: { lzxsvn: BUILTIN_TABLE.models.map((model) => model.model_id) },
  concurrency: 4,
});
const withSlice = (el: ReactElement) => createElement(ModelSourcesProvider, { controller: SLICE.controller, table: BUILTIN_TABLE, children: el });
const show = (el: ReactElement) => act(async () => root.render(createElement(ShellProvider, { port: createFakePort(), children: withSlice(el) })));

function boardWith(modelId: string, sizeSpec: SizeSpec): Board {
  return {
    ...newBoard("GPT 自定义像素 UI"),
    nodes: [
      { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "猫" },
      {
        id: "t1",
        type: "task",
        pos: [300, 0],
        size: [280, 260],
        extra: {},
        model: modelId,
        size_spec: sizeSpec,
        image_ports: 0,
        layer_decomposition: false,
        transparent_background: false,
        last_submitted: null,
      },
    ],
    edges: [{ from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} }],
  };
}

async function renderTask(modelId: string, sizeSpec: SizeSpec) {
  const board = boardWith(modelId, sizeSpec);
  const discovery = { source: "live" as const, ids: [GPT, FLARE, FLASH], fetchedAt: "0" };
  const rfNodes = canvasNodes({
    board,
    table: BUILTIN_TABLE,
    userRoot: "/root",
    selected: new Set(["t1"]),
    measured: {},
    lineageNodes: new Set(),
    drag: null,
    focusPrompt: null,
    promptDrafts: new Map(),
    missing: new Set(),
    imageInfos: new Map(),
    alphaByNode: new Map(),
    discovery,
    concurrency: 4,
    expanded: new Set(["t1"]),
    locked: new Set(),
    runStateOf: () => undefined,
    statusOf: () => null,
    menuFacts: () => ({}) as never,
  });
  const taskFlow = rfNodes.find((n) => n.id === "t1") as TaskFlowNode;
  const apply = vi.fn();
  const actions = {
    table: BUILTIN_TABLE,
    discovery,
    availableModels: availableModels(BUILTIN_TABLE, discovery),
    concurrency: 4,
    userRoot: "/root",
    apply,
    switchModel: vi.fn(),
    switchVideoMode: vi.fn(),
    editRegion: vi.fn(),
    previewNode: vi.fn(),
    perform: vi.fn(),
    setPromptDraft: vi.fn(),
    takePromptFocus: vi.fn(() => false),
    relocate: vi.fn(),
    generateVariant: vi.fn(),
  };
  await show(createElement(BoardContext.Provider, { value: actions as never }, createElement(TaskNodeView, { id: "t1", data: taskFlow.data, selected: true } as never)));
  return { apply };
}

function changeSelect(el: HTMLSelectElement, value: string) {
  return act(async () => {
    Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
}

function changeInput(el: HTMLInputElement, value: string) {
  return act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("GPT Image 2.6 节点自定义像素输入", () => {
  it("预设档位保留并增加「自定义」入口；选自定义以当前像素为起点调用 setCustomSize", async () => {
    const { apply } = await renderTask(GPT, { tier: "1K", ratio: "1:1", width: null, height: null });
    const tierSelect = container.querySelector('select[aria-label="分辨率档"]') as HTMLSelectElement;
    expect(tierSelect).not.toBeNull();
    expect(tierSelect.value).toBe("1K");
    expect(tierSelect.querySelector('option[value=""]')?.textContent).toBe("自定义");
    expect(tierSelect.querySelector('option[value="1K"]')?.textContent).toBe("1K");
    expect(container.querySelector('input[aria-label="宽度"]')).toBeNull();
    await changeSelect(tierSelect, "");
    expect(apply).toHaveBeenLastCalledWith({ kind: "setCustomSize", taskId: "t1", width: 1024, height: 1024 });
  });

  it("自定义模式显示宽度/高度输入与发送像素，编辑走 setCustomSize；切回档位走 setTier", async () => {
    const { apply } = await renderTask(GPT, { tier: null, ratio: null, width: 1536, height: 1024 });
    const width = container.querySelector('input[aria-label="宽度"]') as HTMLInputElement;
    const height = container.querySelector('input[aria-label="高度"]') as HTMLInputElement;
    expect(width?.value).toBe("1536");
    expect(height?.value).toBe("1024");
    expect(container.querySelector('[aria-label="发送像素"]')?.textContent).toBe("1536×1024");
    await changeInput(width, "2048");
    expect(apply).toHaveBeenLastCalledWith({ kind: "setCustomSize", taskId: "t1", width: 2048, height: 1024 });
    const tierSelect = container.querySelector('select[aria-label="分辨率档"]') as HTMLSelectElement;
    expect(tierSelect.value).toBe("");
    await changeSelect(tierSelect, "1K");
    expect(apply).toHaveBeenLastCalledWith({ kind: "setTier", taskId: "t1", tier: "1K" });
  });

  it("无效自定义像素（非 16 倍数）标红且不显示发送像素；非 GPT 节点不出现自定义入口", async () => {
    await renderTask(GPT, { tier: null, ratio: null, width: 1000, height: 1024 });
    expect(container.querySelector(".node-task")?.className).toContain("node-error");
    expect(container.querySelector('input[aria-label="宽度"]')).not.toBeNull();
    expect(container.querySelector('[aria-label="发送像素"]')).toBeNull();

    await renderTask(FLASH, { tier: "1K", ratio: "1:1", width: null, height: null });
    expect(container.querySelector('select[aria-label="分辨率档"] option[value=""]')).toBeNull();
    expect(container.querySelector('input[aria-label="宽度"]')).toBeNull();
    expect(container.querySelector('input[aria-label="高度"]')).toBeNull();
  });
});
