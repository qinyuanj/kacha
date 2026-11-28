// @vitest-environment jsdom
// 节点组件的渲染与交互行为：状态徽标、模型说明、图片节点、宽高比组合框。
// vitest 的 include 只收 *.test.ts，所以用 createElement 而不是 JSX；@xyflow/react 的 Handle / NodeResizer 用替身。
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { NodeProps } from "@xyflow/react";
import { parseBoard, type ResultNode } from "../core/board";
import { BUILTIN_TABLE, type CapabilityTable, type ModelCapability, type SizeRule } from "../core/capabilities";
import type { TaskStatus } from "../core/run";
import type { SizeSpec } from "../core/size";
import { createFakePort } from "../shell/testing/fakePort";

import { BoardContext, type BoardActions } from "./context";
import { ImageNode, LayerCountInput, ModelInfo, PromptNodeView, RatioCombo, ResultNodeView, StatusBadge } from "./nodes";
import type { PromptFlowNode, ResultFlowNode } from "./nodes";
import { AUTO_RATIO } from "./ratioCombo";
import { ShellProvider } from "./shell";

// React 19 的 act() 要在测试环境里显式打开。
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@xyflow/react", async () => {
  const { createElement: h } = await import("react");
  return {
    NodeResizer: (props: { isVisible?: boolean }) => h("div", { "data-testid": "resizer", "data-visible": String(props.isVisible) }),
    Handle: (props: { id?: string; className?: string }) => h("span", { className: props.className, "data-handle": props.id }),
    Position: { Left: "left", Right: "right" },
    useUpdateNodeInternals: () => () => undefined,
    useNodeId: () => null,
  };
});

// ---- 渲染脚手架 ----

let container: HTMLDivElement;
let root: Root;
let port = createFakePort();

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
  port = createFakePort();
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
});

/** 渲染（或重渲染）一棵节点组件树，等副作用走完。 */
async function show(ui: ReactElement): Promise<void> {
  await act(async () => root.render(createElement(ShellProvider, { port, children: ui })));
}

function board(overrides: Partial<BoardActions> = {}): BoardActions {
  return {
    table: BUILTIN_TABLE,
    userRoot: "/~",
    availableModels: [],
    concurrency: 2,
    apply: vi.fn(),
    continueEditing: vi.fn(),
    addAsReference: vi.fn(),
    generateVariant: vi.fn(),
    relocate: vi.fn(),
    previewNode: vi.fn(),
    editRegion: vi.fn(),
    perform: vi.fn(),
    setPromptDraft: vi.fn(),
    takePromptFocus: () => false,
    ...overrides,
  };
}

function inBoard(ui: ReactElement, actions: BoardActions = board()): ReactElement {
  return createElement(BoardContext.Provider, { value: actions }, ui);
}

/** 像用户键入一样改受控输入框的值（React 只在原生 setter 之后收到 input 事件）。 */
function typeInto(input: HTMLInputElement, text: string): void {
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
  input.dispatchEvent(new Event("input", { bubbles: true }));
}

function pressKey(target: HTMLElement, key: string): void {
  target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
}

// ---- 状态徽标 ----

