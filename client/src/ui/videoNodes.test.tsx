// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type TaskNode } from "../core/board";
import { findModel } from "../core/capabilities";
import { editBoard, type BoardChange } from "../core/edit";
import { availableModels, PREFERRED_TASK_MODEL } from "../core/settings";
import {
  tableWithTestVideoModels,
  TEST_VIDEO_ECONOMY_ID,
  TEST_VIDEO_MODEL_ID,
} from "../core/testing/videoCapabilities";
import { createFakePort } from "../shell/testing/fakePort";
import { canvasNodes } from "./canvasNodes";
import { BoardContext } from "./context";
import { ModelInfo, ModelOptions, TaskNodeView, type TaskFlowNode } from "./nodes";
import { ShellProvider } from "./shell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@xyflow/react", async () => {
  const { createElement: h } = await import("react");
  return {
    NodeResizer: (props: { isVisible?: boolean }) => h("div", { "data-testid": "resizer", "data-visible": String(Boolean(props.isVisible)) }),
    Handle: (props: { id?: string }) => h("div", { "data-handle": props.id }),
    Position: { Left: "left", Right: "right", Top: "top", Bottom: "bottom" },
    useNodeId: () => "t1",
    useUpdateNodeInternals: () => () => {},
  };
});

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

const show = (el: ReactElement) => act(async () => root.render(createElement(ShellProvider, { port: createFakePort(), children: el })));

function makeVideoBoardState() {
  const table = tableWithTestVideoModels();
  const discovery = {
    source: "live" as const,
    ids: [PREFERRED_TASK_MODEL, "qwen-image-3.0-pro", TEST_VIDEO_MODEL_ID, TEST_VIDEO_ECONOMY_ID],
    fetchedAt: "2026-01-01T00:00:00Z",
  };
  let seq = 0;
  const env = { table, discovery, locked: new Set<string>(), imageSize: () => undefined, newId: () => `id${++seq}` };
  let b: Board = newBoard("视频界面");
  const run = (c: BoardChange) => {
    b = editBoard(b, c, env).board;
  };
  run({ kind: "newPrompt", at: [0, 0] });
  const pId = b.nodes[0].id;
  run({ kind: "editPrompt", promptId: pId, text: "夕阳海浪" });
  run({ kind: "newTask", at: [280, 0], promptId: pId });
  const tId = b.nodes[1].id;
  run({ kind: "setModel", taskId: tId, model: TEST_VIDEO_MODEL_ID });
  return { board: b, table, discovery, taskId: tId };
}

