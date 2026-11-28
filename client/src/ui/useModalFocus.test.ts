// @vitest-environment jsdom
// 共享模态焦点与无障碍契约（useModalFocus）：aria-modal="true"、Escape 关闭（忙态可屏蔽）、挂载聚焦与卸载归还焦点；
// 同时覆盖接入该契约的 SendTextDialog / SettingsPanel / RunConfirmDialog 的键盘关闭与焦点归还。
import { act, createElement } from "react";
import { createRoot, type Root as ReactRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS } from "../core/settings";
import type { ConfirmItem } from "../core/submission";
import { createFakePort } from "../shell/testing/fakePort";
import { RunConfirmDialog } from "./RunConfirmDialog";
import { SendTextDialog } from "./SendTextDialog";
import { SettingsPanel } from "./SettingsPanel";
import { ShellProvider } from "./shell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let trigger: HTMLButtonElement;
let dom: ReactRoot;

beforeEach(() => {
  trigger = document.createElement("button");
  trigger.textContent = "触发器";
  container = document.createElement("div");
  document.body.append(trigger, container);
  trigger.focus();
  dom = createRoot(container);
});

afterEach(async () => {
  await act(async () => dom.unmount());
  container.remove();
  trigger.remove();
});

const sampleItem: ConfirmItem = {
  taskId: "t1",
  modelName: "qwen-image-3.0",
  firstLine: "一只猫",
  send: {
    text: "完整发送文本",
    nativeNegativePrompt: "模糊",
    workflow: "text_to_image",
    negativeInlined: false,
    referenceCount: 0,
    referenceProblems: { issues: [], warnings: [], unreferenced: [] },
  },
  reasons: [],
  warnings: [],
};

describe("弹窗焦点、aria-modal 与 Escape 契约", () => {
  it("SendTextDialog 带 aria-modal，支持复制、Escape 关闭，并在卸载后归还焦点", async () => {
    const onCopy = vi.fn();
    const onClose = vi.fn();
    await act(async () => dom.render(createElement(SendTextDialog, { item: sampleItem, onCopy, onClose })));
    const dialog = container.querySelector<HTMLElement>("[role='dialog']")!;
    expect(dialog.getAttribute("aria-modal")).toBe("true");
    expect(dialog.contains(document.activeElement)).toBe(true);

    const copyBtn = [...dialog.querySelectorAll("button")].find((b) => b.textContent?.trim() === "复制")!;
    await act(async () => copyBtn.click());
    expect(onCopy).toHaveBeenCalledWith("完整发送文本");

    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);

    await act(async () => dom.render(null));
    expect(document.activeElement).toBe(trigger);
  });

  it("RunConfirmDialog 与 SettingsPanel 均带 aria-modal、响应 Escape 关闭并在卸载后归还焦点", async () => {
    const onCancel = vi.fn();
    await act(async () =>
      dom.render(createElement(RunConfirmDialog, { items: [sampleItem], scope: "selection", onConfirm: vi.fn(), onCancel })),
    );
    expect(container.querySelector("[role='dialog']")?.getAttribute("aria-modal")).toBe("true");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onCancel).toHaveBeenCalledTimes(1);
    await act(async () => dom.render(null));
    expect(document.activeElement).toBe(trigger);

    trigger.focus();
    const onClose = vi.fn();
    const port = createFakePort();
    const fakeSettings = {
      loaded: true,
      file: "ok",
      fileProblem: null,
      settings: DEFAULT_SETTINGS,
      apiKey: "",
      keyPersistence: "persisted",
      discovery: { source: "none" },
      save: vi.fn(async () => null),
      testConnection: vi.fn(async () => ({ ok: true as const, count: 1 })),
      setTheme: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof SettingsPanel>[0]["settings"];
    await act(async () => dom.render(createElement(ShellProvider, { port, children: createElement(SettingsPanel, { settings: fakeSettings, onClose }) })));
    expect(container.querySelector("[role='dialog']")?.getAttribute("aria-modal")).toBe("true");
    expect(document.activeElement?.getAttribute("aria-label")).toBe("关闭");
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true }));
    });
    expect(onClose).toHaveBeenCalledTimes(1);
    await act(async () => dom.render(null));
    expect(document.activeElement).toBe(trigger);
  });
});
