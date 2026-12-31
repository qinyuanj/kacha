// @vitest-environment jsdom
// 模型来源切片视图交互主 owner：ModelSourcesProvider + 同形内存端口驱动选模浮层与视频极速切换。
// 候选排序/折叠/搜索过滤的纯逻辑由 modelChoices.test.ts 与 modelPickerLayout.test.ts 证明；
// 任务节点接线与冲突确认等跨切片护栏由 ui/modelPickerUi.test.tsx 与 videoNodes.test.tsx 覆盖。
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_TABLE, type CapabilityTable } from "../../core/capabilities";
import { DEFAULT_SETTINGS, type ModelSource } from "../../core/settings";
import { ModelPicker } from "./ModelPicker";
import { VideoSpeedField, useVideoSpeedSelection } from "./VideoSpeedField";
import { ModelSourcesProvider } from "./context";
import { createModelSourcesViewFixture } from "./testing/modelSourcesViewFixture";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const FLASH = "doubao-seedream-5-0-flash-260915";
const QWEN = "qwen-image-3.0-pro";
const GPT = "gpt-image-2.6-sunburst";
const HAPPYWAN = "happywan";
const HAPPYWAN_FAST = "happywan-prime";
const TEAM: ModelSource = { prefix: "lzxsvn", base_url: DEFAULT_SETTINGS.model_sources[0].base_url, protocol: "openai-compatible", enabled: true };
const OPENAI: ModelSource = { prefix: "openai", base_url: "https://relay.example/v1", protocol: "openai-compatible", enabled: true };
const ALL_IDS = [FLASH, QWEN, GPT, HAPPYWAN, HAPPYWAN_FAST];

type ViewFixture = Awaited<ReturnType<typeof createModelSourcesViewFixture>>;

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

async function twoSourceFixture(favorites: readonly string[] = []): Promise<ViewFixture> {
  return createModelSourcesViewFixture({
    sources: [TEAM, OPENAI],
    discovered: { lzxsvn: ALL_IDS, openai: [FLASH, GPT] },
    favorites,
    concurrency: 4,
  });
}

function mountPicker(fixture: ViewFixture, onPick = vi.fn(), disabled = false) {
  return act(async () => root.render(
    createElement(ModelSourcesProvider, {
      controller: fixture.controller,
      table: BUILTIN_TABLE,
      children: createElement(ModelPicker, {
        selectedId: `lzxsvn/${FLASH}`,
        label: `Seedream 5.0 Flash · lzxsvn`,
        currentAvailable: true,
        disabled,
        onPick,
      }),
    }),
  ));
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
    if (!event.defaultPrevented) button.click();
  });
}