describe("StatusBadge", () => {
  it("排队 / 失败 / 已取消 / 已中断 各给文字与色调", async () => {
    const cases: [TaskStatus, string, string][] = [
      [{ kind: "queued" }, "排队中", "status-queued"],
      [{ kind: "failed", label: "网关报错" }, "失败 · 网关报错", "status-failed"],
      [{ kind: "cancelled", gatewayMayContinue: true }, "已取消", "status-queued"],
      [{ kind: "interrupted" }, "已中断", "status-queued"],
    ];
    for (const [status, text, tone] of cases) {
      await show(createElement(StatusBadge, { status }));
      const badge = container.querySelector(".status")!;
      expect(badge.textContent).toBe(text);
      expect(badge.className).toBe(`status ${tone}`);
    }
  });

  it("执行中每秒刷新已用时间，分钟按整分补零", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T08:00:00Z"));
    try {
      await show(createElement(StatusBadge, { status: { kind: "running", startedAt: Date.now() - 65_000 } }));
      expect(container.textContent).toContain("执行中 1:05");
      expect(container.querySelector(".spinner")).not.toBeNull();
      await act(async () => vi.advanceTimersByTime(1000));
      expect(container.textContent).toContain("执行中 1:06");
    } finally {
      vi.useRealTimers();
    }
  });

  it("限流退避显示剩余秒数，到点后不再为负", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T08:00:00Z"));
    try {
      await show(createElement(StatusBadge, { status: { kind: "backoff", retryAt: Date.now() + 5000 } }));
      expect(container.textContent).toBe("网关限流，5 秒后重试");
      await act(async () => vi.advanceTimersByTime(3000));
      expect(container.textContent).toBe("网关限流，2 秒后重试");
      await act(async () => vi.advanceTimersByTime(5000));
      expect(container.textContent).toBe("网关限流，0 秒后重试");
    } finally {
      vi.useRealTimers();
    }
  });

  it("父组件每次渲染传入同值新对象引用时，不会重置 1 秒计时器", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-01-01T08:00:00Z"));
    try {
      const startedAt = Date.now() - 10_000;
      await show(createElement(StatusBadge, { status: { kind: "running", startedAt } }));
      expect(container.textContent).toContain("执行中 0:10");
      // 500ms 时用全新对象引用重渲染：若依赖对象引用则会清掉定时器，再过 500ms 仍停在 0:10。
      await act(async () => vi.advanceTimersByTime(500));
      await show(createElement(StatusBadge, { status: { kind: "running", startedAt } }));
      await act(async () => vi.advanceTimersByTime(500));
      expect(container.textContent).toContain("执行中 0:11");
    } finally {
      vi.useRealTimers();
    }
  });
});

// ---- 模型说明浮层 ----

