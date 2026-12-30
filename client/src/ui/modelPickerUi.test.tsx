// @vitest-environment jsdom
// 模型选择浮层的唯一 UI 主 owner：ARIA/键盘/焦点、来源隔离、行内信息、收藏与 switchModel 接线。
// 候选排序、搜索/筛选与偏好持久化的纯逻辑由 core/modelPicker.test.ts 与 slices/modelSources/controller.test.ts 证明。
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBoard, type Board } from "../core/board";
import { BUILTIN_TABLE } from "../core/capabilities";
import { toggleFavoriteModel } from "../core/modelFavorites";
import { availableModels, availableSourceModels, DEFAULT_SETTINGS, type ModelSource, type SourceState } from "../core/settings";
import { createFakePort } from "../shell/testing/fakePort";
import { canvasNodes } from "./canvasNodes";
import { BoardContext } from "./context";
import { ModelPicker } from "./ModelPicker";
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
const OPENAI: ModelSource = { prefix: "openai", base_url: "https://relay.example/v1", protocol: "openai-compatible" };
const ALL_IDS = [FLASH, QWEN, GPT, HAPPYWAN, HAPPYWAN_FAST];

function sourceState(source: ModelSource, ids: string[], keyConfigured = true): SourceState {
  return { source, keyConfigured, discovery: { source: "live", ids, fetchedAt: "2026-12-27T00:00:00Z" } };
}