describe("模型选择浮层交互契约", () => {
  it("打开即聚焦搜索；来源/分类筛选、空态、完整标识选择、焦点归还与 ARIA 关联", async () => {
    const fixture = await twoSourceFixture();
    const onPick = vi.fn();
    await mountPicker(fixture, onPick);
    const input = await openWithClick();
    expect(document.activeElement).toBe(input);
    expect(input.getAttribute("aria-expanded")).toBe("true");
    expect(input.getAttribute("aria-controls")).toBe(listbox()?.id);
    expect(listbox()?.getAttribute("aria-owns")).toBe([...container.querySelectorAll<HTMLElement>('[role="option"]')].map((n) => n.id).join(" "));
    expect(optionIds()).toContain(`lzxsvn/${GPT}`);
    expect(optionIds()).toContain(`openai/${GPT}`);
    expect(optionIds()).not.toContain(`lzxsvn/${HAPPYWAN_FAST}`);
    expect(new Set(optionIds()).size).toBe(optionIds().length);

    await typeSearch("  OPENAI/GPT-IMAGE-2.6  ");
    expect(optionIds()).toEqual([`openai/${GPT}`]);
    await typeSearch("not-a-real-model");
    expect(optionIds()).toEqual([]);
    expect(status()?.textContent).toContain("没有匹配");
    expect(listbox()).toBeNull();
    expect(input.getAttribute("aria-expanded")).toBe("false");
    await typeSearch("");
    await act(async () => chip("openai").click());
    expect(optionIds()).toEqual([`openai/${GPT}`, `openai/${FLASH}`]);
    await act(async () => chip("视频").click());
    expect(optionIds()).toEqual([]);
    expect(status()?.textContent).toContain("当前分类没有可用模型");
    await act(async () => chip("全部分类").click());
    await act(async () => option(`openai/${FLASH}`)!.click());
    expect(onPick).toHaveBeenCalledWith(`openai/${FLASH}`);
    expect(container.querySelector('[role="listbox"]')).toBeNull();
    expect(document.activeElement).toBe(trigger());
  });

  it("中文输入法组词期间 Enter/Escape/方向键不选模不关闭；组词结束后方向键与 Enter 恢复", async () => {
    const fixture = await twoSourceFixture();
    const onPick = vi.fn();
    await mountPicker(fixture, onPick);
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
    expect(onPick).not.toHaveBeenCalled();
    await act(async () => { input.dispatchEvent(new Event("compositionend", { bubbles: true })); });
    await press(input, "ArrowDown");
    const activeId = input.getAttribute("aria-activedescendant");
    const expected = container.querySelector<HTMLElement>(`#${activeId}`)?.dataset.modelId;
    await press(input, "Enter");
    expect(onPick).toHaveBeenCalledTimes(1);
    expect(onPick).toHaveBeenCalledWith(expected);
    expect(search()).toBeNull();
  });

  it("Enter/Space 打开；Escape 或点击外部仅关闭不改模型；Escape 与失焦归还/保留焦点", async () => {
    const fixture = await twoSourceFixture();
    const onPick = vi.fn();
    await mountPicker(fixture, onPick);
    await press(trigger(), "Enter");
    expect(search()).not.toBeNull();
    expect(document.activeElement).toBe(search());
    await press(search()!, "Escape");
    expect(search()).toBeNull();
    expect(document.activeElement).toBe(trigger());
    expect(onPick).not.toHaveBeenCalled();

    await press(trigger(), " ");
    expect(search()).not.toBeNull();
    await act(async () => { document.body.dispatchEvent(new Event("pointerdown", { bubbles: true })); });
    expect(search()).toBeNull();
    expect(document.activeElement).not.toBe(trigger());
    expect(onPick).not.toHaveBeenCalled();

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
  });

  it("真实状态更新下键盘收藏：置顶重排保持焦点；收藏页删行回到相邻项，删空回到搜索框", async () => {
    const fixture = await twoSourceFixture();
    const onPick = vi.fn();
    await mountPicker(fixture, onPick);
    await openWithClick();
    const flashStar = starFor(`lzxsvn/${FLASH}`);
    await activateByKeyboard(flashStar, " ");
    await vi.waitFor(() => expect(starFor(`lzxsvn/${FLASH}`).getAttribute("aria-pressed")).toBe("true"));
    expect(container.querySelector(".model-picker-group-label")?.textContent).toBe("收藏");
    await activateByKeyboard(starFor(`lzxsvn/${QWEN}`), "Enter");
    await vi.waitFor(() => expect(starFor(`lzxsvn/${QWEN}`).getAttribute("aria-pressed")).toBe("true"));
    await act(async () => chip("收藏").click());
    expect(optionIds()).toContain(`lzxsvn/${QWEN}`);
    expect(optionIds()).toContain(`lzxsvn/${FLASH}`);
    await activateByKeyboard(starFor(`lzxsvn/${QWEN}`), "Enter");
    await vi.waitFor(() => expect(optionIds()).not.toContain(`lzxsvn/${QWEN}`));
    expect(document.activeElement).toBe(starFor(`lzxsvn/${FLASH}`));
    await activateByKeyboard(starFor(`lzxsvn/${FLASH}`), " ");
    await vi.waitFor(() => expect(optionIds()).toEqual([]));
    expect(status()?.textContent).toContain("没有可用的已收藏模型");
    expect(document.activeElement).toBe(search());
    expect(onPick).not.toHaveBeenCalled();
  });

  it("上下键移动活动项、aria-activedescendant 一致；搜索框保留原生 Home/End 语义", async () => {
    const fixture = await twoSourceFixture();
    const onPick = vi.fn();
    await mountPicker(fixture, onPick);
    const input = await openWithClick();
    const activeId = () => input.getAttribute("aria-activedescendant");
    expect(activeId()).toBe(option(`lzxsvn/${FLASH}`)!.id);
    await press(input, "ArrowDown");
    expect(activeId()).toBe(option(`openai/${FLASH}`)!.id);
    await press(input, "ArrowUp");
    expect(activeId()).toBe(option(`lzxsvn/${FLASH}`)!.id);
    for (const init of [{ key: "Home" }, { key: "End" }, { key: "Home", shiftKey: true }, { key: "End", shiftKey: true }]) {
      let event!: KeyboardEvent;
      await act(async () => {
        event = new KeyboardEvent("keydown", { ...init, bubbles: true, cancelable: true });
        input.dispatchEvent(event);
      });
      expect(event.defaultPrevented).toBe(false);
    }
    const chipButton = chip("视频");
    chipButton.focus();
    let arrow: KeyboardEvent;
    await act(async () => {
      arrow = new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true, cancelable: true });
      chipButton.dispatchEvent(arrow);
    });
    expect(arrow!.defaultPrevented).toBe(true);
    expect(onPick).not.toHaveBeenCalled();
  });

  it("锁定或只读禁用触发器，不能展开或改选", async () => {
    const fixture = await twoSourceFixture();
    const onPick = vi.fn();
    await mountPicker(fixture, onPick, true);
    expect(trigger().disabled).toBe(true);
    await act(async () => trigger().click());
    await press(trigger(), "Enter");
    expect(search()).toBeNull();
    expect(onPick).not.toHaveBeenCalled();
  });
});

