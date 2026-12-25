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
        children: createElement(PreviewDialog, { key: "view", req: viewReq, onClose, toast: vi.fn() }),
      }),
    })));
    // 查看态默认分色叠加显示已有区域框
    expect(container.querySelectorAll(".preview-rect").length).toBe(1);
    const outlineCb = container.querySelector('.modal-head input[type="checkbox"]') as HTMLInputElement | null;
    if (outlineCb) await act(async () => outlineCb.click());
    const editBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("开始框选区域"));
    if (editBtn) await act(async () => editBtn.click());
    expect(container.textContent).toContain("图1");
  });

  it("保存遭拒绝不关闭弹窗；多下游扇出顶栏切换自动保存且锁定/不支持目标强制只读", async () => {
    const port = createFakePort({ files: { "/root/base.png": new Uint8Array([1]) } });
    const onClose = vi.fn();
    let rejectSave = true;
    const onApply = vi.fn(() => (rejectSave ? null : { board: {} as never, step: { label: "框选修改区域" } as never, hint: null }));
    const t1 = {
      key: "r1:out->t1:image:0",
      label: "Flash 的图1",
      edgeRef: { from: ["r1", "out"] as [string, string], to: ["t1", "image:0"] as [string, string] },
      rects: [[0.1, 0.1, 0.4, 0.4] as [number, number, number, number]],
      render: "highlight_overlay" as const,
      firstRegion: 0,
      status: "editable" as const,
      disabledReason: null,
    };
    const tLocked = {
      key: "r1:out->t2:image:0",
      label: "Pro 的图1",
      edgeRef: { from: ["r1", "out"] as [string, string], to: ["t2", "image:0"] as [string, string] },
      rects: [[0.2, 0.2, 0.5, 0.5] as [number, number, number, number]],
      render: "highlight_overlay" as const,
      firstRegion: 0,
      status: "locked" as const,
      disabledReason: "任务排队 / 执行中，不能修改",
    };
    const tUnsupported = {
      key: "r1:out->t3:image:0",
      label: "MOSS 的图1",
      edgeRef: { from: ["r1", "out"] as [string, string], to: ["t3", "image:0"] as [string, string] },
      rects: [[0.3, 0.3, 0.6, 0.6] as [number, number, number, number]],
      render: "highlight_overlay" as const,
      firstRegion: 0,
      status: "unsupported" as const,
      disabledReason: "当前模型不支持框选修改区域",
    };
    const req: PreviewRequest = {
      title: "多下游图",
      absPath: "/root/base.png",
      regionTargets: [t1, tLocked, tUnsupported],
      edit: t1,
    };
    await act(async () => root.render(createElement(ShellProvider, {
      port,
      children: createElement(BoardContext.Provider, {
        value: { apply: onApply, addAsReference: vi.fn(), continueEditing: vi.fn() } as never,
        children: createElement(PreviewDialog, { req, onClose, toast: vi.fn() }),
      }),
    })));

    // 保存失败（apply 返回 null）时绝不关闭弹窗
    const saveBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === "保存区域") as HTMLButtonElement;
    await act(async () => saveBtn.click());
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();

    // 切到锁定目标：退出编辑态，展示锁定状态栏，且不能进入编辑
    rejectSave = false;
    const tabs = [...container.querySelectorAll('[role="tab"]')] as HTMLButtonElement[];
    expect(tabs).toHaveLength(3);
    await act(async () => tabs[1].click());
    expect(container.textContent).toContain("任务排队 / 执行中");

    // 切到不支持模型目标：展示虚线暂存轮廓与暂存提示
    await act(async () => tabs[2].click());
    expect(container.textContent).toContain("已暂存 1 个区域");
    expect(container.querySelector(".preview-rect-stashed")).not.toBeNull();
  });

  it("视频审片预览弹层：原生 controls 播放、展示成片元信息、旁路 inspectImage、屏蔽图片编辑控件", async () => {
    const port = createFakePort({
      files: {
        "/root/2026-12-11/t1/result.mp4": new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]),
        "/root/2026-12-11/t1/poster.jpg": new Uint8Array([0xff, 0xd8, 0xff]),
      },
    });
    const toast = vi.fn();
    const onClose = vi.fn();
    const req: PreviewRequest = {
      title: "result.mp4",
      absPath: "/root/2026-12-11/t1/result.mp4",
      mediaType: "video",
      posterPath: "/root/2026-12-11/t1/poster.jpg",
      videoMeta: {
        model: "HappyWan",
        prompt: "夕阳下海浪拍打礁石，镜头缓推",
        durationSec: 5,
        resolution: "720P",
        submittedAt: "2026-12-11T12:00:00Z",
        taskId: "20261211T120000Z-vid00001",
      },
    };

    await act(async () =>
      root.render(
        createElement(ShellProvider, {
          port,
          children: createElement(BoardContext.Provider, {
            value: { apply: vi.fn(), addAsReference: vi.fn(), continueEditing: vi.fn() } as never,
            children: createElement(PreviewDialog, { req, onClose, toast }),
          }),
        }),
      ),
    );

    const video = container.querySelector("video.preview-video") as HTMLVideoElement | null;
    expect(video).not.toBeNull();
    expect(video!.controls).toBe(true);
    expect(video!.muted).toBe(false);
    expect(video!.getAttribute("src")).toContain("result.mp4");
    expect(video!.getAttribute("poster")).toContain("poster.jpg");

    // 旁路 inspectImage，不把 .mp4 送给图片探测
    expect(port.calls.inspectImage).toEqual([]);

    // 展示成片元信息，屏蔽图片专用控件
    expect(container.textContent).toContain("HappyWan");
    expect(container.textContent).toContain("5s");
    expect(container.textContent).toContain("720P");
    expect(container.textContent).toContain("夕阳下海浪拍打礁石");
    expect(container.textContent).not.toContain("以此继续编辑");
    expect(container.textContent).not.toContain("加为参考图");
    expect(container.textContent).not.toContain("框选修改区域");

    // 另存为与打开所在任务目录
    const saveBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("另存为")) as HTMLButtonElement;
    const openDirBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("打开所在任务目录")) as HTMLButtonElement;
    await act(async () => saveBtn.click());
    expect(port.calls.saveCopyAs).toEqual(["/root/2026-12-11/t1/result.mp4"]);
    expect(toast).toHaveBeenCalledWith("已保存视频副本");

    await act(async () => openDirBtn.click());
    expect(port.calls.openTaskDir).toEqual(["/root/2026-12-11/t1/result.mp4"]);
  });
});
