// @vitest-environment jsdom
// 模型选择浮层的唯一 UI 主 owner：ARIA/键盘/焦点、来源隔离、行内信息、收藏与 switchModel 接线。
// 候选排序、搜索/筛选与偏好持久化的纯逻辑由 core/modelPicker.test.ts 与 core/modelFavorites.test.ts 证明。
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBoard, type Board } from "../core/board";
import { BUILTIN_TABLE } from "../core/capabilities";
import { toggleFavoriteModel } from "../core/modelFavorites";
import { availableModels, availableSourceModels, DEFAULT_SETTINGS, type ModelSource, type SourceState } from "../core/settings";
import { createFakePort } from "../shell/testing/fakePort";
import { canvasNodes } from "./canvasNodes";
import { BoardContext } from "./context";
import { TaskNodeView, type TaskFlowNode } from "./nodes";
import { ShellProvider } from "./shell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@xyflow/react", async () => {
  const { createElement: h } = await import("react");
  return {
    NodeResizer: () => h("div"),
    Handle: () => h("div"),
    Position: { Left: "left", Right: "right", Top: "top", Bottom: "bottom" },
    SelectionMode: { Partial: "partial", Full: "full" },
    useNodeId: () => "t1",
    useUpdateNodeInternals: () => () => {},
  };
});

const FLASH = "doubao-seedream-5-0-flash-260915";
const QWEN = "qwen-image-3.0-pro";
const GPT = "gpt-image-2.6-sunburst";
const HAPPYWAN = "happywan";
const HAPPYWAN_FAST = "happywan-prime";
const TEAM: ModelSource = { prefix: "lzxsvn", base_url: DEFAULT_SETTINGS.model_sources[0].base_url, protocol: "openai-compatible" };
const OPENAI: ModelSource = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" };
const ALL_IDS = [FLASH, QWEN, GPT, HAPPYWAN, HAPPYWAN_FAST];

function sourceState(source: ModelSource, ids: string[], keyConfigured = true): SourceState {
  return { source, keyConfigured, discovery: { source: "live", ids, fetchedAt: "2026-12-27T00:00:00Z" } };
}

const TWO_SOURCES: readonly SourceState[] = [
  sourceState(TEAM, ALL_IDS),
  sourceState(OPENAI, [FLASH, GPT]),
];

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

function boardWith(model: string): Board {
  return {
    ...newBoard("模型选择"),
    nodes: [
      {
        id: "t1",
        type: "task",
        pos: [0, 0],
        size: [260, 280],
        extra: {},
        model,
        size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
        image_ports: 0,
        layer_decomposition: false,
        transparent_background: false,
        last_submitted: null,
      },
    ],
    edges: [],
  };
}

async function mountTask(options: {
  model?: string;
  states?: readonly SourceState[];
  locked?: boolean;
  readOnly?: boolean;
  favorites?: readonly string[];
} = {}) {
  const states = options.states ?? TWO_SOURCES;
  const sources = Object.fromEntries(states.map((state) => [state.source.prefix, state]));
  const teamDiscovery = states.find((state) => state.source.prefix === "lzxsvn")?.discovery ?? { source: "none" as const };
  const board = boardWith(options.model ?? `lzxsvn/${FLASH}`);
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
    discovery: teamDiscovery,
    sources,
    concurrency: 4,
    expanded: new Set(["t1"]),
    locked: options.locked ? new Set(["t1"]) : new Set(),
    readOnly: options.readOnly,
    runStateOf: () => undefined,
    statusOf: () => null,
    menuFacts: () => ({}) as never,
  });
  const taskFlow = rfNodes.find((node) => node.id === "t1") as TaskFlowNode;
  const switchModel = vi.fn();
  const apply = vi.fn();
  const toggleFavorite = vi.fn();
  const port = createFakePort();
  const baseActions = {
    table: BUILTIN_TABLE,
    userRoot: "/root",
    availableModels: availableModels(BUILTIN_TABLE, teamDiscovery),
    availableSourceModels: availableSourceModels(BUILTIN_TABLE, states),
    concurrency: 4,
    apply,
    switchModel,
    switchVideoMode: vi.fn(),
    editRegion: vi.fn(),
    previewNode: vi.fn(),
    perform: vi.fn(),
    setPromptDraft: vi.fn(),
    takePromptFocus: vi.fn(),
    relocate: vi.fn(),
  };
  const render = async (overrides: Record<string, unknown> = {}) => {
    const actions = {
      ...baseActions,
      favoriteModels: options.favorites ?? [],
      onToggleFavoriteModel: toggleFavorite,
      ...overrides,
    };
    await act(async () =>
      root.render(
        createElement(ShellProvider, {
          port,
          children: createElement(
            BoardContext.Provider,
            { value: actions as never },
            createElement(TaskNodeView, { id: "t1", data: taskFlow.data, selected: true } as never),
          ),
        }),
      ),
    );
  };
  await render();
  return { apply, switchModel, toggleFavorite, render, port };
}