function failedSourceState(source: ModelSource, keyConfigured = true): SourceState {
  return { source, keyConfigured, discovery: { source: "none", failed: true } };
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
  let states = options.states ?? TWO_SOURCES;
  let favorites = options.favorites ?? [];
  const board = boardWith(options.model ?? `lzxsvn/${FLASH}`);
  const flowFor = (current: readonly SourceState[]) => {
    const sources = Object.fromEntries(current.map((state) => [state.source.prefix, state]));
    const teamDiscovery = current.find((state) => state.source.prefix === "lzxsvn")?.discovery ?? { source: "none" as const };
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
    return rfNodes.find((node) => node.id === "t1") as TaskFlowNode;
  };
  let taskFlow = flowFor(states);
  const switchModel = vi.fn();
  const apply = vi.fn();
  const toggleFavorite = vi.fn();
  const port = createFakePort();
  const render = async (overrides: Record<string, unknown> = {}) => {
    const teamDiscovery = states.find((state) => state.source.prefix === "lzxsvn")?.discovery ?? { source: "none" as const };
    const actions = {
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
      favoriteModels: favorites,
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
  const refreshStates = async (next: readonly SourceState[], overrides: Record<string, unknown> = {}) => {
    states = next;
    taskFlow = flowFor(states);
    await render(overrides);
  };
  return { apply, switchModel, toggleFavorite, render, refreshStates, port };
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
const listbox = () => container.querySelector('[role="listbox"]') as HTMLElement | null;
const status = () => container.querySelector('.model-picker-empty[role="status"]') as HTMLElement | null;
const starFor = (id: string) => container.querySelector<HTMLButtonElement>(`.model-picker-row[data-model-id="${id}"] .model-picker-favorite`)!;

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

async function activateByKeyboard(button: HTMLButtonElement, key: "Enter" | " " = "Enter") {
  button.focus();
  await act(async () => {
    const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true });
    button.dispatchEvent(event);
    // jsdom 不会替原生 button 合成键盘激活的 click；真实浏览器与 Playwright 会。
    if (!event.defaultPrevented) button.click();
  });
}

function PickerHarness({ initialFavorites, onPick }: { initialFavorites: readonly string[]; onPick: (modelId: string) => void }) {
  const [favorites, setFavorites] = useState<readonly string[]>(initialFavorites);
  return createElement(ModelPicker, {
    table: BUILTIN_TABLE,
    availableModels: [],
    availableSourceModels: availableSourceModels(BUILTIN_TABLE, TWO_SOURCES),
    selectedId: `lzxsvn/${FLASH}`,
    label: "Seedream 5.0 Flash · lzxsvn",
    currentAvailable: true,
    disabled: false,
    favoriteModels: favorites,
    onToggleFavorite: (favoriteId: string) => setFavorites((previous) => toggleFavoriteModel(previous, favoriteId)),
    onPick,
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
    // 候选顺序、极速折叠与精确价格/参考图上限由 core/modelPicker.test.ts 独占；这里只守浮层渲染接线。
    const teamGpt = option(`lzxsvn/${GPT}`)!;
    const byokGpt = option(`openai/${GPT}`)!;
    expect(teamGpt).not.toBeNull();
    expect(byokGpt).not.toBeNull();
    expect(option(`lzxsvn/${FLASH}`)).not.toBeNull();
    expect(teamGpt.querySelector(".model-picker-source")?.textContent).toBe("lzxsvn");
    expect(byokGpt.querySelector(".model-picker-source")?.textContent).toBe("openai");
    expect(byokGpt.querySelectorAll(".model-picker-option-meta .model-picker-tag")).toHaveLength(4);
    expect(byokGpt.querySelector(".model-picker-price")?.classList.contains("is-note")).toBe(true);
    expect(option(`lzxsvn/${FLASH}`)!.querySelector(".model-picker-price")?.classList.contains("is-note")).toBe(false);

    // 当前有效选择只有一个明确标记。
    expect([...container.querySelectorAll('[role="option"][aria-selected="true"]')].map((node) => (node as HTMLElement).dataset.modelId)).toEqual([`lzxsvn/${FLASH}`]);
    expect(option(`lzxsvn/${FLASH}`)?.textContent).toContain("当前");

    await typeSearch("  OPENAI/GPT-IMAGE-2.6  ");
    expect(optionIds()).toEqual([`openai/${GPT}`]);
    await typeSearch("not-a-real-model");
    expect(optionIds()).toEqual([]);
    expect(status()?.textContent).toContain("没有匹配");
    expect(listbox()).toBeNull();
    expect(input.getAttribute("aria-expanded")).toBe("false");
    expect(input.hasAttribute("aria-controls")).toBe(false);
    expect(input.hasAttribute("aria-activedescendant")).toBe(false);

    await typeSearch("");
    expect(listbox()).not.toBeNull();
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-controls")).toBe(listbox()?.id);
    expect(input.getAttribute("aria-activedescendant")).toBe(
      container.querySelector<HTMLElement>('.model-picker-row.is-active [role="option"]')?.id,
    );
    await act(async () => chip("openai").click());
    expect(optionIds()).toEqual([`openai/${GPT}`, `openai/${FLASH}`]);
    expect(chip("openai").getAttribute("aria-pressed")).toBe("true");
    await act(async () => chip("视频").click());
    expect(optionIds()).toEqual([]);
    expect(status()?.textContent).toContain("当前分类没有可用模型");
    await act(async () => chip("全部分类").click());
    await act(async () => chip("收藏").click());
    expect(optionIds()).toEqual([]);
    expect(status()?.textContent).toContain("没有可用的已收藏模型");

    await act(async () => chip("openai").click());
    await act(async () => option(`openai/${FLASH}`)!.click());
    expect(switchModel).toHaveBeenCalledWith("t1", `openai/${FLASH}`);
    expect(apply).not.toHaveBeenCalled();
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger());
    expect(trigger().getAttribute("aria-expanded")).toBe("false");
  });

  it("listbox 仅通过 aria-owns 关联 option；收藏按钮与空态在语义树外", async () => {
    const { switchModel } = await mountTask();
    await openWithClick();
    const box = listbox()!;
    const options = [...container.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(box.querySelector('button, [role="option"], [role="status"]')).toBeNull();
    expect(box.getAttribute("aria-owns")).toBe(options.map((node) => node.id).join(" "));
    expect(container.querySelectorAll(".model-picker-row .model-picker-favorite")).toHaveLength(options.length);
    expect(switchModel).not.toHaveBeenCalled();
  });

  it("没有任何可用来源模型时显示全局空态，不自动改选", async () => {
    const { switchModel } = await mountTask({ states: [], favorites: [`lzxsvn/${FLASH}`] });
    await openWithClick();
    expect(optionIds()).toEqual([]);
    expect(status()?.textContent).toBe("当前没有可用的来源模型");
    expect(listbox()).toBeNull();
    expect(trigger().classList.contains("is-unavailable")).toBe(true);
    expect(trigger().textContent).toContain("来源不可用");
    expect(switchModel).not.toHaveBeenCalled();
  });

  it("同挂载刷新来源：发现失败隐藏收藏但保留当前值，恢复后收藏重现，搜索与刷新均不调用 switchModel", async () => {
    const model = `openai/${GPT}`;
    const favorites = [model];
    const { switchModel, apply, refreshStates } = await mountTask({ model, favorites });
    await openWithClick();
    expect(optionIds()[0]).toBe(model);
    expect(container.querySelector<HTMLButtonElement>(`button[aria-label="取消收藏 GPT Image 2.6 Sunburst（openai）"]`)?.getAttribute("aria-pressed")).toBe("true");
    await typeSearch("openai/gpt");
    expect(optionIds()).toEqual([model]);
    await typeSearch("");

    await refreshStates([sourceState(TEAM, ALL_IDS), failedSourceState(OPENAI)]);
    expect(trigger().classList.contains("is-unavailable")).toBe(true);
    expect(trigger().textContent).toContain("模型发现失败");
    expect(optionIds().some((id) => id?.startsWith("openai/"))).toBe(false);
    expect([...container.querySelectorAll(".model-picker-chip")].map((node) => node.textContent?.trim())).not.toContain("openai");
    await act(async () => chip("收藏").click());
    expect(optionIds()).toEqual([]);
    expect(status()?.textContent).toContain("没有可用的已收藏模型");
    expect(listbox()).toBeNull();
    expect(switchModel).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();

    await refreshStates(TWO_SOURCES);
    expect(trigger().classList.contains("is-unavailable")).toBe(false);
    expect(trigger().textContent).toContain("GPT Image 2.6 Sunburst · openai");
    expect(optionIds()).toEqual([model]);
    expect(container.querySelector<HTMLButtonElement>(`button[aria-label="取消收藏 GPT Image 2.6 Sunburst（openai）"]`)?.getAttribute("aria-pressed")).toBe("true");
    expect(switchModel).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });

  it("中文输入法组词期间 Enter、Escape 与方向键不选模、不关闭；组词结束后恢复正常", async () => {
    const { switchModel } = await mountTask();
    const input = await openWithClick();
    const activeBefore = input.getAttribute("aria-activedescendant");
    await act(async () => {
      input.dispatchEvent(new Event("compositionstart", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true, isComposing: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true, isComposing: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true, isComposing: true }));
    });
    expect(input.getAttribute("aria-activedescendant")).toBe(activeBefore);
    expect(search()).not.toBeNull();
    expect(switchModel).not.toHaveBeenCalled();

    await act(async () => {
      input.dispatchEvent(new Event("compositionend", { bubbles: true }));
    });
    await press(input, "ArrowDown");
    await press(input, "Enter");
    expect(switchModel).toHaveBeenCalledWith("t1", `openai/${FLASH}`);
    expect(search()).toBeNull();
  });

  it("真实状态更新下键盘收藏：重排保持焦点；收藏页删行回到相邻控件，删空回到搜索框", async () => {
    const onPick = vi.fn();
    await act(async () => root.render(createElement(PickerHarness, { initialFavorites: [], onPick })));
    await openWithClick();
    const flashStar = starFor(`lzxsvn/${FLASH}`);
    await activateByKeyboard(flashStar, " ");
    expect(starFor(`lzxsvn/${FLASH}`)).toBe(flashStar);
    expect(document.activeElement).toBe(flashStar);
    expect(flashStar.getAttribute("aria-pressed")).toBe("true");
    expect(container.querySelector(".model-picker-group-label")?.textContent).toBe("收藏");

    await activateByKeyboard(starFor(`lzxsvn/${QWEN}`), "Enter");
    expect(starFor(`lzxsvn/${QWEN}`).getAttribute("aria-pressed")).toBe("true");
    await act(async () => chip("收藏").click());
    expect(optionIds()).toContain(`lzxsvn/${QWEN}`);
    expect(optionIds()).toContain(`lzxsvn/${FLASH}`);

    await activateByKeyboard(starFor(`lzxsvn/${QWEN}`), "Enter");
    expect(optionIds()).not.toContain(`lzxsvn/${QWEN}`);
    expect(document.activeElement).toBe(starFor(`lzxsvn/${FLASH}`));
    await activateByKeyboard(starFor(`lzxsvn/${FLASH}`), " ");
    expect(optionIds()).toEqual([]);
    expect(status()?.textContent).toContain("没有可用的已收藏模型");
    expect(document.activeElement).toBe(search());
    expect(onPick).not.toHaveBeenCalled();
  });

  it("实际选中极速变体的任务节点打开选择器时展示标准版为当前项，点击当前项不降级改选", async () => {
    const { switchModel } = await mountTask({ model: `lzxsvn/${HAPPYWAN_FAST}` });
    await openWithClick();
    const base = option(`lzxsvn/${HAPPYWAN}`)!;
    expect(base.getAttribute("aria-selected")).toBe("true");
    expect(base.textContent).toContain("当前");
    await act(async () => base.click());
    expect(switchModel).not.toHaveBeenCalled();
    expect(search()).toBeNull();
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
    expect(container.querySelector(`[role="option"][data-model-id="openai/${GPT}"]`)).toBeNull();
    expect([...container.querySelectorAll(".model-picker-chip")].map((node) => node.textContent?.trim())).not.toContain("openai");
    await act(async () => chip("收藏").click());
    expect(optionIds()).toEqual([]);
    expect(status()?.textContent).toContain("没有可用的已收藏模型");
    expect(listbox()).toBeNull();
    await press(search()!, "Escape");
    expect(first.switchModel).not.toHaveBeenCalled();
    expect(trigger().textContent).toContain(`GPT Image 2.6 Sunburst · openai（未配置密钥）`);

    await remount();
    const restored = await mountTask({ model: `openai/${GPT}`, favorites: oldFavorite });
    expect(trigger().classList.contains("is-unavailable")).toBe(false);
    await openWithClick();
    expect(option(`openai/${GPT}`)).not.toBeNull();
    const star = container.querySelector<HTMLButtonElement>(`button[aria-label="取消收藏 GPT Image 2.6 Sunburst（openai）"]`)!;
    expect(star.getAttribute("aria-pressed")).toBe("true");
    expect(restored.switchModel).not.toHaveBeenCalled();
  });

  it("行内收藏切换走完整来源标识；收藏置顶、无重复、当前项高亮", async () => {
    const { toggleFavorite, switchModel, apply, render } = await mountTask({ favorites: [`openai/${GPT}`] });
    await openWithClick();
    expect(container.querySelector(".model-picker-group-label")?.textContent).toBe("收藏");
    const byokStar = container.querySelector<HTMLButtonElement>(`button[aria-label="取消收藏 GPT Image 2.6 Sunburst（openai）"]`)!;
    expect(byokStar.getAttribute("aria-pressed")).toBe("true");
    expect(byokStar.closest(".model-picker-row")?.querySelector('[role="option"]')?.getAttribute("aria-selected")).toBe("false");
    const flashStar = container.querySelector<HTMLButtonElement>(`button[aria-label="收藏 Seedream 5.0 Flash（lzxsvn）"]`)!;
    expect(flashStar.getAttribute("aria-pressed")).toBe("false");
    await act(async () => flashStar.click());
    expect(toggleFavorite).toHaveBeenCalledWith(`lzxsvn/${FLASH}`);
    expect(toggleFavorite).toHaveBeenCalledTimes(1);
    expect(search()).not.toBeNull();
    expect(switchModel).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();

    // 父级状态更新后只重绘收藏 prop；持久化与重启往返由 App.test.ts 独占覆盖。
    await render({ favoriteModels: [`openai/${GPT}`, `lzxsvn/${FLASH}`] });
    expect(container.querySelectorAll(".model-picker-group-label")[0]?.textContent).toBe("收藏");
    expect(container.querySelectorAll(".model-picker-row .model-picker-favorite[aria-pressed='true']")).toHaveLength(2);
    expect([...container.querySelectorAll('[role="option"][aria-selected="true"]')].map((node) => (node as HTMLElement).dataset.modelId)).toEqual([`lzxsvn/${FLASH}`]);
    expect(option(`lzxsvn/${FLASH}`)?.textContent).toContain("当前");
    expect(option(`lzxsvn/${FLASH}`)?.parentElement?.classList.contains("is-selected")).toBe(true);
    expect(container.querySelector<HTMLButtonElement>(`button[aria-label="取消收藏 Seedream 5.0 Flash（lzxsvn）"]`)?.getAttribute("aria-pressed")).toBe("true");
  });

  it("停用来源保留密钥与有效缓存也不进候选/收藏，旧任务保留标识并标红，恢复启用后收藏重现", async () => {
    const disabled: ModelSource = { ...OPENAI, enabled: false };
    const cachedState = (source: ModelSource): SourceState => ({
      source, keyConfigured: true, discovery: { source: "cached", ids: [FLASH, GPT], fetchedAt: "2026-12-27T00:00:00Z" },
    });
    const favorite = [`openai/${GPT}`];
    const first = await mountTask({ model: `openai/${GPT}`, states: [sourceState(TEAM, ALL_IDS), cachedState(disabled)], favorites: favorite });
    expect(container.querySelector(".node-task")?.classList.contains("node-error")).toBe(true);
    expect(trigger().classList.contains("is-unavailable")).toBe(true);
    expect(trigger().textContent).toContain("GPT Image 2.6 Sunburst · openai（来源已停用）");
    await openWithClick();
    expect(option(`openai/${GPT}`)).toBeNull();
    expect([...container.querySelectorAll(".model-picker-chip")].map((node) => node.textContent?.trim())).not.toContain("openai");
    await act(async () => chip("收藏").click());
    expect(optionIds()).toEqual([]);
    expect(status()?.textContent).toContain("没有可用的已收藏模型");
    expect(first.switchModel).not.toHaveBeenCalled();

    await first.refreshStates([sourceState(TEAM, ALL_IDS), cachedState({ ...OPENAI, enabled: true })]);
    expect(container.querySelector(".node-task")?.classList.contains("node-error")).toBe(false);
    expect(trigger().classList.contains("is-unavailable")).toBe(false);
    expect(trigger().textContent).toContain("GPT Image 2.6 Sunburst · openai");
    expect(option(`openai/${GPT}`)).not.toBeNull();
    const star = container.querySelector<HTMLButtonElement>(`button[aria-label="取消收藏 GPT Image 2.6 Sunburst（openai）"]`)!;
    expect(star.getAttribute("aria-pressed")).toBe("true");
    expect(first.switchModel).not.toHaveBeenCalled();
  });

  it("Tab 离开浮层即收起并保留新焦点；Escape 仅在选择器拥有焦点时消费", async () => {
    await mountTask();
    await openWithClick();
    const outside = document.createElement("button");
    outside.textContent = "外部控件";
    container.appendChild(outside);
    await act(async () => {
      search()!.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: outside }));
      outside.focus();
    });
    expect(search()).toBeNull();
    expect(document.activeElement).toBe(outside);
    expect(trigger().getAttribute("aria-expanded")).toBe("false");

    await openWithClick();
    const activeSpy = vi.spyOn(document, "activeElement", "get").mockReturnValue(outside);
    let escape: KeyboardEvent;
    try {
      escape = new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true });
      await act(async () => { document.dispatchEvent(escape); });
    } finally {
      activeSpy.mockRestore();
    }
    expect(escape!.defaultPrevented).toBe(false);
    expect(search()).not.toBeNull();
    expect(document.activeElement).toBe(search());
    await press(search()!, "Escape");
    expect(search()).toBeNull();
    expect(document.activeElement).toBe(trigger());

    // 无 relatedTarget 的短暂失焦若随后焦点仍留在浮层内保持打开，真正落到外部则收起。
    await openWithClick();
    await act(async () => {
      search()!.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(search()).not.toBeNull();

    await act(async () => {
      search()!.blur();
      search()!.dispatchEvent(new FocusEvent("focusout", { bubbles: true, relatedTarget: null }));
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(search()).toBeNull();
  });

  it("搜索框 Home/End 与 Shift+Home/End 保留原生选区语义；浮层内按钮聚焦时方向键不穿透也不改活动项", async () => {
    const { switchModel } = await mountTask();
    const input = await openWithClick();
    const activeBefore = input.getAttribute("aria-activedescendant");
    for (const init of [{ key: "Home" }, { key: "End" }, { key: "Home", shiftKey: true }, { key: "End", shiftKey: true }]) {
      let event!: KeyboardEvent;
      await act(async () => {
        event = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
        input.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(false);
      expect(input.getAttribute("aria-activedescendant")).toBe(activeBefore);
    }

    const chipButton = chip("视频");
    chipButton.focus();
    let arrow: KeyboardEvent;
    await act(async () => {
      arrow = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
      chipButton.dispatchEvent(arrow);
    });
    expect(arrow!.defaultPrevented).toBe(true);
    expect(input.getAttribute("aria-activedescendant")).toBe(activeBefore);
    const star = starFor(`lzxsvn/${FLASH}`);
    star.focus();
    await act(async () => {
      star.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true }));
    });
    expect(input.getAttribute("aria-activedescendant")).toBe(activeBefore);
    expect(switchModel).not.toHaveBeenCalled();
  });
});
