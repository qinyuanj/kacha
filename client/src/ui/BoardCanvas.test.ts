// @vitest-environment jsdom
import { act, createElement, type ComponentProps, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { ReactFlowProps } from "@xyflow/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type ReferenceNode, type ResultNode, type TaskNode } from "../core/board";
import { BUILTIN_TABLE } from "../core/capabilities";
import { REMOTE_TASK_FILE } from "../core/remoteTask";
import { taskFilePath } from "../core/taskDir";
import { TEST_VIDEO_MODEL_ID as VIDEO_MODEL_ID, TEST_VIDEO_REQUEST_SHAPE, tableWithTestVideoModels } from "../core/testing/videoCapabilities";

const TABLE_WITH_VIDEO = tableWithTestVideoModels();
import { createFakePort, type FakePort } from "../shell/testing/fakePort";
import { BoardCanvas } from "./BoardCanvas";
import { ShellProvider } from "./shell";
import { ModelSourcesProvider } from "../slices/modelSources";
import { createModelSourcesViewFixture } from "../slices/modelSources/testing/modelSourcesViewFixture";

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

const DEFAULT_TEAM_SOURCE = { prefix: "lzxsvn", base_url: "http://lzxsvn:3001", protocol: "openai-compatible" as const, enabled: true };
const DEFAULT_SLICE = await createModelSourcesViewFixture({
  sources: [DEFAULT_TEAM_SOURCE],
  discovered: { lzxsvn: ["qwen-image-3.0-pro"] },
  concurrency: 3,
});
type ViewSlice = Awaited<ReturnType<typeof createModelSourcesViewFixture>>;

function renderCanvas(port: FakePort, patch: Partial<ComponentProps<typeof BoardCanvas>> = {}, slice: ViewSlice = DEFAULT_SLICE) {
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
    locked: new Set(), runNodes: new Map(), handled: new Set(),
    undoLabel: "u", redoLabel: "r", readOnly: false, modalOpen: false, theme: "light",
    toolbarSlot: slot, focus: null,
    apply: vi.fn(() => ({ board: b, step: null })), check: vi.fn(() => ({ board: b, step: null })),
    onUndo: vi.fn(), onRedo: vi.fn(), onRun: vi.fn(), onCancelTask: vi.fn(),
    onRegenerate: vi.fn(), onViewSendText: vi.fn(), toast: vi.fn(),
    ...patch,
  };
  return act(async () => root.render(createElement(ShellProvider, {
    port,
    children: createElement(ModelSourcesProvider, { controller: slice.controller, table: props.table, children: createElement(BoardCanvas, props) }),
  })));
}

function imageResultBoard(prompt: string, recordPatch: Partial<ResultNode["record"]> = {}) {
  const model = BUILTIN_TABLE.models[0];
  const task: TaskNode = {
    id: "t1", type: "task", pos: [300, 0], size: [260, 200], extra: {},
    model: model.model_id, size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
    image_ports: 0, layer_decomposition: false, transparent_background: false, last_submitted: null,
  };
  const promptNode = {
    id: "p1", type: "prompt" as const, pos: [0, 0] as [number, number], size: [200, 100] as [number, number],
    extra: {}, text: "当前上游提示词已经被改成另一段",
  };
  const reference: ReferenceNode = {
    id: "r1", type: "reference", pos: [0, 160], size: [200, 120], extra: {},
    path: "a.png", sha256: "s1", display_name: "a.png",
  };
  const result: ResultNode = {
    id: "res1", type: "result", pos: [620, 0], size: [200, 200], extra: {},
    task_id: "t1", file: "result.png", path: "2026-12-20/t1/result.png", layer_count: 0,
    record: {
      model: model.model_id, prompt, negative_prompt: "",
      size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
      submitted_at: "2026-12-20T08:00:00Z",
      ...recordPatch,
    },
  };
  const board: Board = { ...newBoard("结果复制"), nodes: [promptNode, reference, task, result], edges: [] };
  return { board, model, result };
}

