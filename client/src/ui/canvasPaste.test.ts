// @vitest-environment jsdom
import { act, createElement, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type ResultNode } from "../core/board";
import { BUILTIN_TABLE } from "../core/capabilities";
import type { ClipboardContent } from "../core/clipboardDispatch";
import { editBoard, type BoardChange, type EditEnv } from "../core/edit";
import { resultCopyText } from "../core/hoverInfo";
import type { Clip } from "../core/iterate";
import { nodeMarker } from "../core/pageInput";
import { ARCHIVE_TEXT, PASTE_TEXT } from "./boardText";
import { writeClipboard } from "./canvasKeyboard";
import { executeCanvasPaste, useCanvasPaste } from "./canvasPaste";
import { useCanvasApply } from "./useCanvasApply";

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

  it("「复制提示词与参数」文本界面接线：Ctrl+V 与右键显式粘贴落 apply、只读提示拒绝、未知模型提示原因", async () => {
    const src: ResultNode = {
      id: "src", type: "result", pos: [0, 0], size: [200, 200], extra: {},
      task_id: "t1", file: "a.png", path: "d/t1/a.png", layer_count: 0,
      record: {
        model: "lzxsvn/qwen-image-3.0", prompt: "窗边的猫", negative_prompt: "",
        size_spec: { tier: "2K", ratio: "16:9", width: null, height: null }, submitted_at: "2026-01-01T00:00:00Z",
      },
    };
    const copyText = resultCopyText(src, "qwen-image-3.0");
    const snap = (text: string): ClipboardContent => ({ kind: "text", text, images: [], reason: null, readFailureCount: 0 });

    const toast = vi.fn(), importPastedImages = vi.fn(), apply = vi.fn();
    const run = (readOnly: boolean, explicit: boolean, text = copyText) =>
      executeCanvasPaste({
        at: [10, 20], readOnly, modal: false, textFocus: false, explicit,
        readClipboard: async () => snap(text), toast, importPastedImages, apply,
      });

    await run(false, false);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenLastCalledWith({ kind: "pastePromptParams", text: copyText, at: [10, 20] });
    expect(toast).not.toHaveBeenCalledWith(PASTE_TEXT.unsupported);

    apply.mockClear();
    await run(false, true);
    expect(apply).toHaveBeenCalledTimes(1);
    expect(toast).not.toHaveBeenCalledWith(PASTE_TEXT.unsupported);

    apply.mockClear();
    toast.mockClear();
    await run(true, false);
    await run(true, true);
    expect(apply).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledTimes(2);
    expect(toast).toHaveBeenLastCalledWith(ARCHIVE_TEXT.readOnly);

    apply.mockClear();
    toast.mockClear();
    await run(false, false, "普通文本");
    expect(apply).not.toHaveBeenCalled();
    expect(toast).not.toHaveBeenCalled();
    await run(false, true, "普通文本");
    expect(toast).toHaveBeenLastCalledWith(PASTE_TEXT.unsupported);

    // 真实 useCanvasApply + editBoard 接线：Ctrl+V 写板、选中并一步落账；未知模型 toast 原因且画板不变。
    let seq = 0;
    const env: EditEnv = {
      table: BUILTIN_TABLE, discovery: { source: "none" }, locked: new Set<string>(),
      imageSize: () => undefined, newId: () => `ui-${++seq}`,
    };
    const latest: { board: Board; selected: ReadonlySet<string> } = { board: newBoard("ui"), selected: new Set() };
    const wrapper = document.createElement("div");
    document.body.appendChild(wrapper);
    let clipboardText = copyText;

    function Probe() {
      const [board, setBoard] = useState<Board>(() => newBoard("ui"));
      const [selected, setSelectedNodes] = useState<ReadonlySet<string>>(new Set());
      const [, setSelectedEdges] = useState<ReadonlySet<string>>(new Set());
      latest.board = board;
      latest.selected = selected;
      const applyChange = (change: BoardChange) => {
        const r = editBoard(board, change, env);
        if (r.board !== board) setBoard(r.board);
        return r;
      };
      const canvasApply = useCanvasApply({ applyChange, toast, readOnly: false, setSelectedNodes, setSelectedEdges });
      useCanvasPaste({
        wrapper: { current: wrapper }, dialogOpen: { current: false }, readOnly: false, modalOpen: false,
        screenToFlowPosition: (p) => p, centerPosition: () => ({ x: 30, y: 40 }),
        apply: canvasApply, toast, importPastedImages, isEditableTarget: () => false,
        readClipboard: async () => snap(clipboardText),
      });
      return null;
    }

    await act(async () => root.render(createElement(Probe)));
    let prevented = true;
    await act(async () => {
      const ev = new Event("paste", { cancelable: true });
      window.dispatchEvent(ev);
      prevented = ev.defaultPrevented;
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(prevented).toBe(true);
    const createdNodes = latest.board.nodes;
    expect(createdNodes).toHaveLength(2);
    expect(createdNodes.some((n) => n.type === "task" && n.model === "qwen-image-3.0")).toBe(true);
    expect(latest.selected.size).toBe(2);
    expect(new Set(latest.selected)).toEqual(new Set(createdNodes.map((n) => n.id)));

    const beforeFailNodes = latest.board.nodes;
    clipboardText = "模型：画板里没有的模型\n提示词：猫\n尺寸：2K · 16:9";
    toast.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event("paste", { cancelable: true }));
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(latest.board.nodes).toBe(beforeFailNodes);
    expect(latest.board.nodes).toHaveLength(2);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][0]).toContain("画板里没有的模型");

    // 非法尺寸文本（「尺寸：待定」）不是有效格式：Ctrl+V 放行，不写板、不提示不支持。
    clipboardText = "模型：qwen-image-3.0\n提示词：猫\n尺寸：待定";
    toast.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event("paste", { cancelable: true }));
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(latest.board.nodes).toBe(beforeFailNodes);
    expect(toast).not.toHaveBeenCalled();

    // 「自定义补充」降级时仍建节点，同时把降级口径经 useCanvasApply 提示给用户。
    const customRecord = { ...src.record, prompt_options: { reference_note: true, chain_phrase: true, region_phrases: false, chained_opaque_background: true, normalize_image_ref: true } };
    clipboardText = resultCopyText({ ...src, record: customRecord }, "qwen-image-3.0");
    toast.mockClear();
    await act(async () => {
      window.dispatchEvent(new Event("paste", { cancelable: true }));
      for (let i = 0; i < 10; i++) await Promise.resolve();
    });
    expect(latest.board.nodes).toHaveLength(4);
    expect(toast).toHaveBeenCalledTimes(1);
    expect(toast.mock.calls[0][0]).toContain("自定义补充");

    wrapper.remove();
  });
});