describe("分区模型选择器与视频任务节点控件（#281 AC2 / AC4 / AC5）", () => {
  it("ModelOptions 先按图片 / 视频分区、区内按旗舰 / 经济分组渲染 optgroup", async () => {
    const table = tableWithTestVideoModels();
    const discovery = {
      source: "live" as const,
      ids: [PREFERRED_TASK_MODEL, "qwen-image-3.0-pro", TEST_VIDEO_MODEL_ID, TEST_VIDEO_ECONOMY_ID],
      fetchedAt: "2026-01-01T00:00:00Z",
    };
    const available = availableModels(table, discovery);
    await show(createElement("select", { "aria-label": "模型" }, createElement(ModelOptions, { table, available })));
    const groups = [...container.querySelectorAll("optgroup")].map((g) => g.getAttribute("label"));
    expect(groups).toEqual(["图片 · 旗舰", "图片 · 经济", "视频 · 旗舰", "视频 · 经济"]);
  });

  it("ModelInfo 正确展示视频模型媒体类型、分辨率档与时长范围", async () => {
    const table = tableWithTestVideoModels();
    const actions = { table } as never;
    await show(createElement(BoardContext.Provider, { value: actions, children: createElement(ModelInfo, { modelId: TEST_VIDEO_MODEL_ID, onClose: vi.fn() }) }));
    expect(container.textContent).toContain("媒体类型：视频");
    expect(container.textContent).toContain("480P / 720P / 1080P");
    expect(container.textContent).toContain("2–45 秒（支持自动）");
    expect(container.textContent).toContain("参考图上限：4");
  });

  it("视频任务节点隐藏图片专属控件，露出安全默认参数并支持切换分辨率、宽高比、时长与原生音频", async () => {
    const { board, table, discovery, taskId } = makeVideoBoardState();
    const apply = vi.fn();
    const available = availableModels(table, discovery);
    const rfNodes = canvasNodes({
      board,
      table,
      userRoot: "/root",
      selected: new Set([taskId]),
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
      expanded: new Set([taskId]),
      locked: new Set(),
      runStateOf: () => undefined,
      statusOf: () => null,
      menuFacts: () => ({}) as never,
    });
    const taskFlow = rfNodes.find((n) => n.id === taskId) as TaskFlowNode;
    const actions = {
      table,
      discovery,
      availableModels: available,
      concurrency: 4,
      userRoot: "/root",
      apply,
      editRegion: vi.fn(),
      previewNode: vi.fn(),
      perform: vi.fn(),
      setPromptDraft: vi.fn(),
      takePromptFocus: vi.fn(),
      relocate: vi.fn(),
    } as never;

    await show(
      createElement(
        BoardContext.Provider,
        { value: actions },
        createElement(TaskNodeView, { id: taskId, data: taskFlow.data, selected: true } as never),
      ),
    );

    // 标题显示视频生成，图片专属控件全部隐藏
    expect(container.textContent).toContain("视频生成");
    expect(container.textContent).not.toContain("拆分图层");
    expect(container.textContent).not.toContain("透明背景");
    expect(container.textContent).not.toContain("文字识别");
    expect(container.textContent).not.toContain("AI 水印");
    expect(container.querySelector('select[aria-label="保存格式"]')).toBeNull();
    expect(container.querySelector('button[aria-label="框选修改区域"]')).toBeNull();

    // 默认安全参数与份数默认 1
    const resSelect = container.querySelector('select[aria-label="分辨率档"]') as HTMLSelectElement;
    const ratioSelect = container.querySelector('select[aria-label="宽高比"]') as HTMLSelectElement;
    const countSelect = container.querySelector('select[aria-label="份数"]') as HTMLSelectElement;
    const audioCheckbox = container.querySelector('input[aria-label="原生音频"]') as HTMLInputElement;
    const durationInput = container.querySelector('input[aria-label="视频时长"]') as HTMLInputElement;

    expect(resSelect.value).toBe("720P");
    expect([...resSelect.options].map((o) => o.value)).toEqual(["480P", "720P", "1080P"]);
    expect(ratioSelect.value).toBe("auto");
    expect(ratioSelect.options[0].textContent).toBe("自动（16:9）");
    expect(countSelect.value).toBe("1");
    expect(audioCheckbox.checked).toBe(true);
    expect(durationInput.value).toBe("5");

    // 切换分辨率档 -> 1080P
    await act(async () => {
      resSelect.value = "1080P";
      resSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(apply).toHaveBeenCalledWith({ kind: "setVideoParams", taskId, patch: { resolution: "1080P" } });

    // 切换宽高比 -> 9:16
    await act(async () => {
      ratioSelect.value = "9:16";
      ratioSelect.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(apply).toHaveBeenCalledWith({ kind: "setVideoParams", taskId, patch: { aspect_ratio: "9:16" } });

    // 点击时长快捷档 15s 与 自动
    const btn15 = [...container.querySelectorAll("button")].find((b) => b.textContent === "15s")!;
    const btnAuto = [...container.querySelectorAll("button")].find((b) => b.textContent === "自动")!;
    await act(async () => btn15.click());
    expect(apply).toHaveBeenCalledWith({ kind: "setVideoParams", taskId, patch: { duration: 15 } });
    await act(async () => btnAuto.click());
    expect(apply).toHaveBeenCalledWith({ kind: "setVideoParams", taskId, patch: { duration: "auto" } });

    // 整秒输入（合法值 24 与越界钳制 99 -> 45）
    const setSeconds = async (v: string) => {
      await act(async () => {
        durationInput.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(durationInput, v);
        durationInput.dispatchEvent(new Event("input", { bubbles: true }));
      });
      await act(async () => {
        durationInput.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
        durationInput.blur();
      });
    };
    await setSeconds("24");
    expect(apply).toHaveBeenCalledWith({ kind: "setVideoParams", taskId, patch: { duration: 24 } });
    await setSeconds("99");
    expect(apply).toHaveBeenCalledWith({ kind: "setVideoParams", taskId, patch: { duration: 45 } });

    // 关闭原生音频开关
    await act(async () => {
      audioCheckbox.click();
    });
    expect(apply).toHaveBeenCalledWith({ kind: "setVideoParams", taskId, patch: { audio: false } });

    // 确认模型对象本身仍是受控测试视频模型
    const task = board.nodes.find((n) => n.id === taskId) as TaskNode;
    expect(findModel(table, task.model)?.media_type).toBe("video");
  });
});
