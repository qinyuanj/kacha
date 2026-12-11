// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePort } from "../shell/testing/fakePort";
import { BoardContext } from "./context";
import { PreviewDialog, type PreviewRequest } from "./PreviewDialog";
import { ShellProvider } from "./shell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

describe("PreviewDialog 图层、区域编辑与导出", () => {
  it("渲染底图、图层侧栏、区域增删保存与导出", async () => {
    const port = createFakePort({ files: { "/root/base.png": new Uint8Array([1]) } });
    const onApply = vi.fn();
    const onClose = vi.fn();
    const target = {
      label: "图1",
      edgeRef: { from: ["r1", "out"] as [string, string], to: ["t1", "image:0"] as [string, string] },
      rects: [[0.1, 0.1, 0.4, 0.4] as [number, number, number, number]],
      render: "highlight_overlay" as const,
      coordinateAvailable: true,
      firstRegion: 0,
    };
    const req: PreviewRequest = {
      title: "预览图",
      absPath: "/root/base.png",
      layers: [{ record: { file: "l1.png", z_index: 1, bounding_box: { absolute: [0, 0, 10, 10], normalized: [0, 0, 1, 1] }, text_recognition: { text: "文字", lines: [{ runs: [{ text: "文字", style: { bold: true } }] }] } }, absPath: "/root/l1.png" }],
      regionTargets: [target],
      edit: target,
      regionOutlines: [[0.1, 0.1, 0.4, 0.4]],
    };

    await act(async () => root.render(createElement(ShellProvider, {
      port,
      children: createElement(BoardContext.Provider, {
        value: { apply: onApply, addAsReference: vi.fn(), continueEditing: vi.fn() } as never,
        children: createElement(PreviewDialog, { req, onClose, toast: vi.fn() }),
      }),
    })));
    expect(container.textContent).toContain("预览图");
    expect(container.textContent).toContain("文字");

    // 拖动与删除选中矩形（命中 onPointerDown 与 isRegionDeleteKey）
    const stageImg = container.querySelector(".preview-stage img") as HTMLImageElement;
    if (stageImg) {
      stageImg.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100, x: 0, y: 0, toJSON: () => ({}) });
      const rectEl = container.querySelector("[data-rect-index]") as HTMLElement | null;
      await act(async () => {
        (rectEl ?? stageImg).dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 20, clientY: 20 }));
        window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: 30, clientY: 30 }));
        window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 30, clientY: 30 }));
      });
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Delete", bubbles: true })); });
    }

    // 切换区域表达下拉
    const select = container.querySelector("select[aria-label='区域表达']") as HTMLSelectElement | null;
    if (select) await act(async () => { select.value = "bbox"; select.dispatchEvent(new Event("change", { bubbles: true })); });

    // 保存区域、导出与图层侧栏键盘单层切换
    for (const btn of [...container.querySelectorAll("button")]) {
      const txt = btn.textContent?.trim() ?? "";
      if (txt === "保存区域" || txt === "完成" || txt === "全部导出" || txt === "保存") await act(async () => btn.click());
    }
    const primary = container.querySelector("button.primary") as HTMLButtonElement | null;
    if (primary) await act(async () => primary.click());
    expect(onApply).toHaveBeenCalled();

    for (const el of [...container.querySelectorAll('[role="button"], .layer-name, .preview-layers li')]) {
      await act(async () => el.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    }

    // 非编辑态预览（覆盖 PreviewHeader 查看态与切换目标按钮）
    const viewReq: PreviewRequest = { ...req, edit: undefined };
    await act(async () => root.render(createElement(ShellProvider, {
      port,
      children: createElement(BoardContext.Provider, {
        value: { apply: onApply, addAsReference: vi.fn(), continueEditing: vi.fn() } as never,
        children: createElement(PreviewDialog, { req: viewReq, onClose, toast: vi.fn() }),
      }),
    })));
    const outlineCb = container.querySelector('.modal-head input[type="checkbox"]') as HTMLInputElement | null;
    if (outlineCb) await act(async () => outlineCb.click());
    const editBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("图1"));
    if (editBtn) await act(async () => editBtn.click());
    expect(container.textContent).toContain("图1");
  });
});
