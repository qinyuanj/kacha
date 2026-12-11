// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ClipboardContent } from "../core/clipboardDispatch";
import type { Clip } from "../core/iterate";
import { nodeMarker } from "../core/pageInput";
import { writeClipboard } from "./canvasKeyboard";
import { executeCanvasPaste, useCanvasPaste } from "./canvasPaste";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const clipOf = (id: string): Clip => ({ nodes: [{ id, type: "prompt", pos: [100, 200], size: [240, 120], text: id, extra: {} }], edges: [] });

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); writeClipboard(null); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

describe("canvasPaste 粘贴接管与命令执行", () => {
  it("executeCanvasPaste 与 useCanvasPaste 覆盖图片、节点、只读、模态与异常分支", async () => {
    const file = new File([new Uint8Array([1, 2])], "a.png", { type: "image/png" });
    const toast = vi.fn(), importPastedImages = vi.fn(), apply = vi.fn();
    let clipResp: ClipboardContent | null = { kind: "images", text: null, images: [file], reason: null, readFailureCount: 0 };

    const exec = (readOnly = false, explicit = false) => executeCanvasPaste({
      at: [10, 20], readOnly, modal: false, textFocus: false, explicit,
      readClipboard: async () => clipResp, toast, importPastedImages, apply,
    });
    await exec();
    expect(importPastedImages).toHaveBeenCalledWith([file], { x: 10, y: 20 });
    clipResp = { kind: "mark", text: nodeMarker(1), images: [], reason: null, readFailureCount: 0 };
    writeClipboard(clipOf("p1"));
    await exec(false, true);
    expect(apply).toHaveBeenCalled();
    await exec(true);
    clipResp = { kind: "text", text: "plain", images: [], reason: null, readFailureCount: 0 };
    await exec(false, true);
    clipResp = null;
    await exec();
    await executeCanvasPaste({ at: [0, 0], readOnly: false, modal: false, textFocus: false, readClipboard: async () => { throw new Error("io"); }, toast, importPastedImages, apply });

    const wrapper = document.createElement("div");
    document.body.appendChild(wrapper);
    function Probe({ modalOpen }: { modalOpen: boolean }) {
      useCanvasPaste({
        wrapper: { current: wrapper }, dialogOpen: { current: false }, readOnly: false, modalOpen,
        isEditableTarget: (t) => t instanceof HTMLInputElement,
        centerPosition: () => ({ x: 50, y: 60 }), screenToFlowPosition: (p) => p,
        readClipboard: async () => ({ kind: "images", text: null, images: [file], reason: null, readFailureCount: 0 }),
        toast, importPastedImages, apply,
      });
      return null;
    }
    await act(async () => root.render(createElement(Probe, { modalOpen: false })));
    wrapper.dispatchEvent(new MouseEvent("pointermove", { clientX: 30, clientY: 40 }));
    await act(async () => { window.dispatchEvent(new Event("paste", { cancelable: true })); });
    wrapper.dispatchEvent(new MouseEvent("pointerleave"));
    await act(async () => { window.dispatchEvent(new Event("paste", { cancelable: true })); });
    await act(async () => root.render(createElement(Probe, { modalOpen: true })));
    await act(async () => { window.dispatchEvent(new Event("paste", { cancelable: true })); });
    wrapper.remove();
  });
});