describe("BoardCanvas 顶层接线", () => {
  it("总配置标志不变时，单一 BYOK 来源凭据状态变化会刷新画板续查提示", async () => {
    const userRoot = "/root";
    const taskNodeId = "t-vid-byok";
    const taskId = "20261230T120000Z-byokkey";
    const board: Board = {
      ...newBoard("BYOK 续查提示"),
      nodes: [{
        id: taskNodeId, type: "task", pos: [300, 0], size: [280, 260], extra: {},
        model: `openai/${VIDEO_MODEL_ID}`,
        size_spec: { tier: "720P", ratio: "16:9", width: null, height: null },
        image_ports: 0, layer_decomposition: false, transparent_background: false,
        video: { mode: "keyframe", duration: 5, resolution: "720P", aspect_ratio: "16:9", audio: false },
        last_submitted: {
          task_id: taskId, model: `openai/${VIDEO_MODEL_ID}`, prompt: "海岸灯塔", negative_prompt: "",
          size_spec: { tier: "720P", ratio: "16:9", width: null, height: null }, references: [],
          submitted_at: "2026-12-30T08:00:00.000Z",
        },
      }],
      edges: [],
    };
    const remote = {
      remote_task_id: "remote-byok-status", submitted_at: "2026-12-30T08:00:01.000Z",
      request_shape: TEST_VIDEO_REQUEST_SHAPE, model: VIDEO_MODEL_ID,
      source_prefix: "openai", base_url: "https://video.example/v1",
    };
    const port = createFakePort({
      userRoot,
      files: { [taskFilePath(userRoot, taskId, REMOTE_TASK_FILE)!]: new TextEncoder().encode(JSON.stringify(remote)) },
    });
    const sources = [
      { prefix: "lzxsvn", base_url: "http://lzxsvn:3001", protocol: "openai-compatible" as const, enabled: true },
      { prefix: "openai", base_url: "https://video.example/v1", protocol: "openai-compatible" as const, enabled: true },
    ];
    const missingKey = await createModelSourcesViewFixture({ sources, discovered: {}, unconfigured: ["openai"], concurrency: 3 });
    const configured = await createModelSourcesViewFixture({ sources, discovered: {}, concurrency: 3 });
    const props = (): Partial<ComponentProps<typeof BoardCanvas>> => ({
      board, boardFile: "byok.ugcboard.json", userRoot, table: TABLE_WITH_VIDEO,
    });
    const taskStatus = () => {
      const data = xyflow.captured?.nodes?.find((node) => node.id === taskNodeId)?.data as
        | { status?: { kind?: string; detail?: string } | null }
        | undefined;
      return data?.status ?? null;
    };

    await renderCanvas(port, props(), missingKey);
    await vi.waitFor(() => {
      expect(taskStatus()).toMatchObject({ kind: "awaiting_resume" });
      expect(taskStatus()?.detail).toContain("配置 API 密钥");
    });

    await renderCanvas(port, props(), configured);
    await vi.waitFor(() => expect(taskStatus()).toBeNull());
  });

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

  it("图片结果节点可从历史结果记录复制完整提示词与参数，保留复制图片且其他节点不出现入口", async () => {
    const longPrompt = Array.from({ length: 8 }, (_, i) => `第${i + 1}行：完整提示词`).join("\n");
    const { board, model } = imageResultBoard(longPrompt, {
      negative_prompt: "模糊，低质量",
      size_spec: { tier: "2K", ratio: "16:9", width: null, height: null },
      output_options: { output_format: "jpeg", response_format: "url", watermark: true },
      optimize_prompt_mode: "fast",
    });
    const port = createFakePort({
      userRoot: "/root",
      files: { "/root/2026-12-20/t1/result.png": new Uint8Array([137, 80, 78, 71]) },
    });
    const toast = vi.fn();
    await renderCanvas(port, { board, toast });

    const openMenu = async (nodeId: string) => act(async () => {
      xyflow.captured?.onNodeContextMenu?.({ preventDefault: vi.fn(), clientX: 60, clientY: 80 } as never, { id: nodeId } as never);
    });
    const labels = () => [...container.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent?.trim());
    const findItem = (label: string) => [...container.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.trim() === label) as HTMLElement | undefined;

    await openMenu("r1");
    expect(labels()).not.toContain("复制提示词与参数");
    await openMenu("p1");
    expect(labels()).not.toContain("复制提示词与参数");

    await openMenu("res1");
    expect(labels()).toContain("复制提示词与参数");
    await act(async () => { findItem("复制")!.click(); });
    expect(port.calls.copyImage).toEqual([{ path: "/root/2026-12-20/t1/result.png", format: "png" }]);
    expect(port.calls.copyText).toEqual([]);

    await openMenu("res1");
    const expected = [
      `模型：${model.display_name}`,
      `提示词：${longPrompt}`,
      "负向提示词：模糊，低质量",
      "尺寸：2K · 16:9",
      "参数：JPEG · AI 水印 · 润色：快速",
    ].join("\n");
    await act(async () => { findItem("复制提示词与参数")!.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(port.calls.copyText).toEqual([expected]);
    expect(toast).toHaveBeenCalledWith("已复制提示词与参数");
  });

  it("归档只读画板仍可复制图片结果节点的提示词与参数", async () => {
    const { board, model } = imageResultBoard("只读画板里的完整提示词");
    const port = createFakePort({
      userRoot: "/root",
      files: { "/root/2026-12-20/t1/result.png": new Uint8Array([137, 80, 78, 71]) },
    });
    const toast = vi.fn();
    await renderCanvas(port, { board, readOnly: true, toast });
    await act(async () => {
      xyflow.captured?.onNodeContextMenu?.({ preventDefault: vi.fn(), clientX: 60, clientY: 80 } as never, { id: "res1" } as never);
    });
    const labels = [...container.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent?.trim());
    expect(labels).toContain("复制提示词与参数");
    const item = [...container.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.trim() === "复制提示词与参数") as HTMLElement;
    await act(async () => { item.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(port.calls.copyText).toEqual([`模型：${model.display_name}\n提示词：只读画板里的完整提示词\n尺寸：1K · 1:1`]);
    expect(toast).toHaveBeenCalledWith("已复制提示词与参数");
  });

  it("复制提示词与参数写入剪贴板失败时提示原因且不误报成功", async () => {
    const { board, model } = imageResultBoard("失败场景的提示词");
    const port = createFakePort({
      userRoot: "/root",
      files: { "/root/2026-12-20/t1/result.png": new Uint8Array([137, 80, 78, 71]) },
    });
    const copyText = vi.fn(async (_text: string) => { throw new Error("剪贴板被占用"); });
    port.media.copyText = copyText;
    const toast = vi.fn();
    await renderCanvas(port, { board, toast });
    await act(async () => {
      xyflow.captured?.onNodeContextMenu?.({ preventDefault: vi.fn(), clientX: 60, clientY: 80 } as never, { id: "res1" } as never);
    });
    const item = [...container.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.trim() === "复制提示词与参数") as HTMLElement;
    await act(async () => { item.click(); await Promise.resolve(); await Promise.resolve(); });
    expect(copyText).toHaveBeenCalledWith(`模型：${model.display_name}\n提示词：失败场景的提示词\n尺寸：1K · 1:1`);
    expect(toast).toHaveBeenCalledWith("复制失败：剪贴板被占用");
    expect(toast).not.toHaveBeenCalledWith("已复制提示词与参数");
  });
});
