// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createFakePort } from "../shell/testing/fakePort";
import { BoardContext } from "./context";
import { PreviewDialog, type PreviewRequest, type RegionTarget } from "./PreviewDialog";
import { ShellProvider } from "./shell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

function targetOf(id: string, label: string, patch: Partial<RegionTarget> = {}): RegionTarget {
  return {
    key: `r1:out->${id}:image:0`,
    label,
    edgeRef: { from: ["r1", "out"], to: [id, "image:0"] },
    rects: [[0.1, 0.1, 0.4, 0.4]],
    render: "highlight_overlay",
    coordinateAvailable: true,
    firstRegion: 0,
    status: "editable",
    disabledReason: null,
    ...patch,
  };
}

async function renderImagePreview(
  port: ReturnType<typeof createFakePort>,
  req: PreviewRequest,
  actions: object,
  onClose: () => void = vi.fn(),
  toast: (message: string) => void = vi.fn(),
): Promise<void> {
  await act(async () => root.render(createElement(ShellProvider, {
    port,
    children: createElement(BoardContext.Provider, {
      value: actions as never,
      children: createElement(PreviewDialog, { req, onClose, toast }),
    }),
  })));
}

function buttonByText(text: string): HTMLButtonElement {
  const button = [...container.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent?.trim() === text);
  if (!button) throw new Error(`未找到按钮：${text}`);
  return button;
}

const rectNodes = () => [...container.querySelectorAll<HTMLElement>(".preview-rect")];
const tabButtons = () => [...container.querySelectorAll<HTMLButtonElement>('[role="tab"]')];

async function click(el: HTMLElement): Promise<void> {
  await act(async () => { el.click(); });
}

async function pressKey(target: EventTarget, key: string): Promise<void> {
  await act(async () => { target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true })); });
}

async function choose(select: HTMLSelectElement, value: string): Promise<void> {
  await act(async () => { select.value = value; select.dispatchEvent(new Event("change", { bubbles: true })); });
}

function stubStageRect(img: HTMLImageElement): void {
  img.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100, right: 100, bottom: 100, x: 0, y: 0, toJSON: () => ({}) });
}

async function dragOnStage(img: HTMLImageElement, from: [number, number], to: [number, number]): Promise<void> {
  await act(async () => { img.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: from[0], clientY: from[1] })); });
  await act(async () => { window.dispatchEvent(new MouseEvent("pointermove", { bubbles: true, clientX: to[0], clientY: to[1] })); });
  await act(async () => { window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: to[0], clientY: to[1] })); });
}

