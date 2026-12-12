// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type TaskNode } from "../core/board";
import { BUILTIN_TABLE, findModel } from "../core/capabilities";
import { editBoard, type BoardChange } from "../core/edit";
import { FIRST_FRAME_PORT, IMAGE_PORT_PREFIX, LAST_FRAME_PORT } from "../core/graph";
import { availableModels, PREFERRED_TASK_MODEL } from "../core/settings";
import { buildConfirmItems } from "../core/submission";
import {
  tableWithTestVideoModels,
  TEST_VIDEO_ECONOMY_ID,
  TEST_VIDEO_MODEL_ID,
} from "../core/testing/videoCapabilities";
import { createFakePort } from "../shell/testing/fakePort";
import { canvasBoardActions } from "./canvasBoardActions";
import { canvasNodes } from "./canvasNodes";
import { BoardContext } from "./context";
import { ModelInfo, ModelOptions, TaskNodeView, type TaskFlowNode } from "./nodes";
import { RunConfirmDialog } from "./RunConfirmDialog";
import { ShellProvider } from "./shell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@xyflow/react", async () => {
  const { createElement: h } = await import("react");
  return {
    NodeResizer: (props: { isVisible?: boolean }) => h("div", { "data-testid": "resizer", "data-visible": String(Boolean(props.isVisible)) }),
    Handle: (props: { id?: string }) => h("div", { "data-handle": props.id }),
    Position: { Left: "left", Right: "right", Top: "top", Bottom: "bottom" },
    SelectionMode: { Partial: "partial", Full: "full" },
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
  it("ModelOptions 先按图片 / 视频分区：图片按旗舰 / 经济分组，视频直接渲染单一「视频」分组", async () => {
    const table = tableWithTestVideoModels();
    const discovery = {
      source: "live" as const,
      ids: [PREFERRED_TASK_MODEL, "qwen-image-3.0-pro", TEST_VIDEO_MODEL_ID, TEST_VIDEO_ECONOMY_ID],
      fetchedAt: "2026-01-01T00:00:00Z",
    };
    const available = availableModels(table, discovery);
    await show(createElement("select", { "aria-label": "模型" }, createElement(ModelOptions, { table, available })));
    const groups = [...container.querySelectorAll("optgroup")].map((g) => g.getAttribute("label"));
    expect(groups).toEqual(["图片 · 旗舰", "图片 · 经济", "视频"]);
  });

  it("ModelInfo 正确展示视频模型媒体类型、分辨率档与时长范围，且不显示旗舰 / 经济档位标签", async () => {
    const table = tableWithTestVideoModels();
    const actions = { table } as never;
    await show(createElement(BoardContext.Provider, { value: actions, children: createElement(ModelInfo, { modelId: TEST_VIDEO_MODEL_ID, onClose: vi.fn() }) }));
    expect(container.textContent).toContain("媒体类型：视频");
    expect(container.textContent).not.toContain("模型档位");
    expect(container.textContent).toContain("480P / 720P / 1080P");
    expect(container.textContent).toContain("2–45 秒（支持自动）");
    expect(container.textContent).toContain("参考图上限：4");

    await show(createElement(BoardContext.Provider, { value: actions, children: createElement(ModelInfo, { modelId: "happywan", onClose: vi.fn() }) }));
    expect(container.textContent).toContain("媒体类型：视频");
    expect(container.textContent).not.toContain("模型档位");
    expect(container.textContent).not.toContain("经济");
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

describe("视频输入模式端口、切换冲突确认与二次确认弹窗（#282 UI）", () => {
  function buildTaskFlow(board: Board, table: ReturnType<typeof tableWithTestVideoModels>, discovery: ReturnType<typeof makeVideoBoardState>["discovery"], taskId: string): TaskFlowNode {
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
    return rfNodes.find((n) => n.id === taskId) as TaskFlowNode;
  }

  it("keyframe 模式仅露出具名首帧/尾帧端口，multi_reference 模式露出有序图N端口", async () => {
    const { board: initial, table, discovery, taskId } = makeVideoBoardState();
    const env = { table, discovery, locked: new Set<string>(), imageSize: () => undefined, newId: () => "n_kf" };
    const actions = {
      table,
      availableModels: availableModels(table, discovery),
      concurrency: 4,
      userRoot: "/root",
      apply: vi.fn(),
      switchModel: vi.fn(),
      switchVideoMode: vi.fn(),
      editRegion: vi.fn(),
      previewNode: vi.fn(),
      perform: vi.fn(),
      setPromptDraft: vi.fn(),
      takePromptFocus: vi.fn(),
      relocate: vi.fn(),
    } as never;

    // 默认 keyframe 模式：有 first_frame / last_frame，没有 image:0
    const kfFlow = buildTaskFlow(initial, table, discovery, taskId);
    await show(
      createElement(
        BoardContext.Provider,
        { value: actions },
        createElement(TaskNodeView, { id: taskId, data: kfFlow.data, selected: true } as never),
      ),
    );
    const kfHandles = [...container.querySelectorAll("[data-handle]")].map((el) => el.getAttribute("data-handle"));
    expect(kfHandles).toContain(FIRST_FRAME_PORT);
    expect(kfHandles).toContain(LAST_FRAME_PORT);
    expect(kfHandles).not.toContain(`${IMAGE_PORT_PREFIX}0`);
    expect(container.textContent).toContain("首帧");
    expect(container.textContent).toContain("尾帧");

    // 切到 multi_reference 模式：有 image:0，没有 first_frame / last_frame
    const mrBoard = editBoard(initial, { kind: "setVideoParams", taskId, patch: { mode: "multi_reference" } }, env).board;
    const mrFlow = buildTaskFlow(mrBoard, table, discovery, taskId);
    await show(
      createElement(
        BoardContext.Provider,
        { value: actions },
        createElement(TaskNodeView, { id: taskId, data: mrFlow.data, selected: true } as never),
      ),
    );
    const mrHandles = [...container.querySelectorAll("[data-handle]")].map((el) => el.getAttribute("data-handle"));
    expect(mrHandles).toContain(`${IMAGE_PORT_PREFIX}0`);
    expect(mrHandles).not.toContain(FIRST_FRAME_PORT);
    expect(mrHandles).not.toContain(LAST_FRAME_PORT);
  });

  it("存在不兼容图片连线时切模式或切模型弹出确认，取消保持不变，确认后原子断开并切换", async () => {
    const { board: base, table, discovery, taskId } = makeVideoBoardState();
    let seq = 0;
    const env = { table, discovery, locked: new Set<string>(), imageSize: () => undefined, newId: () => `img_${++seq}` };
    let board = editBoard(
      base,
      {
        kind: "addReferences",
        images: [{ path: "refs/a.png", sha256: "sha-a", display_name: "a.png", width: 1280, height: 720 }],
        at: [0, 120],
        attach: null,
      },
      env,
    ).board;
    const refId = board.nodes[board.nodes.length - 1].id;
    board = editBoard(
      board,
      { kind: "connect", connection: { source: refId, sourceHandle: "out", target: taskId, targetHandle: FIRST_FRAME_PORT } },
      env,
    ).board;

    const port = createFakePort();
    const ask = vi.spyOn(port.ui, "ask");
    const applySpy = vi.fn();
    const actions = canvasBoardActions({
      table,
      boardFile: "test.kacha.json",
      userRoot: "/root",
      discovery,
      concurrency: 4,
      apply: (change) => {
        applySpy(change);
        return null;
      },
      boardRef: { current: board },
      selectedRef: { current: new Set([taskId]) },
      lockedRef: { current: new Set() },
      focusPromptRef: { current: null },
      requestPromptFocus: vi.fn(),
      setPromptDrafts: vi.fn(),
      setExpandOverrides: vi.fn(),
      showPreview: vi.fn(),
      primeImageInfo: vi.fn(),
      onRegenerate: vi.fn(),
      toast: vi.fn(),
      performRef: { current: vi.fn() },
      port,
    });

    const taskFlow = buildTaskFlow(board, table, discovery, taskId);
    await act(async () =>
      root.render(
        <ShellProvider port={port}>
          <BoardContext.Provider value={actions}>
            {createElement(TaskNodeView, { id: taskId, data: taskFlow.data, selected: true } as never)}
          </BoardContext.Provider>
        </ShellProvider>,
      ),
    );

    const multiRefBtn = [...container.querySelectorAll('div[aria-label="视频输入模式"] button')].find(
      (b) => b.textContent === "多参考",
    ) as HTMLButtonElement;
    const modelSelect = container.querySelector('select[aria-label="模型"]') as HTMLSelectElement;

    // 切模式取消：不触发 apply
    ask.mockResolvedValueOnce(false);
    await act(async () => {
      multiRefBtn.click();
      await Promise.resolve();
    });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask.mock.calls[0][0]).toContain("首帧");
    expect(applySpy).not.toHaveBeenCalled();

    // 切模式确认：原子带 disconnectConflicts: true
    ask.mockResolvedValueOnce(true);
    await act(async () => {
      multiRefBtn.click();
      await Promise.resolve();
    });
    expect(applySpy).toHaveBeenCalledWith({
      kind: "setVideoParams",
      taskId,
      patch: { mode: "multi_reference" },
      disconnectConflicts: true,
    });

    // 切回不兼容图片模型：先取消再确认
    applySpy.mockClear();
    ask.mockResolvedValueOnce(false);
    await act(async () => {
      modelSelect.value = PREFERRED_TASK_MODEL;
      modelSelect.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(applySpy).not.toHaveBeenCalled();

    ask.mockResolvedValueOnce(true);
    await act(async () => {
      modelSelect.value = PREFERRED_TASK_MODEL;
      modelSelect.dispatchEvent(new Event("change", { bubbles: true }));
      await Promise.resolve();
    });
    expect(applySpy).toHaveBeenCalledWith({
      kind: "setModel",
      taskId,
      model: PREFERRED_TASK_MODEL,
      disconnectConflicts: true,
    });
  });

  it("RunConfirmDialog 醒目高亮展示视频本次份数（含并发上限截断）与单条视频时长，并与最终发送文本一致", async () => {
    const { board: base, table, discovery, taskId } = makeVideoBoardState();
    let seq = 0;
    const env = { table, discovery, locked: new Set<string>(), imageSize: () => undefined, newId: () => `c_${++seq}` };
    let board = editBoard(
      base,
      {
        kind: "addReferences",
        images: [{ path: "refs/start.png", sha256: "sha-start", display_name: "start.png", width: 1280, height: 720 }],
        at: [0, 120],
        attach: null,
      },
      env,
    ).board;
    const refId = board.nodes[board.nodes.length - 1].id;
    board = editBoard(
      board,
      { kind: "connect", connection: { source: refId, sourceHandle: "out", target: taskId, targetHandle: FIRST_FRAME_PORT } },
      env,
    ).board;
    board = editBoard(board, { kind: "setCount", taskId, count: 4 }, env).board;
    board = editBoard(board, { kind: "setVideoParams", taskId, patch: { duration: 15 } }, env).board;

    const items = buildConfirmItems(board, table, [taskId], {
      missingNodes: new Set(),
      alphaByNode: new Map(),
      discovery,
      concurrency: 2,
    });

    await show(
      createElement(RunConfirmDialog, {
        items,
        scope: "selection",
        onConfirm: vi.fn(),
        onCancel: vi.fn(),
      }),
    );

    const highlight = container.querySelector('[data-testid="video-confirm-highlight"]');
    expect(highlight).not.toBeNull();
    expect(highlight?.textContent).toContain("本次 2 份");
    expect(highlight?.textContent).toContain("设定 4 份，受并发上限截断");
    expect(highlight?.textContent).toContain("单条时长 15s");
    expect(highlight?.textContent).toContain("首尾帧 · 仅首帧");
    // 最终发送文本默认展开且与发送计划完全一致
    const sendText = container.querySelector("pre.send-text");
    expect(sendText?.textContent).toBe("夕阳海浪");
  });

  it("HappyWan 极速变体不与标准版在下拉并列，改为节点内「标准 / 极速」分段切换，未发现 Prime 时置灰提示", async () => {
    const bothDiscovery = {
      source: "live" as const,
      ids: [PREFERRED_TASK_MODEL, "happywan", "happywan-prime"],
      fetchedAt: "2026-12-12T00:00:00Z",
    };
    const stdOnlyDiscovery = {
      source: "live" as const,
      ids: [PREFERRED_TASK_MODEL, "happywan"],
      fetchedAt: "2026-12-12T00:00:00Z",
    };
    const primeOnlyDiscovery = {
      source: "live" as const,
      ids: [PREFERRED_TASK_MODEL, "happywan-prime"],
      fetchedAt: "2026-12-12T00:00:00Z",
    };

    // 1. 网关同时提供标准与 Prime：下拉只列一个 HappyWan，不出现并列 Prime
    await show(
      createElement(
        "select",
        { "aria-label": "模型" },
        createElement(ModelOptions, { table: BUILTIN_TABLE, available: availableModels(BUILTIN_TABLE, bothDiscovery) }),
      ),
    );
    expect(container.querySelector('option[value="happywan"]')).not.toBeNull();
    expect(container.querySelector('option[value="happywan-prime"]')).toBeNull();

    // 2. 网关仅提供 Prime 时兜底露出，避免不可选
    await show(
      createElement(
        "select",
        { "aria-label": "模型" },
        createElement(ModelOptions, { table: BUILTIN_TABLE, available: availableModels(BUILTIN_TABLE, primeOnlyDiscovery) }),
      ),
    );
    expect(container.querySelector('option[value="happywan-prime"]')).not.toBeNull();

    // 3. 节点内「标准 / 极速」切换与未开放 Prime 时置灰
    const renderHappywanTask = async (modelId: "happywan" | "happywan-prime", discovery: typeof bothDiscovery) => {
      let seq = 0;
      const env = { table: BUILTIN_TABLE, discovery, locked: new Set<string>(), imageSize: () => undefined, newId: () => `hw${++seq}` };
      let board = newBoard("HappyWan 速度切换");
      board = editBoard(board, { kind: "newPrompt", at: [0, 0] }, env).board;
      const pId = board.nodes[0].id;
      board = editBoard(board, { kind: "editPrompt", promptId: pId, text: "海浪" }, env).board;
      board = editBoard(board, { kind: "newTask", at: [240, 0], promptId: pId }, env).board;
      const tId = board.nodes[1].id;
      board = editBoard(board, { kind: "setModel", taskId: tId, model: modelId }, env).board;
      const switchModel = vi.fn();
      const rfNodes = canvasNodes({
        board,
        table: BUILTIN_TABLE,
        userRoot: "/root",
        selected: new Set([tId]),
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
        expanded: new Set([tId]),
        locked: new Set(),
        runStateOf: () => undefined,
        statusOf: () => null,
        menuFacts: () => ({}) as never,
      });
      const taskFlow = rfNodes.find((n) => n.id === tId) as TaskFlowNode;
      const actions = {
        table: BUILTIN_TABLE,
        discovery,
        availableModels: availableModels(BUILTIN_TABLE, discovery),
        concurrency: 4,
        userRoot: "/root",
        apply: vi.fn(),
        switchModel,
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
          createElement(TaskNodeView, { id: tId, data: taskFlow.data, selected: true } as never),
        ),
      );
      return { tId, switchModel };
    };

    const std = await renderHappywanTask("happywan", bothDiscovery);
    const group = container.querySelector('[role="group"][aria-label="生成速度"]')!;
    const [stdBtn, fastBtn] = [...group.querySelectorAll("button")];
    expect(stdBtn.getAttribute("aria-pressed")).toBe("true");
    expect(fastBtn.getAttribute("aria-pressed")).toBe("false");
    expect(fastBtn.disabled).toBe(false);
    await act(async () => {
      fastBtn.click();
    });
    expect(std.switchModel).toHaveBeenCalledWith(std.tId, "happywan-prime");

    // 切到 Prime 后，下拉仍展示 HappyWan，极速高亮，点击标准切回 happywan
    const fast = await renderHappywanTask("happywan-prime", bothDiscovery);
    const select = container.querySelector('select[aria-label="模型"]') as HTMLSelectElement;
    expect(select.value).toBe("happywan");
    const [stdBtn2, fastBtn2] = [...container.querySelectorAll('[role="group"][aria-label="生成速度"] button')] as HTMLButtonElement[];
    expect(fastBtn2.getAttribute("aria-pressed")).toBe("true");
    await act(async () => {
      stdBtn2.click();
    });
    expect(fast.switchModel).toHaveBeenCalledWith(fast.tId, "happywan");

    // 网关未提供 Prime 时，极速置灰并带提示文案
    await renderHappywanTask("happywan", stdOnlyDiscovery);
    const [, disabledFast] = [...container.querySelectorAll('[role="group"][aria-label="生成速度"] button')] as HTMLButtonElement[];
    expect(disabledFast.disabled).toBe(true);
    expect(disabledFast.title).toContain("未提供");
    expect(disabledFast.querySelector(".video-speed-mult")?.textContent).toBe("1.5×");
    expect(container.querySelector(".task-run-cost")?.textContent).toBe("≈ ¥3.00");
  });

  it("节点操作行与 RunConfirmDialog 实时联动预估成本、锁定态隐藏价格及大额不可取消视频警示", async () => {
    const discovery = {
      source: "live" as const,
      ids: ["doubao-seedream-5-0-flash-260915", "happywan", "happywan-prime"],
      fetchedAt: "2026-12-12T00:00:00Z",
    };
    let seq = 0;
    const env = { table: BUILTIN_TABLE, discovery, locked: new Set<string>(), imageSize: () => undefined, newId: () => `cost_${++seq}` };
    let board = newBoard("批量成本确认");
    board = editBoard(board, { kind: "newPrompt", at: [0, 0] }, env).board;
    const pId = board.nodes[0].id;
    board = editBoard(board, { kind: "editPrompt", promptId: pId, text: "霓虹海港" }, env).board;

    // 任务 1：单图 Flash（¥0.12）
    board = editBoard(board, { kind: "newTask", at: [240, 0], promptId: pId }, env).board;
    const imgTaskId = board.nodes[1].id;
    board = editBoard(board, { kind: "setModel", taskId: imgTaskId, model: "doubao-seedream-5-0-flash-260915" }, env).board;

    // 任务 2：大额 HappyWan Prime 视频（1080P × 45s × 3份 = ¥243.00）
    board = editBoard(board, { kind: "newTask", at: [240, 260], promptId: pId }, env).board;
    const vidTaskId = board.nodes[2].id;
    board = editBoard(board, { kind: "setModel", taskId: vidTaskId, model: "happywan-prime" }, env).board;
    board = editBoard(board, { kind: "setVideoParams", taskId: vidTaskId, patch: { resolution: "1080P", duration: 45 } }, env).board;
    board = editBoard(board, { kind: "setCount", taskId: vidTaskId, count: 3 }, env).board;

    // 任务 3：无提示词的阻断任务（不计入总额）
    board = editBoard(board, { kind: "newTask", at: [240, 520], promptId: null }, env).board;
    const blockedTaskId = board.nodes[3].id;

    // 1. 节点操作行：可运行态显示高消耗标签与总价，锁定执行态隐藏价格避免抖动
    const buildFlowNode = (lockedSet: Set<string>) =>
      canvasNodes({
        board,
        table: BUILTIN_TABLE,
        userRoot: "/root",
        selected: new Set([vidTaskId]),
        measured: {},
        lineageNodes: new Set(),
        drag: null,
        focusPrompt: null,
        promptDrafts: new Map(),
        missing: new Set(),
        imageInfos: new Map(),
        alphaByNode: new Map(),
        discovery,
        concurrency: 3,
        expanded: new Set([vidTaskId]),
        locked: lockedSet,
        runStateOf: () => undefined,
        statusOf: () => null,
        menuFacts: () => ({}) as never,
      }).find((n) => n.id === vidTaskId) as TaskFlowNode;

    const actions = {
      table: BUILTIN_TABLE,
      discovery,
      availableModels: availableModels(BUILTIN_TABLE, discovery),
      concurrency: 3,
      userRoot: "/root",
      apply: vi.fn(),
      switchModel: vi.fn(),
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
        createElement(TaskNodeView, { id: vidTaskId, data: buildFlowNode(new Set()).data, selected: true } as never),
      ),
    );
    expect(container.querySelector(".task-cost-high")?.textContent).toBe("高消耗 · 3份");
    expect(container.querySelector(".task-run-cost")?.textContent).toBe("≈ ¥243.00");

    await show(
      createElement(
        BoardContext.Provider,
        { value: actions },
        createElement(TaskNodeView, { id: vidTaskId, data: buildFlowNode(new Set([vidTaskId])).data, selected: true } as never),
      ),
    );
    expect(container.querySelector(".task-run-cost")).toBeNull();
    expect(container.querySelector(".task-cost-meta")).toBeNull();

    // 2. RunConfirmDialog：汇总勾选金额、阻断任务标「不计费」、取消勾选大额视频后警示条与总计同步刷新
    const items = buildConfirmItems(board, BUILTIN_TABLE, [imgTaskId, vidTaskId, blockedTaskId], {
      missingNodes: new Set(),
      alphaByNode: new Map(),
      discovery,
      concurrency: 3,
    });
    const onConfirm = vi.fn();
    await show(
      createElement(RunConfirmDialog, {
        items,
        scope: "board",
        onConfirm,
        onCancel: vi.fn(),
      }),
    );

    expect(container.querySelector(".confirm-high-cost-banner")?.textContent).toContain("不支持中途取消扣费");
    expect(container.querySelector(".confirm-video-cost")?.textContent).toContain("1080P ¥1.80/秒 × 45秒 × 3份 = ¥243.00");
    expect(container.querySelector(".confirm-cost-formula")?.textContent).toContain("¥0.12/张 = ¥0.12");
    expect(container.querySelector(".confirm-cost-muted")?.textContent).toBe("不计费");
    expect(container.querySelector(".modal-foot-note")?.textContent).toContain("预计总计 ≈ ¥243.12");
    expect(container.querySelector(".modal-foot button.primary")?.textContent).toContain("运行 2 个任务（≈ ¥243.12）");

    // 取消勾选大额视频任务（第 2 行）：警示横幅消失，预计总计实时降为 ≈ ¥0.12
    const checkboxes = [...container.querySelectorAll('.confirm-list input[type="checkbox"]')] as HTMLInputElement[];
    expect(checkboxes[2].disabled).toBe(true);
    await act(async () => {
      checkboxes[1].click();
    });
    expect(container.querySelector(".confirm-high-cost-banner")).toBeNull();
    expect(container.querySelector(".confirm-cost-unchecked")?.textContent).toBe("≈ ¥243.00");
    expect(container.querySelector(".modal-foot-note")?.textContent).toContain("预计总计 ≈ ¥0.12");
    const primaryBtn = container.querySelector(".modal-foot button.primary") as HTMLButtonElement;
    expect(primaryBtn.textContent).toContain("运行 1 个任务（≈ ¥0.12）");
    await act(async () => {
      primaryBtn.click();
    });
    expect(onConfirm).toHaveBeenCalledWith([imgTaskId]);
  });
});
