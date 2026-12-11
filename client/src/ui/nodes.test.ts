// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { BUILTIN_TABLE, findModel } from "../core/capabilities";
import type { TaskStatus } from "../core/run";
import { createFakePort } from "../shell/testing/fakePort";
import { BoardContext } from "./context";
import { ImageNode, LayerCountInput, ModelInfo, PromptNodeView, RatioCombo, ResultNodeView, StatusBadge } from "./nodes";
import { ShellProvider } from "./shell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.mock("@xyflow/react", async () => {
  const { createElement: h } = await import("react");
  return {
    NodeResizer: (props: { isVisible?: boolean }) => h("div", { "data-testid": "resizer", "data-visible": String(Boolean(props.isVisible)) }),
    Handle: (props: { id?: string }) => h("div", { "data-handle": props.id }),
    Position: { Left: "left", Right: "right", Top: "top", Bottom: "bottom" },
    useNodeId: () => "n1",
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
    const actions = {
      table: BUILTIN_TABLE, discovery: { source: "live" as const, ids: [] as string[], fetchedAt: "0" },
      userRoot: "/root", apply: vi.fn(), preview: vi.fn(), relocate: vi.fn(), pickReference: vi.fn(),
      saveAs: vi.fn(), copy: vi.fn(), regenerate: vi.fn(), cancelTask: vi.fn(), viewSendText: vi.fn(),
      addAsReference: vi.fn(), continueEditing: vi.fn(), openExternal: vi.fn(),
      setPromptDraft: vi.fn(), clearPromptDraft: vi.fn(), promptDrafts: new Map<string, string>(),
    };
    const inBoard = (el: ReactElement) => createElement(BoardContext.Provider, { value: actions as never, children: el });

    const onClose = vi.fn();
    await show(inBoard(createElement(ModelInfo, { modelId: "qwen-image-3.0-pro", onClose })));
    expect(container.textContent).toContain("旗舰");
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(onClose).toHaveBeenCalled();
    await show(inBoard(createElement(ModelInfo, { modelId: "missing", onClose })));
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
});