async function selectRectAt(index = 0): Promise<void> {
  const rect = container.querySelectorAll<HTMLElement>(".preview-rect")[index];
  await act(async () => { rect.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, clientX: 20, clientY: 20 })); });
  await act(async () => { window.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, clientX: 20, clientY: 20 })); });
}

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

  it("查看态：锁定目标只读旧框、状态条与置灰的开始框选按钮", async () => {
    const port = createFakePort({ files: { "/root/base.png": new Uint8Array([1]) } });
    const onClose = vi.fn();
    const onApply = vi.fn();
    const locked = targetOf("t1", "Pro 的图1", {
      rects: [[0.2, 0.2, 0.5, 0.5]], status: "locked", disabledReason: "任务排队 / 执行中，不能修改",
    });
    await renderImagePreview(port, { title: "锁定图", absPath: "/root/base.png", regionTargets: [locked] }, {
      apply: onApply, addAsReference: vi.fn(), continueEditing: vi.fn(),
    }, onClose);

    expect(rectNodes()).toHaveLength(1);
    expect(rectNodes()[0].classList.contains("preview-rect-readonly")).toBe(true);
    expect(container.querySelector(".preview-rect-stashed")).toBeNull();
    expect(container.querySelector(".preview-status-bar")?.textContent).toBe("Pro 的图1：任务排队 / 执行中，不能修改");
    const toggle = container.querySelector<HTMLButtonElement>(".preview-edit-toggle")!;
    expect(toggle.textContent?.trim()).toBe("开始框选区域");
    expect(toggle.disabled).toBe(true);
    expect(toggle.title).toBe("任务排队 / 执行中，不能修改");
    await click(toggle);
    expect(container.textContent).not.toContain("编辑区域：");
    expect(rectNodes()).toHaveLength(1);
    expect(onApply).not.toHaveBeenCalled();
    expect(onClose).not.toHaveBeenCalled();
  });

  it("不支持模型：只读旧框以虚线暂存回显并展示恢复提示", async () => {
    const port = createFakePort({ files: { "/root/base.png": new Uint8Array([1]) } });
    const unsupported = targetOf("t1", "MOSS 的图1", {
      rects: [[0.3, 0.3, 0.6, 0.6]], status: "unsupported", disabledReason: "当前模型不支持框选修改区域",
    });
    await renderImagePreview(port, { title: "暂存图", absPath: "/root/base.png", regionTargets: [unsupported] }, {
      apply: vi.fn(), addAsReference: vi.fn(), continueEditing: vi.fn(),
    });

    expect(container.querySelector(".preview-status-bar")?.textContent).toBe(
      "MOSS 的图1：当前模型不支持框选修改区域，已暂存 1 个区域，切回支持模型即可恢复",
    );
    expect(rectNodes()).toHaveLength(1);
    expect(rectNodes()[0].classList.contains("preview-rect-stashed")).toBe(true);
    expect(rectNodes()[0].classList.contains("preview-rect-readonly")).toBe(true);
    const toggle = container.querySelector<HTMLButtonElement>(".preview-edit-toggle")!;
    expect(toggle.disabled).toBe(true);
    expect(toggle.title).toBe("当前模型不支持框选修改区域");
  });

  it("编辑框选：拖拽新画矩形，保存被拒不关窗且保留画框，成功提交后关闭", async () => {
    const port = createFakePort({ files: { "/root/base.png": new Uint8Array([1]) } });
    const onClose = vi.fn();
    const onRegionSaved = vi.fn();
    let accept = false;
    const onApply = vi.fn((_change: unknown) => (accept ? { board: {}, step: { label: "框选修改区域" }, hint: null } : null));
    const target = targetOf("t1", "图1");
    await renderImagePreview(port, { title: "预览图", absPath: "/root/base.png", regionTargets: [target], edit: target }, {
      apply: onApply, addAsReference: vi.fn(), continueEditing: vi.fn(), onRegionSaved,
    }, onClose);

    expect(rectNodes()).toHaveLength(1);
    const stageImg = container.querySelector<HTMLImageElement>(".preview-base-image")!;
    stubStageRect(stageImg);
    await dragOnStage(stageImg, [20, 20], [40, 40]);
    expect(rectNodes()).toHaveLength(2);

    await click(buttonByText("保存区域"));
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(onRegionSaved).not.toHaveBeenCalled();
    expect(container.querySelector(".modal")).not.toBeNull();
    expect(rectNodes()).toHaveLength(2);
    const sent = onApply.mock.calls[0][0] as { kind: string; edge: unknown; region: { rects: number[][]; render: string } };
    expect(sent.kind).toBe("setRegion");
    expect(sent.edge).toBe(target.edgeRef);
    expect(sent.region.rects).toHaveLength(2);
    expect(sent.region.rects[0]).toEqual([0.1, 0.1, 0.4, 0.4]);
    expect(sent.region.render).toBe("highlight_overlay");

    accept = true;
    await click(buttonByText("保存区域"));
    expect(onApply).toHaveBeenCalledTimes(2);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(onRegionSaved).toHaveBeenCalledWith("t1");
    expect(rectNodes()).toHaveLength(2);
  });

  it("多目标切换：脏态自动提交、提交失败不切换，切到锁定目标退出编辑", async () => {
    const port = createFakePort({ files: { "/root/base.png": new Uint8Array([1]) } });
    const onClose = vi.fn();
    const onRegionSaved = vi.fn();
    let accept = false;
    const onApply = vi.fn((_change: unknown) => (accept ? { board: {}, step: { label: "框选修改区域" }, hint: null } : null));
    const t1 = targetOf("t1", "Flash 的图1", { rects: [[0.1, 0.1, 0.4, 0.4]] });
    const t2 = targetOf("t2", "Pro 的图2", { rects: [[0.2, 0.2, 0.5, 0.5]] });
    const t3 = targetOf("t3", "MOSS 的图3", {
      rects: [[0.3, 0.3, 0.6, 0.6]], status: "locked", disabledReason: "任务排队 / 执行中，不能修改",
    });
    await renderImagePreview(port, { title: "多下游图", absPath: "/root/base.png", regionTargets: [t1, t2, t3], edit: t1 }, {
      apply: onApply, addAsReference: vi.fn(), continueEditing: vi.fn(), onRegionSaved,
    }, onClose);

    expect(container.textContent).toContain("编辑区域：Flash 的图1");
    expect(tabButtons()).toHaveLength(3);
    await choose(container.querySelector<HTMLSelectElement>('select[aria-label="区域表达"]')!, "bbox");

    await click(tabButtons()[1]);
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onRegionSaved).not.toHaveBeenCalled();
    expect(container.textContent).toContain("编辑区域：Flash 的图1");
    expect(tabButtons()[0].getAttribute("aria-selected")).toBe("true");
    expect(tabButtons()[1].getAttribute("aria-selected")).toBe("false");
    const sent = onApply.mock.calls[0][0] as { edge: unknown; region: { render: string; coordinate_kind: string } };
    expect(sent.edge).toBe(t1.edgeRef);
    expect(sent.region).toMatchObject({ render: "bbox_tag", coordinate_kind: "bbox" });

    accept = true;
    await click(tabButtons()[1]);
    expect(onApply).toHaveBeenCalledTimes(2);
    expect(onRegionSaved).toHaveBeenCalledWith("t1");
    expect(container.textContent).toContain("编辑区域：Pro 的图2");
    expect(tabButtons()[1].getAttribute("aria-selected")).toBe("true");
    expect(rectNodes()).toHaveLength(1);
    expect(rectNodes()[0].style.left).toBe("20%");

    await click(tabButtons()[2]);
    expect(onApply).toHaveBeenCalledTimes(2);
    expect(tabButtons()[2].getAttribute("aria-selected")).toBe("true");
    expect(container.textContent).not.toContain("编辑区域：");
    expect(container.textContent).toContain("任务排队 / 执行中");
    expect(container.querySelector(".preview-rect-readonly")).not.toBeNull();
    expect(container.querySelectorAll(".preview-rect-selected")).toHaveLength(0);

    expect(buttonByText("开始框选区域").disabled).toBe(false);
    await click(buttonByText("开始框选区域"));
    expect(container.textContent).toContain("编辑区域：Flash 的图1");
    expect(tabButtons()[0].getAttribute("aria-selected")).toBe("true");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("重复点击当前编辑目标保留刚画的框与区域表达，后续保存仍写入新框", async () => {
    const port = createFakePort({ files: { "/root/base.png": new Uint8Array([1]) } });
    const onClose = vi.fn();
    const onApply = vi.fn((_change: unknown) => ({ board: {}, step: { label: "框选修改区域" }, hint: null }));
    const t1 = targetOf("t1", "Flash 的图1", { rects: [[0.1, 0.1, 0.4, 0.4]] });
    const t2 = targetOf("t2", "Pro 的图2", { rects: [] });
    await renderImagePreview(port, { title: "重复点当前目标", absPath: "/root/base.png", regionTargets: [t1, t2], edit: t1 }, {
      apply: onApply, addAsReference: vi.fn(), continueEditing: vi.fn(),
    }, onClose);

    // 修改区域表达并新画第二个框
    await choose(container.querySelector<HTMLSelectElement>('select[aria-label="区域表达"]')!, "bbox");
    const stageImg = container.querySelector<HTMLImageElement>(".preview-base-image")!;
    stubStageRect(stageImg);
    await dragOnStage(stageImg, [60, 60], [90, 90]);
    expect(rectNodes()).toHaveLength(2);

    // 再次点击当前目标标签：不保存、不重置刚画的框和表达方式
    await click(tabButtons()[0]);
    expect(onApply).not.toHaveBeenCalled();
    expect(rectNodes()).toHaveLength(2);
    expect(container.querySelector<HTMLSelectElement>('select[aria-label="区域表达"]')!.value).toBe("bbox");

    // 稍后保存：写入的是包含新框与 bbox 的状态
    await click(buttonByText("保存区域"));
    expect(onApply).toHaveBeenCalledTimes(1);
    const saved = onApply.mock.calls[0][0] as { region: { rects: number[][]; render: string; coordinate_kind: string } };
    expect(saved.region.rects).toHaveLength(2);
    expect(saved.region).toMatchObject({ render: "bbox_tag", coordinate_kind: "bbox" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("预览打开期间任务转为锁定：立即停止编辑、保留草稿并显示只读状态，恢复可编辑后可继续保存草稿；缺失连线保存被拒不关窗", async () => {
    const port = createFakePort({ files: { "/root/base.png": new Uint8Array([1]), "/root/layer2.png": new Uint8Array([1]) } });
    const onClose = vi.fn();
    const onApply = vi.fn(() => ({ board: {}, step: null, hint: "目标连线已不存在，未能保存区域" }));
    const t1 = targetOf("t1", "Flash 的图1", { rects: [[0.1, 0.1, 0.3, 0.3]], absPath: "/root/layer2.png" });
    const actions = { apply: onApply, addAsReference: vi.fn(), continueEditing: vi.fn() };
    await renderImagePreview(port, { title: "实时状态", absPath: "/root/base.png", regionTargets: [t1], edit: t1 }, actions, onClose);

    // 验证舞台使用该目标连线的图层路径
    const stageImg = container.querySelector<HTMLImageElement>(".preview-base-image")!;
    expect(stageImg.src).toContain("layer2.png");

    // 先画一个新框
    stubStageRect(stageImg);
    await dragOnStage(stageImg, [60, 60], [90, 90]);
    expect(rectNodes()).toHaveLength(2);

    // 目标连线不存在时保存被拒（无 step 且有 hint），不关窗且保留 2 个画框
    await click(buttonByText("保存区域"));
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onClose).not.toHaveBeenCalled();
    expect(rectNodes()).toHaveLength(2);

    // 同一弹窗内任务转为锁定：停止编辑、显示草稿已保留、舞台仍展示 2 个草稿框
    const lockedT1 = { ...t1, status: "locked" as const, disabledReason: "任务排队 / 执行中" };
    await renderImagePreview(port, { title: "实时状态", absPath: "/root/base.png", regionTargets: [lockedT1], edit: t1 }, actions, onClose);
    expect(container.textContent).not.toContain("编辑区域：");
    expect(container.textContent).toContain("草稿已保留");
    expect(rectNodes()).toHaveLength(2);
    expect(container.querySelector<HTMLButtonElement>(".preview-edit-toggle")!.disabled).toBe(true);

    // 解锁后点击开始框选：恢复刚才保留的 2 个草稿框
    const unlockedT1 = { ...t1, status: "editable" as const, disabledReason: null };
    await renderImagePreview(port, { title: "实时状态", absPath: "/root/base.png", regionTargets: [unlockedT1], edit: t1 }, actions, onClose);
    await click(container.querySelector<HTMLButtonElement>(".preview-edit-toggle")!);
    expect(container.textContent).toContain("编辑区域：Flash 的图1");
    expect(rectNodes()).toHaveLength(2);
  });

  it("开始/完成框选按钮：区域表达选择随提交落账，提交失败停留编辑态", async () => {
    const port = createFakePort({ files: { "/root/base.png": new Uint8Array([1]) } });
    const onClose = vi.fn();
    const onRegionSaved = vi.fn();
    let accept = false;
    const onApply = vi.fn((_change: unknown) => (accept ? { board: {}, step: { label: "框选修改区域" }, hint: null } : null));
    const target = targetOf("t1", "图1");
    await renderImagePreview(port, { title: "开始框选", absPath: "/root/base.png", regionTargets: [target] }, {
      apply: onApply, addAsReference: vi.fn(), continueEditing: vi.fn(), onRegionSaved,
    }, onClose);

    const toggle = () => container.querySelector<HTMLButtonElement>(".preview-edit-toggle")!;
    expect(toggle().textContent?.trim()).toBe("开始框选区域");
    expect(toggle().disabled).toBe(false);
    expect(toggle().hasAttribute("title")).toBe(false);
    await click(toggle());
    expect(toggle().textContent?.trim()).toBe("完成框选");
    expect(container.textContent).toContain("编辑区域：图1");

    await choose(container.querySelector<HTMLSelectElement>('select[aria-label="区域表达"]')!, "point");
    await click(toggle());
    expect(onApply).toHaveBeenCalledTimes(1);
    expect(onRegionSaved).not.toHaveBeenCalled();
    expect(toggle().textContent?.trim()).toBe("完成框选");
    const sent = onApply.mock.calls[0][0] as { region: { render: string; coordinate_kind: string; rects: number[][] } };
    expect(sent.region).toMatchObject({ render: "bbox_tag", coordinate_kind: "point" });
    expect(sent.region.rects).toEqual([[0.1, 0.1, 0.4, 0.4]]);

    accept = true;
    await click(toggle());
    expect(onApply).toHaveBeenCalledTimes(2);
    expect(onRegionSaved).toHaveBeenCalledWith("t1");
    expect(toggle().textContent?.trim()).toBe("开始框选区域");
    expect(container.textContent).not.toContain("编辑区域：");
    expect(onClose).not.toHaveBeenCalled();
  });

  it("区域轮廓开关仅在查看态可用，切换后渲染轮廓层", async () => {
    const port = createFakePort({ files: { "/root/base.png": new Uint8Array([1]) } });
    const target = targetOf("t1", "图1");
    await renderImagePreview(port, {
      title: "轮廓图", absPath: "/root/base.png", regionTargets: [target],
      regionOutlines: [[0.05, 0.05, 0.2, 0.2], [0.4, 0.4, 0.8, 0.8]],
    }, { apply: vi.fn(), addAsReference: vi.fn(), continueEditing: vi.fn() });

    expect(container.querySelectorAll(".preview-outline")).toHaveLength(0);
    const outlineCb = container.querySelector<HTMLInputElement>('.modal-head input[type="checkbox"]')!;
    expect(outlineCb.closest("label")?.textContent).toContain("区域轮廓");
    await click(outlineCb);
    expect(container.querySelectorAll(".preview-outline")).toHaveLength(2);
    await click(outlineCb);
    expect(container.querySelectorAll(".preview-outline")).toHaveLength(0);

    await click(buttonByText("开始框选区域"));
    expect(container.querySelector('.modal-head input[type="checkbox"]')).toBeNull();
  });

  it("编辑操作：键盘删除选中、按钮删除与清空", async () => {
    const port = createFakePort({ files: { "/root/base.png": new Uint8Array([1]) } });
    const onApply = vi.fn();
    const target = targetOf("t1", "图1", {
      rects: [[0.1, 0.1, 0.2, 0.2], [0.3, 0.3, 0.4, 0.4], [0.5, 0.5, 0.6, 0.6]],
    });
    await renderImagePreview(port, { title: "增删图", absPath: "/root/base.png", regionTargets: [target], edit: target }, {
      apply: onApply, addAsReference: vi.fn(), continueEditing: vi.fn(),
    });

    stubStageRect(container.querySelector<HTMLImageElement>(".preview-base-image")!);
    expect(rectNodes()).toHaveLength(3);
    expect(buttonByText("清空").disabled).toBe(false);
    await selectRectAt(0);
    expect(container.querySelectorAll(".preview-rect-selected")).toHaveLength(1);
    expect(buttonByText("删除选中").disabled).toBe(false);
    await pressKey(window, "Delete");
    expect(rectNodes()).toHaveLength(2);
    expect(container.querySelector(".preview-rect-selected")).toBeNull();
    expect(buttonByText("删除选中").disabled).toBe(true);

    await selectRectAt(0);
    await click(buttonByText("删除选中"));
    expect(rectNodes()).toHaveLength(1);
    expect(buttonByText("清空").disabled).toBe(false);
    await click(buttonByText("清空"));
    expect(rectNodes()).toHaveLength(0);
    expect(buttonByText("清空").disabled).toBe(true);
    expect(buttonByText("删除选中").disabled).toBe(true);
    expect(onApply).not.toHaveBeenCalled();
  });

  it("Esc：未固定编辑目标时先退出编辑、再次按下关闭弹窗", async () => {
    const port = createFakePort({ files: { "/root/base.png": new Uint8Array([1]) } });
    const onClose = vi.fn();
    const target = targetOf("t1", "图1");
    await renderImagePreview(port, { title: "Esc 图", absPath: "/root/base.png", regionTargets: [target] }, {
      apply: vi.fn(), addAsReference: vi.fn(), continueEditing: vi.fn(),
    }, onClose);

    await click(buttonByText("开始框选区域"));
    expect(container.textContent).toContain("编辑区域：图1");
    await pressKey(window, "Escape");
    expect(onClose).not.toHaveBeenCalled();
    expect(container.textContent).not.toContain("编辑区域：");
    expect(buttonByText("开始框选区域")).toBeTruthy();
    await pressKey(window, "Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("Esc：请求携带 edit 直接进入编辑态时按 Esc 关闭弹窗", async () => {
    const port = createFakePort({ files: { "/root/base.png": new Uint8Array([1]) } });
    const onClose = vi.fn();
    const target = targetOf("t1", "图1");
    await renderImagePreview(port, { title: "Esc 编辑图", absPath: "/root/base.png", regionTargets: [target], edit: target }, {
      apply: vi.fn(), addAsReference: vi.fn(), continueEditing: vi.fn(),
    }, onClose);

    expect(container.textContent).toContain("编辑区域：图1");
    await pressKey(window, "Escape");
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("图层侧栏与导出：叠加勾选、单层点击/键盘切换、选源操作与单层/底图/全部导出", async () => {
    const port = createFakePort({ files: {
      "/root/base.png": new Uint8Array([1]), "/root/l1.png": new Uint8Array([2]), "/root/l2.png": new Uint8Array([3]),
    } });
    const toast = vi.fn();
    const onClose = vi.fn();
    const continueEditing = vi.fn();
    const addAsReference = vi.fn();
    const layerOf = (file: string, zIndex: number) => ({
      record: {
        file, z_index: zIndex,
        bounding_box: { absolute: [0, 0, 10, 10] as [number, number, number, number], normalized: [0, 0, 1, 1] as [number, number, number, number] },
      },
      absPath: `/root/${file}`,
    });
    const req: PreviewRequest = {
      title: "图层预览", absPath: "/root/base.png", resultId: "res-1",
      layers: [layerOf("l1.png", 1), layerOf("l2.png", 2)],
    };
    await renderImagePreview(port, req, { apply: vi.fn(), addAsReference, continueEditing }, onClose, toast);

    expect(container.querySelector(".modal-preview-wide")).not.toBeNull();
    expect(container.querySelector(".preview-side")).not.toBeNull();
    expect(container.textContent).toContain("图层1");
    expect(container.textContent).toContain("图层2");
    const layerChecks = () => [...container.querySelectorAll<HTMLInputElement>(".layer-list input[type='checkbox']")];
    const thumbs = () => [...container.querySelectorAll<HTMLImageElement>(".layer-list img[role='button']")];
    const baseSrc = () => container.querySelector<HTMLImageElement>(".preview-base-image")!.getAttribute("src");

    expect(container.querySelectorAll(".preview-layer")).toHaveLength(0);
    await click(layerChecks()[0]);
    expect(layerChecks()[0].checked).toBe(true);
    expect(container.querySelectorAll(".preview-layer")).toHaveLength(1);
    expect(container.querySelector(".preview-layer")?.getAttribute("src")).toContain("/root/l1.png");

    await click(thumbs()[0]);
    expect(thumbs()[0].getAttribute("aria-pressed")).toBe("true");
    expect(thumbs()[0].classList.contains("layer-solo")).toBe(true);
    expect(baseSrc()).toContain("/root/l1.png");
    expect(container.querySelectorAll(".preview-layer")).toHaveLength(0);
    expect(container.textContent).toContain("单层：图层1");
    await click(thumbs()[0]);
    expect(thumbs()[0].getAttribute("aria-pressed")).toBe("false");
    expect(baseSrc()).toContain("/root/base.png");
    expect(container.textContent).not.toContain("单层：");
    expect(container.querySelectorAll(".preview-layer")).toHaveLength(1);

    await pressKey(thumbs()[1], "Enter");
    expect(thumbs()[1].getAttribute("aria-pressed")).toBe("true");
    expect(baseSrc()).toContain("/root/l2.png");
    expect(container.textContent).toContain("单层：图层2");
    await pressKey(thumbs()[1], " ");
    expect(baseSrc()).toContain("/root/base.png");
    expect(container.textContent).not.toContain("单层：");

    await choose(container.querySelector<HTMLSelectElement>(".preview-pick select")!, "1");
    await click(buttonByText("以此继续编辑"));
    expect(continueEditing).toHaveBeenCalledWith("res-1", 1);
    await choose(container.querySelector<HTMLSelectElement>(".preview-pick select")!, "2");
    await click(buttonByText("加为参考图"));
    expect(addAsReference).toHaveBeenCalledWith("res-1", 2);

    await click(container.querySelectorAll<HTMLButtonElement>(".layer-list li > button")[0]);
    expect(port.calls.saveCopyAs).toEqual(["/root/l1.png"]);
    expect(toast).toHaveBeenLastCalledWith("已开始下载");
    await click(buttonByText("保存底图"));
    expect(port.calls.saveCopyAs).toEqual(["/root/l1.png", "/root/base.png"]);
    await click(buttonByText("保存全部图层与清单"));
    expect(port.calls.downloadImage).toEqual(["/root/base.png"]);
    expect(toast).toHaveBeenLastCalledWith("已保存：底图、全部图层与图层清单（zip）");
    expect(onClose).not.toHaveBeenCalled();
  });
});