describe("ModelInfo", () => {
  const flash = BUILTIN_TABLE.models.find((m) => m.model_id === "doubao-seedream-5-0-flash-260915")!;
  const tableOf = (...models: ModelCapability[]): CapabilityTable => ({ format_version: BUILTIN_TABLE.format_version, models });

  it("列出档位、参考图上限与待测能力", async () => {
    const model: ModelCapability = { ...flash, native_mask: "untested" };
    await show(inBoard(createElement(ModelInfo, { modelId: model.model_id, onClose: vi.fn() }), board({ table: tableOf(model) })));
    const text = container.textContent!;
    expect(text).toContain(model.display_name);
    expect(text).toContain(model.model_id);
    expect(text).toContain("模型档位：经济");
    expect(text).toContain("参考图上限：10");
    expect(text).toContain("待测（当前按不支持处理）：");
    expect(container.querySelectorAll("li")).toHaveLength(1);
    expect(container.querySelector("li")!.textContent).toBe("原生蒙版");
  });

  it("未上架的模型标「未上架」，没有待测与文档链接时不出这两块", async () => {
    const model: ModelCapability = { ...flash, tier: null, help_url: null, reference_phrasing: { en_verified: "supported" } };
    await show(inBoard(createElement(ModelInfo, { modelId: model.model_id, onClose: vi.fn() }), board({ table: tableOf(model) })));
    expect(container.textContent).toContain("模型档位：未上架");
    expect(container.textContent).not.toContain("待测");
    expect(container.textContent).not.toContain("查看官方文档");
  });

  it("模型不在能力表内时什么都不渲染", async () => {
    await show(inBoard(createElement(ModelInfo, { modelId: "unknown-model", onClose: vi.fn() }), board({ table: tableOf() })));
    expect(container.innerHTML).toBe("");
  });

  it("「关闭」与「查看官方文档」都接上了回调", async () => {
    const onClose = vi.fn();
    const open = vi.fn();
    port.ui.openExternal = open;
    try {
      await show(inBoard(createElement(ModelInfo, { modelId: flash.model_id, onClose }), board({ table: tableOf(flash) })));
      const close = [...container.querySelectorAll("button")].find((b) => b.textContent === "关闭")!;
      await act(async () => close.click());
      expect(onClose).toHaveBeenCalledTimes(1);
      const docs = [...container.querySelectorAll("button")].find((b) => b.textContent === "查看官方文档")!;
      await act(async () => docs.click());
      expect(open).toHaveBeenCalledWith(flash.help_url);
    } finally {
      vi.restoreAllMocks();
    }
  });

  it("点击浮层外部与按 Escape 都会关闭模型说明，点击内部不关闭", async () => {
    const onClose = vi.fn();
    await show(inBoard(createElement(ModelInfo, { modelId: flash.model_id, onClose }), board({ table: tableOf(flash) })));
    const popover = container.querySelector<HTMLElement>(".popover")!;
    await act(async () => {
      popover.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(onClose).not.toHaveBeenCalled();

    await act(async () => {
      document.body.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(2);
  });
});

// ---- 图片节点 ----

describe("ImageNode", () => {
  const image = (overrides: Partial<Parameters<typeof ImageNode>[0]> = {}): ReactElement =>
    createElement(ImageNode, {
      id: "n1",
      absPath: "/~/.data/a.png",
      name: "a.png",
      missing: false,
      selected: false,
      width: 200,
      height: 100,
      badges: [],
      hover: {},
      children: null,
      ...overrides,
    });

  it("缺图时显示占位、文件名与两种重新定位", async () => {
    const actions = board();
    await show(inBoard(image({ missing: true }), actions));
    expect(container.textContent).toContain("图片缺失");
    expect(container.textContent).toContain("a.png");
    expect(container.querySelector('[data-testid="resizer"]')).toBeNull();
    const [search, pick] = [...container.querySelectorAll("button")];
    await act(async () => search.click());
    expect(actions.relocate).toHaveBeenCalledWith("n1", "search");
    await act(async () => pick.click());
    expect(actions.relocate).toHaveBeenCalledWith("n1", "pick");
  });

  it("有图时显示缩略图、缩放柄与角标，双击放大预览", async () => {
    const actions = board();
    await show(inBoard(image({ selected: true, badges: ["透明", "2 图层"] }), actions));
    const thumb = container.querySelector("img")!;
    expect(thumb.getAttribute("src")).toBe(createFakePort().media.thumbUrl("/~/.data/a.png"));
    expect(thumb.getAttribute("alt")).toBe("a.png");
    expect(container.querySelector('[data-testid="resizer"]')?.getAttribute("data-visible")).toBe("true");
    expect([...container.querySelectorAll(".badge")].map((b) => b.textContent)).toEqual(["透明", "2 图层"]);
    await act(async () => thumb.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })));
    expect(actions.previewNode).toHaveBeenCalledWith("n1");
  });

  it("尺寸未知（画布还没量）时不给缩放柄，没有角标时不出角标栏", async () => {
    await show(inBoard(image({ width: undefined, height: undefined })));
    expect(container.querySelector('[data-testid="resizer"]')).toBeNull();
    expect(container.querySelector(".image-badges")).toBeNull();
  });

  it("缩略图读不出来时退回缺图占位", async () => {
    await show(inBoard(image()));
    const thumb = container.querySelector("img")!;
    await act(async () => thumb.dispatchEvent(new Event("error")));
    expect(container.textContent).toContain("图片缺失");
    expect(container.querySelector("img")).toBeNull();
  });

});

// ---- 宽高比组合框 ----

describe("RatioCombo", () => {
  /** 允许任意宽高比（范围 1:2–2:1），1K 档有两个预设。 */
  const rule: SizeRule = {
    tiers: { "1K": { "1:1": [1024, 1024], "16:9": [1424, 800] } },
    custom: { min_total_pixels: null, max_total_pixels: null, min_aspect_ratio: 0.5, max_aspect_ratio: 2 },
  };
  const ratios = ["1:1", "16:9"];
  const manual: SizeSpec = { tier: "1K", ratio: "16:9", width: null, height: null };
  const auto: SizeSpec = { tier: "1K", ratio: "16:9", width: null, height: null, auto_ratio: { ratio: "16:9", image: null, source: null } };

  const combo = (spec: SizeSpec, onPick = vi.fn(), extra: { unsupported?: boolean; disabled?: boolean } = {}): ReactElement =>
    createElement(RatioCombo, { rule, spec, ratios, unsupported: extra.unsupported ?? false, disabled: extra.disabled ?? false, onPick });
  const input = (): HTMLInputElement => container.querySelector<HTMLInputElement>('input[role="combobox"]')!;
  const toggle = (): HTMLButtonElement => container.querySelector<HTMLButtonElement>('button[aria-label="宽高比预设"]')!;
  const openList = async (): Promise<void> => {
    await act(async () => toggle().click());
  };
  const options = (): HTMLLIElement[] => [...container.querySelectorAll<HTMLLIElement>('[role="option"]')];

  it("手动原样显示、自动显示推测标签、发不出去时标「（不支持）」", async () => {
    await show(combo(manual));
    expect(input().value).toBe("16:9");
    expect(container.querySelector(".ratio-combo")!.className).not.toContain("ratio-unsupported");
    await show(combo(auto));
    expect(input().value).toBe("自动（16:9）");
    await show(combo({ ...manual, ratio: "3:2" }, vi.fn(), { unsupported: true }));
    expect(input().value).toBe("3:2（不支持）");
    expect(input().getAttribute("aria-invalid")).toBe("true");
    expect(container.querySelector(".ratio-combo")!.className).toContain("ratio-unsupported");
  });

  it("聚焦填入当前值；没改过失焦不提交，自动状态从空开始", async () => {
    const onPick = vi.fn();
    await show(combo(manual, onPick));
    await act(async () => input().focus());
    expect(input().value).toBe("16:9");
    await act(async () => input().blur());
    expect(onPick).not.toHaveBeenCalled();
    expect(input().value).toBe("16:9");
    await show(combo(auto, onPick));
    await act(async () => input().focus());
    expect(input().value).toBe("");
  });

  it("手填后失焦提交，文本约分", async () => {
    const onPick = vi.fn();
    await show(combo({ ...manual, ratio: "1:1" }, onPick));
    await act(async () => input().focus());
    await act(async () => typeInto(input(), "32:18"));
    await act(async () => input().blur());
    expect(onPick).toHaveBeenCalledWith("16:9");
    // 画板值没变（父组件没重渲染）：输入框回到改前的 1:1，等画板文本追上。
    expect(input().value).toBe("1:1");
    const samePick = vi.fn();
    await show(combo(manual, samePick));
    await act(async () => input().focus());
    await act(async () => typeInto(input(), "32:18"));
    await act(async () => input().blur());
    expect(samePick).not.toHaveBeenCalled();
    expect(input().value).toBe("16:9");
  });

  it("Enter 提交，Esc 放弃手填内容", async () => {
    const onPick = vi.fn();
    await show(combo(manual, onPick));
    await act(async () => input().focus());
    await act(async () => typeInto(input(), "1:1"));
    await act(async () => pressKey(input(), "Enter"));
    expect(onPick).toHaveBeenCalledWith("1:1");
    await act(async () => input().focus());
    await act(async () => typeInto(input(), "8:1"));
    await act(async () => pressKey(input(), "Escape"));
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(input().value).toBe("16:9");
  });

  it("越界的手填钳制到模型边界并提示范围，提示到时收起", async () => {
    vi.useFakeTimers();
    try {
      const onPick = vi.fn();
      await show(combo(manual, onPick));
      await act(async () => input().focus());
      await act(async () => typeInto(input(), "8:1"));
      await act(async () => input().blur());
      expect(onPick).toHaveBeenCalledWith("2:1");
      expect(container.querySelector('[role="status"]')!.textContent).toBe("该模型宽高比范围 1:2–2:1");
      await act(async () => vi.advanceTimersByTime(4000));
      expect(container.querySelector('[role="status"]')).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("钳制后与当前值相同时只提示范围，不提交", async () => {
    const onPick = vi.fn();
    await show(combo({ ...manual, ratio: "2:1" }, onPick, { unsupported: true }));
    await act(async () => input().focus());
    await act(async () => typeInto(input(), "8:1"));
    await act(async () => input().blur());
    expect(onPick).not.toHaveBeenCalled();
    expect(container.querySelector('[role="status"]')!.textContent).toBe("该模型宽高比范围 1:2–2:1");
  });

  it("自动状态下手填出当前值也要提交（转手动）", async () => {
    const onPick = vi.fn();
    await show(combo(auto, onPick));
    await act(async () => input().focus());
    await act(async () => typeInto(input(), "16:9"));
    await act(async () => input().blur());
    expect(onPick).toHaveBeenCalledWith("16:9");
  });

  it("读不出或模型不收的文本不提交，恢复原值", async () => {
    const onPick = vi.fn();
    await show(combo(manual, onPick));
    await act(async () => input().focus());
    await act(async () => typeInto(input(), "abc"));
    await act(async () => input().blur());
    expect(onPick).not.toHaveBeenCalled();
    expect(input().value).toBe("16:9");
    await show(createElement(RatioCombo, { rule: { ...rule, custom: null }, spec: manual, ratios, unsupported: false, disabled: false, onPick }));
    await act(async () => input().focus());
    await act(async () => typeInto(input(), "1:1"));
    await act(async () => input().blur());
    expect(onPick).not.toHaveBeenCalled();
  });

  it("↓ 与按钮都能展开预设，当前项标为选中", async () => {
    await show(combo(manual));
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    await act(async () => pressKey(input(), "ArrowDown"));
    expect(container.querySelector('[role="listbox"]')).not.toBeNull();
    expect(options().map((o) => o.textContent)).toEqual(["自动", ...ratios]);
    expect(options().map((o) => o.getAttribute("aria-selected"))).toEqual(["false", "false", "true"]);
    expect(options()[2].className).toBe("selected");
    await openList();
    expect(container.querySelector('[role="listbox"]')).toBeNull();
  });

  it("自动状态下「自动」项显示推测标签", async () => {
    await show(combo(auto));
    await openList();
    expect(options().map((o) => o.textContent)).toEqual(["自动（16:9）", ...ratios]);
    expect(options()[0].getAttribute("aria-selected")).toBe("true");
  });

  it("点预设或自动项换宽高比；点当前项不提交", async () => {
    const onPick = vi.fn();
    await show(combo(manual, onPick));
    await openList();
    await act(async () => options()[1].click());
    expect(onPick).toHaveBeenCalledWith("1:1");
    await openList();
    await act(async () => options()[2].click());
    expect(onPick).toHaveBeenCalledTimes(1);
    const autoPick = vi.fn();
    await show(combo(auto, autoPick));
    await openList();
    await act(async () => options()[0].click());
    expect(autoPick).not.toHaveBeenCalled();
    const manualPick = vi.fn();
    await show(combo(manual, manualPick));
    await openList();
    await act(async () => options()[0].click());
    expect(manualPick).toHaveBeenCalledWith(AUTO_RATIO);
  });

  it("禁用时不能手填与展开；手填途中被锁定则丢掉草稿", async () => {
    await show(combo(manual, vi.fn(), { disabled: true }));
    expect(input().disabled).toBe(true);
    expect(toggle().disabled).toBe(true);
    await act(async () => toggle().click());
    expect(container.querySelector('[role="listbox"]')).toBeNull();

    const onPick = vi.fn();
    await show(combo(manual, onPick));
    await act(async () => input().focus());
    await act(async () => typeInto(input(), "8:1"));
    expect(input().value).toBe("8:1");
    await show(combo(manual, onPick, { disabled: true }));
    expect(input().value).toBe("16:9");
    expect(onPick).not.toHaveBeenCalled();
  });
});

// ---- 结果节点角标 ----

describe("结果节点上的角标", () => {
  const resultModel = (patch: Partial<ResultNode> = {}): ResultNode => ({
    type: "result",
    id: "r1",
    pos: [0, 0],
    size: [200, 100],
    task_id: "t1",
    file: "out.png",
    path: "2026-01-01/t1/out.png",
    layer_count: 0,
    record: { model: "m", prompt: "", negative_prompt: "", size_spec: { tier: null, ratio: null, width: null, height: null }, submitted_at: "" },
    extra: {},
    ...patch,
  });

  const dataOf = (patch: Partial<ResultFlowNode["data"]> = {}): ResultFlowNode["data"] => ({ node: resultModel(), rules: [], missing: false, ...patch });

  /** 旧画板里的定稿结果节点：文件里带 "final": true，走与打开历史画板同一条解析路径。 */
  function legacyResult(): ResultNode {
    const raw = { format_version: 2, title: "旧画板", viewport: { x: 0, y: 0, zoom: 1 }, nodes: [{ ...resultModel(), final: true }], edges: [] };
    const parsed = parseBoard(JSON.stringify(raw));
    if (parsed.kind !== "ok") throw new Error("夹具画板应能打开");
    return parsed.board.nodes[0] as ResultNode;
  }

  /** 结果节点渲染：壳端口给内存替身（图片信息读不到即可），画板上下文照画布那样给。 */
  async function showResult(data: ResultFlowNode["data"]): Promise<void> {
    const view = createElement(ResultNodeView, { id: data.node.id, data, selected: false, width: 200, height: 100 } as unknown as NodeProps<ResultFlowNode>);
    await show(createElement(ShellProvider, { port: createFakePort(), children: inBoard(view) }));
  }

  const badgeTexts = () => [...container.querySelectorAll(".badge")].map((b) => b.textContent);

  it("旧画板里定稿的结果只显示任务信息角标（定稿徽标随特性移除）", async () => {
    await showResult(dataOf({ node: legacyResult() }));
    expect(badgeTexts()).toEqual([]);
  });
});

// ---- 提示词节点三选一取消编辑 ----

describe("PromptNodeView 取消编辑", () => {
  it("下游已执行过时，点「取消编辑」同步清空未提交草稿与输入框本地镜像文本", async () => {
    let draft: string | null = null;
    const actions = board({
      setPromptDraft: vi.fn((_id: string, next: string | null) => {
        draft = next;
      }),
    });
    const renderPrompt = async () => {
      const data: PromptFlowNode["data"] = {
        node: { id: "p1", type: "prompt", pos: [0, 0], size: [240, 140], extra: {}, text: "原始提示词" },
        recorded: true,
        autoFocus: false,
        draft,
        portKind: "positive",
        guides: [],
      };
      const view = createElement(PromptNodeView, { id: "p1", data, selected: false, width: 240, height: 140 } as unknown as NodeProps<PromptFlowNode>);
      await show(inBoard(view, actions));
    };

    await renderPrompt();
    const textarea = () => container.querySelector<HTMLTextAreaElement>("textarea")!;
    await act(async () => {
      textarea().focus();
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")?.set?.call(textarea(), "修改后的文本");
      textarea().dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(draft).toBe("修改后的文本");
    await renderPrompt();
    expect(textarea().value).toBe("修改后的文本");

    const cancelBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "取消编辑")!;
    await act(async () => {
      cancelBtn.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, cancelable: true }));
      cancelBtn.click();
    });
    expect(draft).toBeNull();
    await renderPrompt();
    expect(textarea().value).toBe("原始提示词");
  });
});

// ---- 图层数量输入框 ----

describe("LayerCountInput", () => {
  const rule = { min: 2, max: 100, default: 30 };
  const numberInput = () => container.querySelector<HTMLInputElement>("input.layer-count")!;

  it("连续键入只留在本地草稿，失焦或按 Enter 才提交一次并钳制越界值，Esc 放弃", async () => {
    const onCommit = vi.fn();
    await show(createElement(LayerCountInput, { value: undefined, rule, disabled: false, onCommit }));
    expect(numberInput().value).toBe("30");

    await act(async () => {
      numberInput().focus();
      typeInto(numberInput(), "1");
    });
    // 键入中间态 "1" 不立即提交，也不被回弹成 30。
    expect(onCommit).not.toHaveBeenCalled();
    expect(numberInput().value).toBe("1");

    await act(async () => typeInto(numberInput(), "15"));
    expect(onCommit).not.toHaveBeenCalled();
    await act(async () => pressKey(numberInput(), "Enter"));
    expect(onCommit).toHaveBeenCalledTimes(1);
    expect(onCommit).toHaveBeenLastCalledWith(15);

    // 越界值在失焦时钳制到 [min, max]。
    await act(async () => {
      numberInput().focus();
      typeInto(numberInput(), "999");
      numberInput().blur();
    });
    expect(onCommit).toHaveBeenLastCalledWith(100);

    // 空文本与 Esc 不提交，恢复当前值。
    onCommit.mockClear();
    await act(async () => {
      numberInput().focus();
      typeInto(numberInput(), "");
      numberInput().blur();
    });
    expect(onCommit).not.toHaveBeenCalled();
    expect(numberInput().value).toBe("30");

    await act(async () => {
      numberInput().focus();
      typeInto(numberInput(), "45");
      pressKey(numberInput(), "Escape");
    });
    expect(onCommit).not.toHaveBeenCalled();
    expect(numberInput().value).toBe("30");
  });

  it("手填途中被锁定时清空草稿回到原值", async () => {
    const onCommit = vi.fn();
    await show(createElement(LayerCountInput, { value: 20, rule, disabled: false, onCommit }));
    await act(async () => typeInto(numberInput(), "55"));
    expect(numberInput().value).toBe("55");
    await show(createElement(LayerCountInput, { value: 20, rule, disabled: true, onCommit }));
    expect(numberInput().value).toBe("20");
    expect(onCommit).not.toHaveBeenCalled();
  });
});