async function remount() {
  await act(async () => root.unmount());
  root = createRoot(container);
}

const trigger = () => container.querySelector('button[aria-label="模型"]') as HTMLButtonElement;
const search = () => container.querySelector('.model-picker-popover input[role="combobox"]') as HTMLInputElement | null;
const option = (id: string) => container.querySelector(`[role="option"][data-model-id="${id}"]`) as HTMLElement | null;
const optionIds = () => [...container.querySelectorAll<HTMLElement>('[role="option"]')].map((node) => node.dataset.modelId);
const chip = (text: string) => [...container.querySelectorAll<HTMLButtonElement>(".model-picker-chip")].find((button) => button.textContent?.trim() === text)!;

async function openWithClick() {
  await act(async () => trigger().click());
  return search()!;
}

async function typeSearch(value: string) {
  const input = search()!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function press(target: EventTarget, key: string) {
  await act(async () => {
    target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
  });
}

describe("任务节点模型选择浮层（#345）", () => {
  it("替换原生 select；点击打开即聚焦搜索，来源与分类筛选、空态、行内信息及鼠标选择完整标识", async () => {
    const { switchModel, apply } = await mountTask();
    expect(container.querySelector('select[aria-label="模型"]')).toBeNull();
    expect(trigger().getAttribute("aria-haspopup")).toBe("listbox");
    expect(trigger().textContent).toContain("Seedream 5.0 Flash");
    expect(trigger().textContent).toContain("lzxsvn");

    const input = await openWithClick();
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-controls")).toBe(container.querySelector('[role="listbox"]')?.id);
    expect(trigger().getAttribute("aria-expanded")).toBe("true");
    expect(optionIds()).toEqual([
      `lzxsvn/${QWEN}`,
      `lzxsvn/${GPT}`,
      `openai/${GPT}`,
      `lzxsvn/${FLASH}`,
      `openai/${FLASH}`,
      `lzxsvn/${HAPPYWAN}`,
    ]);

    const teamGpt = option(`lzxsvn/${GPT}`)!;
    const byokGpt = option(`openai/${GPT}`)!;
    expect(teamGpt.textContent).toContain("lzxsvn");
    expect(byokGpt.textContent).toContain("openai");
    expect(byokGpt.textContent).toContain("图片 · 旗舰");
    expect(byokGpt.textContent).toContain("参考图上限 16");
    expect(byokGpt.textContent).toContain("按美元 token 计费");
    expect(byokGpt.textContent).toContain("无人民币预估");
    expect(byokGpt.textContent).not.toContain("¥");
    const flashRow = option(`lzxsvn/${FLASH}`)!;
    expect(flashRow.textContent).toContain("图片 · 经济");
    expect(flashRow.textContent).toContain("参考图上限 10");
    expect(flashRow.textContent).toContain("¥0.12/张");
    expect(option(`lzxsvn/${HAPPYWAN}`)?.textContent).toContain("¥0.30–¥1.20/秒");

    // 当前有效选择只有一个明确标记；极速变体未与标准版并列。
    expect([...container.querySelectorAll('[role="option"][aria-selected="true"]')].map((node) => (node as HTMLElement).dataset.modelId)).toEqual([`lzxsvn/${FLASH}`]);
    expect(option(`lzxsvn/${FLASH}`)?.textContent).toContain("当前");
    expect(option(`lzxsvn/${HAPPYWAN_FAST}`)).toBeNull();

    await typeSearch("  OPENAI/GPT-IMAGE-2.6  ");
    expect(optionIds()).toEqual([`openai/${GPT}`]);
    await typeSearch("not-a-real-model");
    expect(optionIds()).toEqual([]);
    expect(container.querySelector('[role="listbox"]')?.textContent).toContain("没有匹配");

    await typeSearch("");
    await act(async () => chip("openai").click());
    expect(optionIds()).toEqual([`openai/${GPT}`, `openai/${FLASH}`]);
    expect(chip("openai").getAttribute("aria-pressed")).toBe("true");
    await act(async () => chip("视频").click());
    expect(optionIds()).toEqual([]);
    expect(container.querySelector('[role="listbox"]')?.textContent).toContain("当前分类没有可用模型");
    await act(async () => chip("全部分类").click());
    await act(async () => chip("收藏").click());
    expect(optionIds()).toEqual([]);
    expect(container.querySelector('[role="listbox"]')?.textContent).toContain("没有可用的已收藏模型");

    await act(async () => chip("openai").click());
    await act(async () => option(`openai/${FLASH}`)!.click());
    expect(switchModel).toHaveBeenCalledWith("t1", `openai/${FLASH}`);
    expect(apply).not.toHaveBeenCalled();
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger());
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
  });

  it("Enter/Space 打开；Escape 或点击外部仅关闭不改模型，Escape 归还触发器焦点", async () => {
    const { switchModel } = await mountTask();
    await press(trigger(), "Enter");
    expect(search()).not.toBeNull();
    expect(document.activeElement).toBe(search());
    await press(search()!, "Escape");
    expect(search()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    expect(switchModel).not.toHaveBeenCalled();

    await press(trigger(), " ");
    expect(search()).not.toBeNull();
    expect(document.activeElement).toBe(search());
    await act(async () => {
      document.body.dispatchEvent(new Event("pointerdown", { bubbles: true }));
    });
    expect(search()).toBeNull();
    expect(document.activeElement).not.toBe(trigger());
    expect(switchModel).not.toHaveBeenCalled();
    expect(option(`lzxsvn/${FLASH}`)).toBeNull();
    expect(trigger().textContent).toContain("Seedream 5.0 Flash");
  });

  it("上下键移动活动项、Enter 确认经 switchModel；aria-activedescendant 与活动项一致", async () => {
    const { switchModel } = await mountTask();
    const input = await openWithClick();
    const activeId = () => input.getAttribute("aria-activedescendant");
    const idOfOption = (modelId: string) => option(modelId)!.id;
    expect(activeId()).toBe(idOfOption(`lzxsvn/${FLASH}`));
    expect(option(`lzxsvn/${FLASH}`)?.parentElement?.classList.contains("is-active")).toBe(true);

    await press(input, "ArrowDown");
    expect(activeId()).toBe(idOfOption(`openai/${FLASH}`));
    expect(option(`openai/${FLASH}`)?.parentElement?.classList.contains("is-active")).toBe(true);
    await press(input, "ArrowUp");
    expect(activeId()).toBe(idOfOption(`lzxsvn/${FLASH}`));
    await press(input, "ArrowUp");
    expect(activeId()).toBe(idOfOption(`openai/${GPT}`));
    await press(input, "Enter");
    expect(switchModel).toHaveBeenCalledTimes(1);
    expect(switchModel).toHaveBeenCalledWith("t1", `openai/${GPT}`);
    expect(search()).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("锁定任务与只读画板均不能打开或改选", async () => {
    await mountTask({ locked: true });
    expect(trigger().disabled).toBe(true);
    await act(async () => trigger().click());
    await press(trigger(), "Enter");
    expect(search()).toBeNull();
    expect(trigger().getAttribute("aria-expanded")).toBe("false");

    await remount();
    await mountTask({ readOnly: true });
    expect(trigger().disabled).toBe(true);
    await act(async () => trigger().click());
    expect(search()).toBeNull();
  });

  it("不可用来源的已选模型保留原标识和标红/不可用文案，不自动改选；恢复可用后收藏重新出现", async () => {
    const keyMissing = [sourceState(TEAM, ALL_IDS), sourceState(OPENAI, [FLASH, GPT], false)];
    const oldFavorite = [`openai/${GPT}`];
    const first = await mountTask({ model: `openai/${GPT}`, states: keyMissing, favorites: oldFavorite });
    expect(trigger().classList.contains("is-unavailable")).toBe(true);
    expect(trigger().textContent).toContain("GPT Image 2.6 Sunburst · openai（未配置密钥）");
    await openWithClick();
    expect(optionIds().every((id) => id?.startsWith("lzxsvn/"))).toBe(true);
    expect(container.querySelector(`[role="option"][data-model-id="openai/${GPT}"]`)).toBeNull();
    expect([...container.querySelectorAll(".model-picker-chip")].map((node) => node.textContent?.trim())).not.toContain("openai");
    await act(async () => chip("收藏").click());
    expect(optionIds()).toEqual([]);
    expect(container.querySelector('[role="listbox"]')?.textContent).toContain("没有可用的已收藏模型");
    await press(search()!, "Escape");
    expect(first.switchModel).not.toHaveBeenCalled();
    expect(trigger().textContent).toContain(`GPT Image 2.6 Sunburst · openai（未配置密钥）`);

    await remount();
    const restored = await mountTask({ model: `openai/${GPT}`, favorites: oldFavorite });
    expect(trigger().classList.contains("is-unavailable")).toBe(false);
    await openWithClick();
    expect(optionIds()[0]).toBe(`openai/${GPT}`);
    const star = container.querySelector<HTMLButtonElement>(`button[aria-label="取消收藏 GPT Image 2.6 Sunburst（openai）"]`)!;
    expect(star.getAttribute("aria-pressed")).toBe("true");
    expect(restored.switchModel).not.toHaveBeenCalled();
  });

  it("行内收藏切换走完整来源标识；重挂载后收藏置顶、无重复、当前项高亮", async () => {
    const { toggleFavorite } = await mountTask({ favorites: [`openai/${GPT}`] });
    await openWithClick();
    expect(optionIds()).toEqual([
      `openai/${GPT}`,
      `lzxsvn/${QWEN}`,
      `lzxsvn/${GPT}`,
      `lzxsvn/${FLASH}`,
      `openai/${FLASH}`,
      `lzxsvn/${HAPPYWAN}`,
    ]);
    expect(optionIds()).toHaveLength(6);
    expect(new Set(optionIds()).size).toBe(6);
    const byokStar = container.querySelector<HTMLButtonElement>(`button[aria-label="取消收藏 GPT Image 2.6 Sunburst（openai）"]`)!;
    expect(byokStar.getAttribute("aria-pressed")).toBe("true");
    expect(byokStar.closest(".model-picker-row")?.querySelector('[role="option"]')?.getAttribute("aria-selected")).toBe("false");
    const flashStar = container.querySelector<HTMLButtonElement>(`button[aria-label="收藏 Seedream 5.0 Flash（lzxsvn）"]`)!;
    expect(flashStar.getAttribute("aria-pressed")).toBe("false");
    await act(async () => flashStar.click());
    expect(toggleFavorite).toHaveBeenCalledWith(`lzxsvn/${FLASH}`);
    expect(toggleFavorite).toHaveBeenCalledTimes(1);
    expect(search()).not.toBeNull();

    // 模拟应用重启：用刚切换并持久化后的收藏数组重新挂载。
    const persisted = toggleFavoriteModel([`openai/${GPT}`], `lzxsvn/${FLASH}`);
    expect(persisted).toEqual([`openai/${GPT}`, `lzxsvn/${FLASH}`]);
    await remount();
    await mountTask({ favorites: persisted });
    await openWithClick();
    expect(optionIds()).toEqual([
      `openai/${GPT}`,
      `lzxsvn/${FLASH}`,
      `lzxsvn/${QWEN}`,
      `lzxsvn/${GPT}`,
      `openai/${FLASH}`,
      `lzxsvn/${HAPPYWAN}`,
    ]);
    expect(new Set(optionIds()).size).toBe(6);
    expect([...container.querySelectorAll('[role="option"][aria-selected="true"]')].map((node) => (node as HTMLElement).dataset.modelId)).toEqual([`lzxsvn/${FLASH}`]);
    expect(option(`lzxsvn/${FLASH}`)?.textContent).toContain("当前");
    expect(option(`lzxsvn/${FLASH}`)?.parentElement?.classList.contains("is-selected")).toBe(true);
    expect(container.querySelector<HTMLButtonElement>(`button[aria-label="取消收藏 Seedream 5.0 Flash（lzxsvn）"]`)?.getAttribute("aria-pressed")).toBe("true");
  });
});
