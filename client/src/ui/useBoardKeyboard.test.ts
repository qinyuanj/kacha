// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBoard, type Board } from "../core/board";
import { createFakePort } from "../shell/testing/fakePort";
import { readClipboard, writeClipboard } from "./canvasKeyboard";
import { ShellProvider } from "./shell";
import { executeCopySelection, useBoardKeyboard } from "./useBoardKeyboard";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let canvasEl: HTMLDivElement;
let root: Root;
beforeEach(() => {
  writeClipboard(null);
  container = document.createElement("div");
  canvasEl = document.createElement("div");
  document.body.append(container, canvasEl);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); canvasEl.remove(); });

describe("useBoardKeyboard 快捷键与复制分派", () => {
  it("撤销/重做/菜单键/复制节点/复制图片成功与失败", async () => {
    const b: Board = {
      ...newBoard("t"),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [100, 100], extra: {}, text: "hi" },
        { id: "r1", type: "reference", pos: [0, 0], size: [100, 100], extra: {}, path: "a.png", sha256: "s", display_name: "a.png" },
      ],
    };
    const port = createFakePort({ copyImage: { ok: false, reason: "busy" } });
    const onUndo = vi.fn(), onRedo = vi.fn(), onOpenMenu = vi.fn(), toast = vi.fn();

    function Probe({ modalOpen }: { modalOpen: boolean }) {
      useBoardKeyboard({
        wrapper: { current: canvasEl }, boardRef: { current: b }, selectedRef: { current: new Set(["p1"]) },
        dialogOpen: { current: false }, modalOpen, onUndo, onRedo, onOpenMenu, toast, port,
      });
      return null;
    }
    await act(async () => root.render(createElement(ShellProvider, { port, children: createElement(Probe, { modalOpen: false }) })));

    for (const init of [
      { key: "z", ctrlKey: true }, { key: "z", ctrlKey: true, shiftKey: true },
      { key: "y", ctrlKey: true }, { key: "y", ctrlKey: true, shiftKey: true },
      { key: "c", ctrlKey: true }, { key: "F10", shiftKey: true }, { key: "ContextMenu" },
    ]) {
      window.dispatchEvent(new KeyboardEvent("keydown", { ...init, cancelable: true }));
    }
    expect(onUndo).toHaveBeenCalledTimes(1);
    expect(onRedo).toHaveBeenCalledTimes(2);
    expect(onOpenMenu).toHaveBeenCalledTimes(2);
    expect(readClipboard()?.nodes).toHaveLength(1);

    await executeCopySelection(b, ["r1"], port, toast);
    expect(toast).toHaveBeenCalledWith(expect.stringContaining("占用"));
    port.media.copyImage = async () => { throw new Error("io"); };
    await executeCopySelection(b, ["r1"], port, toast);
    port.media.copyImage = async () => ({ ok: true });
    await executeCopySelection(b, ["r1"], port, toast);
    await executeCopySelection(b, [], port, toast);

    await act(async () => root.render(createElement(ShellProvider, { port, children: createElement(Probe, { modalOpen: true }) })));
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", ctrlKey: true, cancelable: true }));
    expect(onUndo).toHaveBeenCalledTimes(1);
  });
});
