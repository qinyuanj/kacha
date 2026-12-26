// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_TABLE, findModel } from "../core/capabilities";
import { newBoard, type Board, type ResultNode } from "../core/board";
import { availableModels } from "../core/settings";
import type { TaskStatus } from "../core/run";
import { TEST_VIDEO_MODEL_ID as VIDEO_MODEL_ID, tableWithTestVideoModels } from "../core/testing/videoCapabilities";

const TABLE_WITH_VIDEO = tableWithTestVideoModels();
import { createFakePort } from "../shell/testing/fakePort";
import { BoardContext } from "./context";
import { canvasNodes } from "./canvasNodes";
import { ImageNode, LayerCountInput, ModelInfo, ModelOptions, PromptNodeView, RatioCombo, ResultNodeView, StatusBadge, TaskNodeView, type TaskFlowNode } from "./nodes";
import { ShellProvider } from "./shell";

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

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); });

const show = (el: ReactElement) => act(async () => root.render(createElement(ShellProvider, { port: createFakePort(), children: el })));

describe("nodes 节点组件契约", () => {
  it("StatusBadge 覆盖全部任务状态与计时器", async () => {
    vi.useFakeTimers();
    const statuses: TaskStatus[] = [
      { kind: "queued" }, { kind: "running", startedAt: Date.now() - 65000 },
      { kind: "backoff", retryAt: Date.now() + 5000 }, { kind: "cancelled", gatewayMayContinue: false },
      { kind: "interrupted" }, { kind: "failed", label: "网络错", detail: "err" },
    ];
    for (const status of statuses) {
      await show(createElement(StatusBadge, { status }));
      await act(async () => { vi.advanceTimersByTime(1000); });
    }
    expect(container.textContent).toContain("网络错");
  });

  it("ModelInfo / ImageNode / ResultNodeView / PromptNodeView", async () => {
    const fakePort = createFakePort();
    const openExternalSpy = vi.spyOn(fakePort.ui, "openExternal");
    const showWithPort = (el: ReactElement) => act(async () => root.render(createElement(ShellProvider, { port: fakePort, children: el })));
    const actions = {
      table: BUILTIN_TABLE, discovery: { source: "live" as const, ids: [] as string[], fetchedAt: "0" },
      userRoot: "/root", apply: vi.fn(), preview: vi.fn(), relocate: vi.fn(), pickReference: vi.fn(),
      saveAs: vi.fn(), copy: vi.fn(), regenerate: vi.fn(), cancelTask: vi.fn(), viewSendText: vi.fn(),
      addAsReference: vi.fn(), continueEditing: vi.fn(), openExternal: vi.fn(),
      setPromptDraft: vi.fn(), clearPromptDraft: vi.fn(), promptDrafts: new Map<string, string>(),
    };
    const inBoard = (el: ReactElement) => createElement(BoardContext.Provider, { value: actions as never, children: el });

    const onClose = vi.fn();
    await showWithPort(inBoard(createElement(ModelInfo, { modelId: "qwen-image-3.0-pro", onClose })));
    expect(container.textContent).toContain("旗舰");
    expect(container.textContent).toContain("计费规则（参考）");
    expect(container.textContent).toContain("1K ¥0.25/张 · 2K ¥0.50/张");
    const docBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "查看官方文档")!;
    await act(async () => { docBtn.click(); });
    expect(openExternalSpy).toHaveBeenCalledWith("https://docs.bailian.console.aliyun.com/zh/model-studio/qwen-image-3-0-pro");
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(onClose).toHaveBeenCalled();

    const unshelvedActions = {
      ...actions,
      table: {
        ...BUILTIN_TABLE,
        models: BUILTIN_TABLE.models.map((m) => (m.model_id === "qwen-image-3.0" ? { ...m, tier: null } : m)),
      },
    };
    await showWithPort(
      createElement(BoardContext.Provider, {
        value: unshelvedActions as never,
        children: createElement(ModelInfo, { modelId: "qwen-image-3.0", onClose }),
      }),
    );
    expect(container.textContent).toContain("模型档位：未上架");

    await showWithPort(inBoard(createElement(ModelInfo, { modelId: "missing", onClose })));
    expect(container.innerHTML).toBe("");

    await show(inBoard(createElement(ImageNode, { id: "r1", absPath: "/root/a.png", name: "a.png", missing: true, selected: true, width: 200, height: 150, badges: ["角标"], hover: {} as never, children: null })));
    expect(container.textContent).toContain("图片缺失");
    await show(inBoard(createElement(ImageNode, { id: "r1", absPath: "/root/a.png", name: "a.png", missing: false, selected: true, width: 200, height: 150, badges: [], hover: {} as never, children: null })));
    const img = container.querySelector("img")!;
    await act(async () => { img.dispatchEvent(new Event("error")); });
    expect(container.textContent).toContain("图片缺失");

    await show(inBoard(createElement(ResultNodeView, {
      id: "res1", selected: false,
      data: { node: { id: "res1", type: "result", pos: [0, 0], size: [200, 200], extra: {}, task_id: "t1", file: "a.png", path: "a.png", layer_count: 2, record: { model: "qwen-image-3.0-pro", prompt: "hi", negative_prompt: "", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, submitted_at: "2026-01-01T00:00:00Z" } }, rules: [], missing: false },
    } as never)));
    expect(container.textContent).toContain("2 图层");

    await show(inBoard(createElement(PromptNodeView, {
      id: "p1", selected: false,
      data: { node: { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "hi" }, portKind: "positive", dirty: true, draft: "draft", focusNonce: 0, guides: [] },
    } as never)));
    const cancelBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("取消"));
    if (cancelBtn) await act(async () => cancelBtn.click());
  });

  it("RatioCombo 与 LayerCountInput 输入、预设、越界钳制与键盘", async () => {
    const rule = findModel(BUILTIN_TABLE, "qwen-image-3.0-pro")!.workflows.text_to_image.size_rule;
    const onPick = vi.fn();
    await show(createElement(RatioCombo, { rule, spec: { tier: "1K", ratio: "1:1", width: null, height: null }, ratios: ["1:1", "16:9", "4:3"], unsupported: false, disabled: false, onPick }));
    const input = container.querySelector("input")!;
    const setVal = async (v: string) => {
      await act(async () => {
        input.focus();
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, v);
        input.dispatchEvent(new Event("input", { bubbles: true }));
      });
    };
    await setVal("16:9");
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(onPick).toHaveBeenCalledWith("16:9");
    await setVal("999:1");
    await act(async () => { input.dispatchEvent(new Event("blur", { bubbles: true })); });
    await setVal("bad");
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    const opt = container.querySelector('[role="option"]') as HTMLElement | null;
    if (opt) await act(async () => opt.click());
    await show(createElement(RatioCombo, { rule, spec: { tier: "1K", ratio: "4:3", width: null, height: null, auto_ratio: { image: 0 } as never }, ratios: ["1:1", "4:3"], unsupported: true, disabled: true, onPick }));

    const onCommit = vi.fn();
    await show(createElement(LayerCountInput, { value: 4, rule: { min: 2, max: 8, default: 4 }, disabled: false, onCommit }));
    const li = container.querySelector("input")!;
    await act(async () => {
      li.focus();
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(li, "99");
      li.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { li.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); li.blur(); });
    expect(onCommit).toHaveBeenCalledWith(8);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(li, "3");
      li.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => { li.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
  });

  it("视频结果节点：静态封面与角标、无 <video> 与无 out 端口、旁路 inspectImage、无封面降级与缺失定位", async () => {
    const port = createFakePort({
      userRoot: "/root",
      files: {
        "/root/2026-12-11/t1/result.mp4": new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
        "/root/2026-12-11/t1/poster.jpg": new Uint8Array([0xff, 0xd8, 0xff]),
      },
    });
    const previewNode = vi.fn();
    const relocate = vi.fn();
    const actions = {
      table: TABLE_WITH_VIDEO,
      userRoot: "/root",
      availableModels: [],
      concurrency: 2,
      apply: vi.fn(),
      continueEditing: vi.fn(),
      addAsReference: vi.fn(),
      generateVariant: vi.fn(),
      relocate,
      previewNode,
      editRegion: vi.fn(),
      startRegionEdit: vi.fn(),
      perform: vi.fn(),
      setPromptDraft: vi.fn(),
      takePromptFocus: vi.fn(() => false),
      switchModel: vi.fn(),
      switchVideoMode: vi.fn(),
    };
    const renderNode = (node: ResultNode, missing = false) =>
      act(async () =>
        root.render(
          createElement(ShellProvider, {
            port,
            children: createElement(BoardContext.Provider, {
              value: actions,
              children: createElement(ResultNodeView, {
                id: node.id,
                selected: false,
                width: 240,
                height: 160,
                data: { node, rules: [], missing },
              } as never),
            }),
          }),
        ),
      );

    const videoWithPoster: ResultNode = {
      id: "vid1",
      type: "result",
      pos: [0, 0],
      size: [240, 160],
      extra: {},
      task_id: "t1",
      file: "result.mp4",
      path: "2026-12-11/t1/result.mp4",
      layer_count: 0,
      media_type: "video",
      poster: "2026-12-11/t1/poster.jpg",
      video: { duration_sec: 5, resolution: "720P", has_poster: true },
      record: {
        model: VIDEO_MODEL_ID,
        prompt: "橘猫",
        negative_prompt: "",
        size_spec: { tier: "1K", ratio: "16:9", width: null, height: null },
        submitted_at: "2026-12-11T12:00:00Z",
      },
    };

    // 1. 有封面：只渲染静态 <img> + 时长与视频角标，无 <video>，无 out 端口，不调 inspectImage
    await renderNode(videoWithPoster);
    expect(container.querySelector("video")).toBeNull();
    const posterImg = container.querySelector("img.video-poster") as HTMLImageElement | null;
    expect(posterImg?.getAttribute("src")).toContain("poster.jpg");
    expect(container.textContent).toContain("视频");
    expect(container.textContent).toContain("5s");
    expect(container.querySelector('[data-handle="in"]')).not.toBeNull();
    expect(container.querySelector('[data-handle="out"]')).toBeNull();
    expect(port.calls.inspectImage).toEqual([]);

    const playBtn = container.querySelector('button[aria-label="播放预览"]') as HTMLButtonElement;
    await act(async () => playBtn.click());
    expect(previewNode).toHaveBeenCalledWith("vid1");

    // 2. 封面加载失败：优雅降级为视频占位图标，仍可点击打开预览
    await act(async () => { posterImg!.dispatchEvent(new Event("error")); });
    expect(container.querySelector("img.video-poster")).toBeNull();
    expect(container.querySelector(".video-poster-placeholder svg")).not.toBeNull();
    await act(async () => (container.querySelector('button[aria-label="播放预览"]') as HTMLButtonElement).click());
    expect(previewNode).toHaveBeenCalledTimes(2);

    // 3. 无封面：直接展示占位图标，不报错
    await renderNode({ ...videoWithPoster, poster: undefined, video: { duration_sec: 8, resolution: "1080P", has_poster: false } });
    expect(container.querySelector("video")).toBeNull();
    expect(container.querySelector(".video-poster-placeholder svg")).not.toBeNull();
    expect(container.textContent).toContain("8s");

    // 4. 视频缺失：显示视频缺失、按身份重新定位与手动选文件按钮
    await renderNode(videoWithPoster, true);
    expect(container.textContent).toContain("视频缺失");
    const relocBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("重新定位")) as HTMLButtonElement;
    const pickBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("选文件")) as HTMLButtonElement;
    expect(pickBtn).toBeTruthy();
    await act(async () => relocBtn.click());
    expect(relocate).toHaveBeenCalledWith("vid1", "search");
    await act(async () => pickBtn.click());
    expect(relocate).toHaveBeenCalledWith("vid1", "pick");
    expect(port.calls.inspectImage).toEqual([]);
  });

  it("MOSS 文生图选择器按网关发现交集上架双档，节点隐藏参考图与未支持控件并显示参考成本（#300）", async () => {
    const mossBaseId = "moss-image-base-1.0";
    const mossSftId = "moss-image-sft-1.0";
    const mossIds = [mossBaseId, mossSftId];

    // 1. 选择器交集：网关同时提供时进入图片双档分组；网关未提供时不进选择器
    const fullDiscovery = { source: "live" as const, ids: [...mossIds, "doubao-seedream-5-0-flash-260915", "happywan"], fetchedAt: "2026-12-23T00:00:00Z" };
    await show(createElement(ModelOptions, { table: BUILTIN_TABLE, available: availableModels(BUILTIN_TABLE, fullDiscovery) }));
    expect(container.querySelector('optgroup[label="图片 · 经济"] option[value="moss-image-base-1.0"]')).not.toBeNull();
    expect(container.querySelector('optgroup[label="图片 · 旗舰"] option[value="moss-image-sft-1.0"]')).not.toBeNull();
    expect(container.querySelector('optgroup[label="图片 · 旗舰"] option[value="moss-image-base-1.0"]')).toBeNull();
    expect(container.querySelector('optgroup[label="图片 · 经济"] option[value="moss-image-sft-1.0"]')).toBeNull();
    expect(container.querySelector('optgroup[label="视频"] option[value="moss-image-base-1.0"]')).toBeNull();
    expect(container.querySelector('optgroup[label="视频"] option[value="happywan"]')).not.toBeNull();

    const partialDiscovery = { source: "live" as const, ids: ["doubao-seedream-5-0-flash-260915", "happywan"], fetchedAt: "2026-12-23T00:00:00Z" };
    await show(createElement(ModelOptions, { table: BUILTIN_TABLE, available: availableModels(BUILTIN_TABLE, partialDiscovery) }));
    expect(container.querySelector('option[value="moss-image-base-1.0"]')).toBeNull();
    expect(container.querySelector('option[value="moss-image-sft-1.0"]')).toBeNull();

    // 2. 展开态任务节点：不露出参考图端口/拖图空位、负向端口、图层/透明/文字识别/水印/润色/框选控件
    const makeBoard = (modelId: string, tier: string, ratio: string): Board => ({
      ...newBoard("MOSS 画板"),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "几何图形" },
        { id: "t1", type: "task", pos: [300, 0], size: [240, 240], extra: {}, model: modelId, size_spec: { tier, ratio, width: null, height: null }, image_ports: 0, layer_decomposition: false, transparent_background: false, last_submitted: null },
      ],
      edges: [{ from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} }],
    });
    const renderMossTask = async (modelId: string, tier: string, ratio: string) => {
      const board = makeBoard(modelId, tier, ratio);
      const discovery = { source: "live" as const, ids: [...mossIds, "qwen-image-3.0"], fetchedAt: "2026-12-23T00:00:00Z" };
      const rfNodes = canvasNodes({
        board, table: BUILTIN_TABLE, userRoot: "/root", selected: new Set(["t1"]), measured: {},
        lineageNodes: new Set(), drag: null, focusPrompt: null, promptDrafts: new Map(), missing: new Set(),
        imageInfos: new Map(), alphaByNode: new Map(), discovery, concurrency: 4, expanded: new Set(["t1"]),
        locked: new Set(), runStateOf: () => undefined, statusOf: () => null, menuFacts: () => ({}) as never,
      });
      const taskFlow = rfNodes.find((n) => n.id === "t1") as TaskFlowNode;
      const actions = {
        table: BUILTIN_TABLE, discovery, availableModels: availableModels(BUILTIN_TABLE, discovery), concurrency: 4,
        userRoot: "/root", apply: vi.fn(), editRegion: vi.fn(), previewNode: vi.fn(), perform: vi.fn(),
        setPromptDraft: vi.fn(), takePromptFocus: vi.fn(), relocate: vi.fn(),
      } as never;
      await show(
        createElement(
          BoardContext.Provider,
          { value: actions },
          createElement(TaskNodeView, { id: "t1", data: taskFlow.data, selected: true } as never),
        ),
      );
    };

    await renderMossTask(mossBaseId, "1K", "1:1");
    expect(container.textContent).toContain("文生图");
    expect(container.textContent).not.toContain("图片编辑");
    expect(container.querySelector('[data-handle="positive"]')).not.toBeNull();
    expect(container.querySelector('[data-handle="image:0"]')).toBeNull();
    expect(container.querySelector('[data-handle="negative"]')).toBeNull();
    expect(container.textContent).not.toContain("拖图进来");
    expect(container.textContent).not.toContain("拆分图层");
    expect(container.textContent).not.toContain("透明背景");
    expect(container.textContent).not.toContain("文字识别");
    expect(container.textContent).not.toContain("AI 水印");
    expect(container.textContent).not.toContain("提示词润色");
    expect(container.querySelector('select[aria-label="保存格式"]')).toBeNull();
    expect(container.querySelector('button[aria-label="框选修改区域"]')).toBeNull();
    // 模型下拉同样只列发现交集内的 MOSS 条目
    expect(container.querySelector('select[aria-label="模型"] option[value="moss-image-base-1.0"]')).not.toBeNull();
    expect(container.querySelector('select[aria-label="模型"] option[value="moss-image-sft-1.0"]')).not.toBeNull();
    // 默认 1K 1:1 → 1024×1024 → 低档参考价 ¥0.03
    expect(container.querySelector('[aria-label="发送像素"]')?.textContent).toBe("1024×1024");
    expect(container.textContent).toContain("¥0.03");

    await renderMossTask(mossSftId, "2K", "2:1");
    expect(container.querySelector('[aria-label="发送像素"]')?.textContent).toBe("2048×1024");
    expect(container.textContent).toContain("¥0.04");
  });

  it("TaskNodeView 端口区域胶囊按可编辑/锁定/不支持/归档只读状态渲染并禁用受限入口", async () => {
    const flash = "doubao-seedream-5-0-flash-260915";
    const moss = "moss-image-base-1.0";
    const discovery = { source: "live" as const, ids: [flash, moss], fetchedAt: "0" };
    const renderTask = async (opts: { model: string; locked?: boolean; readOnly?: boolean; withRect?: boolean }) => {
      const board: Board = {
        ...newBoard("胶囊状态"),
        nodes: [
          { id: "r1", type: "reference", pos: [0, 0], size: [180, 140], extra: {}, path: "references/a.png", sha256: "a", display_name: "a.png" },
          { id: "t1", type: "task", pos: [300, 0], size: [260, 240], extra: {}, model: opts.model, size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: 1, layer_decomposition: false, transparent_background: false, last_submitted: null },
        ],
        edges: [{
          from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null,
          region: opts.withRect ? { rects: [[0.1, 0.1, 0.3, 0.3]], render: "highlight_overlay" } : null,
          system: false, extra: {},
        }],
      };
      const rfNodes = canvasNodes({
        board, table: BUILTIN_TABLE, userRoot: "/root", selected: new Set(["t1"]), measured: {},
        lineageNodes: new Set(), drag: null, focusPrompt: null, promptDrafts: new Map(), missing: new Set(),
        imageInfos: new Map(), alphaByNode: new Map(), discovery, concurrency: 4, expanded: new Set(["t1"]),
        locked: opts.locked ? new Set(["t1"]) : new Set(), readOnly: opts.readOnly,
        runStateOf: () => undefined, statusOf: () => null, menuFacts: () => ({}) as never,
      });
      const taskFlow = rfNodes.find((n) => n.id === "t1") as TaskFlowNode;
      const editRegion = vi.fn();
      const actions = {
        table: BUILTIN_TABLE, discovery, availableModels: availableModels(BUILTIN_TABLE, discovery), concurrency: 4,
        userRoot: "/root", apply: vi.fn(), editRegion, previewNode: vi.fn(), perform: vi.fn(),
        setPromptDraft: vi.fn(), takePromptFocus: vi.fn(), relocate: vi.fn(),
      } as never;
      await show(createElement(BoardContext.Provider, { value: actions }, createElement(TaskNodeView, { id: "t1", data: taskFlow.data, selected: true } as never)));
      return { pill: container.querySelector<HTMLButtonElement>(".port-region-pill")!, editRegion };
    };

    const editableEmpty = await renderTask({ model: flash });
    expect(editableEmpty.pill.textContent).toContain("框选");
    expect(editableEmpty.pill.getAttribute("aria-disabled")).toBeNull();
    await act(async () => editableEmpty.pill.click());
    expect(editableEmpty.editRegion).toHaveBeenCalledTimes(1);

    const editableFilled = await renderTask({ model: flash, withRect: true });
    expect(editableFilled.pill.textContent).toContain("1 区域");
    expect(editableFilled.pill.getAttribute("aria-disabled")).toBeNull();

    const lockedPill = await renderTask({ model: flash, locked: true });
    expect(lockedPill.pill.textContent).toContain("已锁定");
    expect(lockedPill.pill.getAttribute("aria-disabled")).toBe("true");
    await act(async () => lockedPill.pill.click());
    expect(lockedPill.editRegion).not.toHaveBeenCalled();

    const readOnlyEmpty = await renderTask({ model: flash, readOnly: true });
    expect(readOnlyEmpty.pill.textContent).toContain("只读");
    expect(readOnlyEmpty.pill.getAttribute("aria-disabled")).toBe("true");
    await act(async () => readOnlyEmpty.pill.click());
    expect(readOnlyEmpty.editRegion).not.toHaveBeenCalled();

    const readOnlyFilled = await renderTask({ model: flash, readOnly: true, withRect: true });
    expect(readOnlyFilled.pill.textContent).toContain("1 区域");
    expect(readOnlyFilled.pill.getAttribute("aria-disabled")).toBe("true");

    const unsupportedEmpty = await renderTask({ model: moss });
    expect(unsupportedEmpty.pill.textContent).toContain("不支持框选");
    expect(unsupportedEmpty.pill.getAttribute("aria-disabled")).toBeNull();
    await act(async () => unsupportedEmpty.pill.click());
    expect(unsupportedEmpty.editRegion).toHaveBeenCalledTimes(1);

    const unsupportedStashed = await renderTask({ model: moss, withRect: true });
    expect(unsupportedStashed.pill.textContent).toContain("已暂存(1)");
    expect(unsupportedStashed.pill.getAttribute("aria-disabled")).toBeNull();
  });
});