describe("同来源视频标准 / 极速分段切换", () => {
  function SpeedHarness(props: { modelId: string; listed?: boolean; resolution?: string; onSelect: (id: string) => void }) {
    const { control } = useVideoSpeedSelection(props.modelId, props.listed ?? true, props.resolution, props.onSelect);
    return createElement("div", null, control ? createElement(VideoSpeedField, { speed: control, locked: false }) : createElement("span", { className: "no-speed" }));
  }

  async function teamFixture(ids: readonly string[]): Promise<ViewFixture> {
    return createModelSourcesViewFixture({ sources: [TEAM], discovered: { lzxsvn: ids }, concurrency: 4 });
  }

  it("标准/极速切换写回同来源完整标识；未发现 Prime 时置灰并保留价格倍率", async () => {
    const both = await teamFixture([`happywan`, HAPPYWAN_FAST]);
    const onSelect = vi.fn();
    const mount = (fixture: ViewFixture, modelId: string) => act(async () => root.render(
      createElement(ModelSourcesProvider, {
        controller: fixture.controller,
        table: BUILTIN_TABLE,
        children: createElement(SpeedHarness, { modelId, onSelect }),
      }),
    ));
    await mount(both, `lzxsvn/${HAPPYWAN}`);
    const group = container.querySelector('[role="group"][aria-label="生成速度"]')!;
    const [stdBtn, fastBtn] = [...group.querySelectorAll("button")] as HTMLButtonElement[];
    expect(stdBtn.getAttribute("aria-pressed")).toBe("true");
    expect(fastBtn.disabled).toBe(false);
    expect(fastBtn.querySelector(".video-speed-mult")?.textContent).toBe("1.5×");
    await act(async () => fastBtn.click());
    expect(onSelect).toHaveBeenCalledWith(`lzxsvn/${HAPPYWAN_FAST}`);

    await mount(both, `lzxsvn/${HAPPYWAN_FAST}`);
    const [, fastActive] = [...container.querySelectorAll('[role="group"][aria-label="生成速度"] button')] as HTMLButtonElement[];
    expect(fastActive.getAttribute("aria-pressed")).toBe("true");
    onSelect.mockClear();
    const stdAgain = container.querySelector('[role="group"][aria-label="生成速度"] button') as HTMLButtonElement;
    await act(async () => stdAgain.click());
    expect(onSelect).toHaveBeenCalledWith(`lzxsvn/${HAPPYWAN}`);

    const stdOnly = await teamFixture([`happywan`]);
    await mount(stdOnly, `lzxsvn/${HAPPYWAN}`);
    const [, disabledFast] = [...container.querySelectorAll('[role="group"][aria-label="生成速度"] button')] as HTMLButtonElement[];
    expect(disabledFast.disabled).toBe(true);
    expect(disabledFast.title).toContain("未提供");
    expect(disabledFast.querySelector(".video-speed-mult")?.textContent).toBe("1.5×");
  });

  it("1080P 分辨率下极速倍率与每秒价格按当前档计算；无配对模型不渲染分段控件", async () => {
    const both = await teamFixture([`happywan`, HAPPYWAN_FAST]);
    const onSelect = vi.fn();
    await act(async () => root.render(
      createElement(ModelSourcesProvider, {
        controller: both.controller,
        table: BUILTIN_TABLE,
        children: createElement(SpeedHarness, { modelId: `lzxsvn/${HAPPYWAN}`, resolution: "1080P", onSelect }),
      }),
    ));
    const [, fastBtn] = [...container.querySelectorAll('[role="group"][aria-label="生成速度"] button')] as HTMLButtonElement[];
    expect(fastBtn.title).toContain("¥1.80/秒");
    expect(fastBtn.title).toContain("标准 ¥1.20/秒");
    expect(fastBtn.querySelector(".video-speed-mult")?.textContent).toBe("1.5×");
    expect(fastBtn.disabled).toBe(false);
    await act(async () => fastBtn.click());
    expect(onSelect).toHaveBeenCalledWith(`lzxsvn/${HAPPYWAN_FAST}`);
    await act(async () => root.render(
      createElement(ModelSourcesProvider, {
        controller: both.controller,
        table: BUILTIN_TABLE,
        children: createElement(SpeedHarness, { modelId: `lzxsvn/${QWEN}`, onSelect }),
      }),
    ));
    expect(container.querySelector('[aria-label="生成速度"]')).toBeNull();
  });

  it("目标变体缺少当前 1080P 档能力时置灰且点击不回调；切到 720P 恢复可选与报价", async () => {
    const tableWithoutFast1080: CapabilityTable = {
      ...BUILTIN_TABLE,
      models: BUILTIN_TABLE.models.map((model) =>
        model.model_id === HAPPYWAN_FAST && model.video
          ? { ...model, video: { ...model.video, resolutions: model.video.resolutions.filter((entry) => entry !== "1080P") } }
          : model,
      ),
    };
    const both = await teamFixture([`happywan`, HAPPYWAN_FAST]);
    const onSelect = vi.fn();
    const renderSpeed = (resolution: string) => act(async () => root.render(
      createElement(ModelSourcesProvider, {
        controller: both.controller,
        table: tableWithoutFast1080,
        children: createElement(SpeedHarness, { modelId: `lzxsvn/${HAPPYWAN}`, resolution, onSelect }),
      }),
    ));

    await renderSpeed("1080P");
    const [, blockedFast] = [...container.querySelectorAll('[role="group"][aria-label="生成速度"] button')] as HTMLButtonElement[];
    expect(blockedFast.disabled).toBe(true);
    expect(blockedFast.title).toContain("1080P");
    await act(async () => blockedFast.click());
    expect(onSelect).not.toHaveBeenCalled();

    await renderSpeed("720P");
    const [, fast720] = [...container.querySelectorAll('[role="group"][aria-label="生成速度"] button')] as HTMLButtonElement[];
    expect(fast720.disabled).toBe(false);
    expect(fast720.title).toContain("¥0.90/秒");
    expect(fast720.title).toContain("标准 ¥0.60/秒");
    await act(async () => fast720.click());
    expect(onSelect).toHaveBeenCalledWith(`lzxsvn/${HAPPYWAN_FAST}`);
  });

  it("标准版缺当前 1080P 档时速度栏置灰标准，但选模浮层仍以标准代表行为当前且点击不改选", async () => {
    const tableWithoutBase1080: CapabilityTable = {
      ...BUILTIN_TABLE,
      models: BUILTIN_TABLE.models.map((model) =>
        model.model_id === HAPPYWAN && model.video
          ? { ...model, video: { ...model.video, resolutions: model.video.resolutions.filter((entry) => entry !== "1080P") } }
          : model,
      ),
    };
    const both = await teamFixture([HAPPYWAN, HAPPYWAN_FAST]);
    const onSelect = vi.fn();
    const onPick = vi.fn();
    function DualHarness() {
      const { control, pickerValue } = useVideoSpeedSelection(`lzxsvn/${HAPPYWAN_FAST}`, true, "1080P", onSelect);
      return createElement(
        "div",
        null,
        control ? createElement(VideoSpeedField, { speed: control, locked: false }) : null,
        createElement(ModelPicker, {
          selectedId: pickerValue,
          label: "HappyWan Prime · lzxsvn",
          currentAvailable: true,
          disabled: false,
          onPick,
        }),
      );
    }
    await act(async () => root.render(
      createElement(ModelSourcesProvider, {
        controller: both.controller,
        table: tableWithoutBase1080,
        children: createElement(DualHarness),
      }),
    ));

    const [stdBtn] = [...container.querySelectorAll('[role="group"][aria-label="生成速度"] button')] as HTMLButtonElement[];
    expect(stdBtn.disabled).toBe(true);
    expect(stdBtn.title).toContain("1080P");

    await act(async () => (container.querySelector('button[aria-label="模型"]') as HTMLButtonElement).click());
    const base = option(`lzxsvn/${HAPPYWAN}`);
    expect(base).not.toBeNull();
    expect(base!.getAttribute("aria-selected")).toBe("true");
    expect(base!.textContent).toContain("当前");
    await act(async () => base!.click());
    expect(onPick).not.toHaveBeenCalled();
    expect(onSelect).not.toHaveBeenCalled();
  });
});
