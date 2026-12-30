// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBoard, type TaskNode } from "../core/board";
import { BUILTIN_TABLE, findModel } from "../core/capabilities";
import type { BoardChange } from "../core/edit";
import { emptyHistory } from "../core/history";
import { DEFAULT_PROMPT_OPTIONS } from "../core/sendPlan";
import { emptySnapshot, type UpdatePhase } from "../core/update";
import { IDLE_AUTO_VIEW } from "../core/updateAutoInstall";
import type { BoardListing } from "../shell/port";
import { createFakePort, type FakePort } from "../shell/testing/fakePort";
import { ActionMenu, nextIndex, type ActionMenuItem } from "./actionMenu";
import { BoardListDialog } from "./BoardListDialog";
import { BoardPackDialog, type PackDialogState } from "./BoardPackDialog";
import { BoardToolbar } from "./BoardToolbar";
import { redoHint, selectedLabel, toolbarHint, undoHint } from "./boardToolbarText";
import { CanvasToolbar } from "./canvasToolbar";
import { ShellProvider } from "./shell";
import { TabBar } from "./TabBar";
import { CollapsiblePayloadPreview, RequestPayloadPreview, TaskDebugDetails, TaskPromptAssembly, TaskRequestParams } from "./TaskSendDetails";
import { ThemeSwitch } from "./ThemeSwitch";
import { UpdateToolbarControl } from "./UpdateToolbarControl";
import { AppNotices } from "./appNotices";
import { updateStatusView } from "./updateView";
import type { Session } from "./useBoardSessions";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

const renderIn = (port: FakePort, el: ReturnType<typeof createElement>) =>
  act(async () => root.render(createElement(ShellProvider, { port, children: el })));

const session = (key = "k1", title = "画板A"): Session => ({
  key, path: `/~/画板/${title}.ugcboard.json`, status: "ok", board: newBoard(title),
  history: emptyHistory(), notice: null, saveError: null, version: "v1", conflicted: false, missing: false,
});

describe("工作台列表、标签栏、工具栏、主题与更新入口", () => {
  it("BoardListDialog 列表、删除/归档确认、取消归档与 Esc 关闭", async () => {
    const port = createFakePort();
    const listing: BoardListing = {
      boards: [
        { name: "a.ugcboard.json", path: "/~/画板/a.ugcboard.json", archived: false, bytes: 100 },
        { name: "arch.ugcboard.json", path: "/~/画板/归档/arch.ugcboard.json", archived: true, bytes: 50 },
      ],
      slots: { used: 21, total: 20 },
      size_lines: { warn: 80, alert: 200 },
    };
    port.board.list = async () => listing;
    const onDelete = vi.fn(async () => undefined);
    const onArchive = vi.fn(async () => undefined);
    const onUnarchive = vi.fn(async () => null);
    const onClose = vi.fn();
    await renderIn(port, createElement(BoardListDialog, {
      openPaths: ["/~/画板/a.ugcboard.json"], onOpen: vi.fn(), onDelete, onExport: vi.fn(), onClose,
      onArchive, onUnarchive, onCopy: vi.fn(async () => null), manage: true, at: { x: 20, y: 40 },
    }));
    expect(container.textContent).toContain("arch");

    const clickBtn = async (text: string) => {
      const btn = [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === text)!;
      await act(async () => btn.click());
    };
    await clickBtn("删除");
    await act(async () => ([...container.querySelectorAll("button.danger")][0] as HTMLButtonElement).click());
    expect(onDelete).toHaveBeenCalled();

    await clickBtn("归档");
    await act(async () => ([...container.querySelectorAll(".modal button.primary")][0] as HTMLButtonElement).click());
    expect(onArchive).toHaveBeenCalled();

    await clickBtn("取消归档");
    expect(onUnarchive).toHaveBeenCalled();

    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });
    expect(onClose).toHaveBeenCalled();
  });

  it("TabBar 切换、双击改名、右键导出与关闭", async () => {
    const onActivate = vi.fn(), onClose = vi.fn(), onCloseOthers = vi.fn(), onRename = vi.fn(), onCreate = vi.fn(), onExportPack = vi.fn(), onCopy = vi.fn(), onArchive = vi.fn(), onNotify = vi.fn();
    const s1 = session("k1", "画板A");
    const s2 = session("k2", "画板B");
    const archived: Session = { ...session("k3", "归档板"), path: "/~/画板/归档/归档板.ugcboard.json" };
    const broken: Session = { key: "k4", path: "/~/画板/损坏.ugcboard.json", status: "corrupt", reason: "bad" };
    const baseFailed = session("k5", "保存异常板");
    const saveFailed: Session = baseFailed.status === "ok" ? { ...baseFailed, saveError: "磁盘已满" } : baseFailed;
    await renderIn(createFakePort(), createElement(TabBar, {
      sessions: [s1, s2, archived, broken, saveFailed], activeKey: "k1", userRoot: "/~",
      onActivate, onClose, onCloseOthers, onRename, onCreate, onExportPack, onCopy, onArchive, onNotify,
    }));
    const tabs = [...container.querySelectorAll(".tab")] as HTMLElement[];
    const tab = tabs[0];
    await act(async () => tab.click());
    expect(onActivate).toHaveBeenCalledWith("k1");

    // 双击改名：进入自动全选，IME 组合态回车不误提交，结束后回车提交
    await act(async () => { tab.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    const input = container.querySelector(".tab input") as HTMLInputElement;
    expect(input.selectionStart).toBe(0);
    expect(input.selectionEnd).toBe("画板A".length);
    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onRename).not.toHaveBeenCalled();
    await act(async () => {
      input.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onRename).toHaveBeenCalledWith("k1", "画板A");

    // 右键菜单完整条目 + 导出画板包 + 关闭其他标签
    await act(async () => { tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 5, clientY: 5 })); });
    const items = [...container.querySelectorAll('[role="menuitem"]')].map((el) => el.textContent?.trim());
    expect(items).toEqual(["重命名", "复制为新画板", "导出画板包…", "归档", "关闭标签", "关闭其他标签"]);
    const exportBtn = [...container.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes("导出画板包")) as HTMLElement;
    await act(async () => exportBtn.click());
    expect(onExportPack).toHaveBeenCalledWith("k1");

    // 归档标签双击前置拦阻且右键重命名置灰
    await act(async () => { tabs[2].dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    expect(container.querySelector(".tab input")).toBeNull();
    expect(onNotify).toHaveBeenCalledWith(expect.stringContaining("只读"));
    await act(async () => { tabs[2].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 5, clientY: 5 })); });
    const archRename = container.querySelector('[role="menuitem"]') as HTMLButtonElement;
    expect(archRename.disabled).toBe(true);
    expect(archRename.title).toContain("只读");

    // 损坏标签右键重命名与导出画板包均置灰
    await act(async () => { tabs[3].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 5, clientY: 5 })); });
    const brokenItems = [...container.querySelectorAll('[role="menuitem"]')] as HTMLButtonElement[];
    expect(brokenItems[0].disabled).toBe(true);
    expect(brokenItems[2].disabled).toBe(true);

    // ok 会话存在 saveError 时，重命名与导出画板包均置灰并说明保存异常原因
    await act(async () => { tabs[4].dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 5, clientY: 5 })); });
    const failedItems = [...container.querySelectorAll('[role="menuitem"]')] as HTMLButtonElement[];
    expect(failedItems[0].disabled).toBe(true);
    expect(failedItems[0].title).toContain("磁盘已满");
    expect(failedItems[2].disabled).toBe(true);
    expect(failedItems[2].title).toContain("磁盘已满");

    await act(async () => (container.querySelector(".tab-close") as HTMLElement).click());
    expect(onClose).toHaveBeenCalledWith("k1");
  });

  it("BoardListDialog 可编辑行支持原地重命名，归档行隐藏重命名按钮，失败回显错误", async () => {
    const port = createFakePort();
    const listing: BoardListing = {
      boards: [
        { name: "未命名画板.ugcboard.json", path: "/~/画板/未命名画板.ugcboard.json", archived: false, bytes: 100 },
        { name: "arch.ugcboard.json", path: "/~/画板/归档/arch.ugcboard.json", archived: true, bytes: 50 },
      ],
      slots: { used: 1, total: 20 },
      size_lines: { warn: 80, alert: 200 },
    };
    port.board.list = async () => listing;
    const onRename = vi.fn(async (_p: string, title: string) => (title === "冲突" ? "重命名失败：磁盘只读" : null));
    await renderIn(port, createElement(BoardListDialog, {
      openPaths: [], onOpen: vi.fn(), onDelete: vi.fn(async () => undefined), onRename,
      onExport: vi.fn(), onClose: vi.fn(), onArchive: vi.fn(async () => undefined),
      onUnarchive: vi.fn(async () => null), onCopy: vi.fn(async () => null),
    }));
    expect(container.querySelector('button[aria-label="重命名「未命名画板」"]')).not.toBeNull();
    expect(container.querySelector('button[aria-label="重命名「arch」"]')).toBeNull();
    await act(async () => (container.querySelector('button[aria-label="重命名「未命名画板」"]') as HTMLButtonElement).click());
    const input = container.querySelector(".board-list-rename-input") as HTMLInputElement;
    expect(input).not.toBeNull();
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, "冲突");
      input.dispatchEvent(new Event("input", { bubbles: true }));
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(onRename).toHaveBeenCalledWith("/~/画板/未命名画板.ugcboard.json", "冲突");
    expect(container.textContent).toContain("重命名失败：磁盘只读");
  });

  it("BoardToolbar / CanvasToolbar / ThemeSwitch / UpdateToolbarControl", async () => {
    expect(toolbarHint(true, "x")).toBe("没有打开的画板");
    expect(toolbarHint(false, "x")).toBe("x");
    expect(selectedLabel(2)).toBe("选中");
    expect(undoHint("a")).toContain("a");
    expect(redoHint(null)).toContain("没有");

    const slot = document.createElement("div");
    document.body.appendChild(slot);
    const onRun = vi.fn();
    await renderIn(createFakePort(), createElement(CanvasToolbar, {
      toolbarSlot: slot, readOnly: false, undoLabel: "u", redoLabel: "r", selectedCount: 1, onUndo: vi.fn(), onRedo: vi.fn(), onRun,
    }));
    await act(async () => ([...slot.querySelectorAll("button")].find((b) => b.textContent?.includes("运行"))!).click());
    expect(onRun).toHaveBeenCalledTimes(1);
    await renderIn(createFakePort(), createElement(BoardToolbar, { disabled: true }));
    slot.remove();

    const onChoose = vi.fn();
    await renderIn(createFakePort(), createElement(ThemeSwitch, { choice: "light", onChoose }));
    await act(async () => container.querySelector("button")!.click());
    expect(onChoose).toHaveBeenCalledWith("dark");

    const install = vi.fn(async () => ({ ok: true as const }));
    const onOpenChangelog = vi.fn();
    const state = { preparing: false, prepareError: "", installError: "" };
    const snap = (phase: UpdatePhase, patch: Partial<ReturnType<typeof emptySnapshot>> = {}) => ({ ...emptySnapshot(), phase, ...patch });
    await renderIn(createFakePort(), createElement(UpdateToolbarControl, {
      snapshot: snap("ready", { version: "2.0.0", verified: true, installable: true }),
      state, check: vi.fn(), install, version: "1.8.6", onOpenChangelog,
    }));
    await act(async () => (container.querySelector(".topbar-update-install") as HTMLButtonElement).click());
    expect(install).toHaveBeenCalled();

    await renderIn(createFakePort(), createElement(UpdateToolbarControl, {
      snapshot: snap("installing", { version: "2.0.0" }), state: { ...state, preparing: true, prepareError: "busy" },
      check: vi.fn(), install, version: "1.8.6", onOpenChangelog,
    }));
    expect(container.textContent).toContain("准备中");
    expect(container.textContent).toContain("busy");

    await renderIn(createFakePort({ updateDisabled: true }), createElement(UpdateToolbarControl, {
      snapshot: snap("error", { error: "net" }), state, check: vi.fn(), install, version: "1.8.6", onOpenChangelog,
    }));
    expect(container.querySelector(".topbar-update-install")).toBeNull();
    expect(container.textContent).toContain("net");
  });

  it("UpdateToolbarControl 在下载/就绪/安装阶段精简文案并保留高亮版本、手动按钮与状态无障碍标签", async () => {
    const port = createFakePort();
    const state = { preparing: false, prepareError: "", installError: "" };
    const cases = [
      { snap: { ...emptySnapshot(), phase: "downloading" as const, version: "2.0.0", downloaded: 50, total: 200 }, label: "下载并安装", disabled: true, bannerText: "正在下载 2.0.0（25%）" },
      { snap: { ...emptySnapshot(), phase: "ready" as const, version: "2.0.0", verified: true, installable: true }, label: "下载并安装", disabled: false, bannerText: "新版本 2.0.0 已下载并验签，可安装" },
      { snap: { ...emptySnapshot(), phase: "installing" as const, version: "2.0.0" }, label: "安装中…", disabled: true, bannerText: "正在安装，安装完成后请重新启动" },
    ];
    for (const c of cases) {
      const status = updateStatusView({ snapshot: c.snap, auto: IDLE_AUTO_VIEW });
      await renderIn(port, <>
        <UpdateToolbarControl snapshot={c.snap} state={state} check={vi.fn()} install={vi.fn()} version="1.9.8" onOpenChangelog={vi.fn()} />
        <AppNotices
          failures={[]} tableError={null} settingsFileProblem={null} settingsOpen={false} usageNotice={null} activeArchived={false} boardNotice={null}
          updateStatus={status} onDeferUpdate={vi.fn()} onDismissTableError={vi.fn()} onOpenSettings={vi.fn()} onManageBoards={vi.fn()}
          onDismissUsage={vi.fn()} onUnarchive={vi.fn()} onCopyArchived={vi.fn()} onDismissBoardNotice={vi.fn()} onReload={vi.fn()}
          onRetrySave={vi.fn()} onExportPack={vi.fn()} onCloseMissing={vi.fn()}
        />
      </>);
      const toolbar = container.querySelector(".topbar-update")!;
      expect(toolbar.querySelector(".topbar-update-status")).toBeNull();
      expect(toolbar.textContent).not.toContain(c.bannerText);
      const versionBtn = toolbar.querySelector(".topbar-update-btn") as HTMLButtonElement;
      expect(versionBtn.dataset.updateTone).toBe("action");
      expect(versionBtn.getAttribute("aria-label")).toContain(c.bannerText);
      const installBtn = toolbar.querySelector(".topbar-update-install") as HTMLButtonElement;
      expect(installBtn.textContent).toBe(c.label);
      expect(installBtn.disabled).toBe(c.disabled);
      const banner = container.querySelector(".update-status") as HTMLElement;
      expect(banner).not.toBeNull();
      expect(banner.textContent).toBe(c.bannerText);
    }
  });

  it("TaskSendDetails 参数面板、提示词补充、纯文本预览与调试详情契约", async () => {
    const port = createFakePort();
    const seedream = findModel(BUILTIN_TABLE, "doubao-seedream-5-0-pro-260628")!;
    const flash = findModel(BUILTIN_TABLE, "doubao-seedream-5-5-261028")!;
    const happywan = findModel(BUILTIN_TABLE, "happywan")!;
    const makeTask = (model: string, patch: Partial<TaskNode> = {}): TaskNode => ({
      id: "t1", type: "task", pos: [0, 0], size: [200, 200], extra: {},
      model, size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
      image_ports: 1, layer_decomposition: false, transparent_background: false, count: 1, last_submitted: null,
      ...patch,
    });
    const setSelect = async (el: HTMLSelectElement, val: string) => {
      await act(async () => {
        Object.getOwnPropertyDescriptor(HTMLSelectElement.prototype, "value")!.set!.call(el, val);
        el.dispatchEvent(new Event("change", { bubbles: true }));
      });
    };

    const applied: BoardChange[] = [];
    const apply = (c: BoardChange) => { applied.push(c); };

    // TaskRequestParams: 视频模型返回空，Seedream 露出保存格式/水印/润色
    await renderIn(port, createElement(TaskRequestParams, { node: makeTask("happywan"), model: happywan, locked: false, apply }));
    expect(container.innerHTML).toBe("");

    await renderIn(port, createElement(TaskRequestParams, { node: makeTask("doubao-seedream-5-0-pro-260628"), model: seedream, locked: false, apply }));
    const fmtSelect = container.querySelector('select[aria-label="保存格式"]') as HTMLSelectElement;
    expect(fmtSelect).toBeTruthy();
    await setSelect(fmtSelect, "jpeg");
    const watermarkCb = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => watermarkCb.click());
    const optSelect = container.querySelector('select[aria-label="提示词润色"]') as HTMLSelectElement | null;
    if (optSelect && optSelect.options.length > 1) {
      await setSelect(optSelect, optSelect.options[1].value);
    }
    expect(applied.some((c) => c.kind === "setOutputOptions" && c.options.output_format === "jpeg")).toBe(true);
    expect(applied.some((c) => c.kind === "setOutputOptions" && c.options.watermark === true)).toBe(true);

    // Qwen-Image-3.5 只证明 watermark:false：即使覆盖文件声明 fixed_params.watermark 也不开放 AI 水印开关；上面的 Seedream 开关行为保持不变。
    const qwen35 = findModel(BUILTIN_TABLE, "qwen-image-3.5")!;
    await renderIn(port, createElement(TaskRequestParams, { node: makeTask("qwen-image-3.5"), model: qwen35, locked: false, apply }));
    expect(container.textContent).not.toContain("AI 水印");
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();
    const overriddenQwen35 = { ...qwen35, fixed_params: { watermark: true } };
    await renderIn(port, createElement(TaskRequestParams, { node: makeTask("qwen-image-3.5"), model: overriddenQwen35, locked: false, apply }));
    expect(container.textContent).not.toContain("AI 水印");
    expect(container.querySelector('input[type="checkbox"]')).toBeNull();

    // TaskPromptAssembly & PromptPlainPreview: 预览展开/收起、只发原词/恢复默认、视频隐藏
    applied.length = 0;
    await renderIn(port, createElement(TaskPromptAssembly, {
      node: makeTask("happywan"), model: happywan, locked: false, chained: true, imageCount: 1, hasRegions: true,
      sendPlan: null, previewOpen: false, onTogglePreview: vi.fn(), apply,
    }));
    expect(container.innerHTML).toBe("");

    const togglePreview = vi.fn();
    await renderIn(port, createElement(TaskPromptAssembly, {
      node: makeTask("doubao-seedream-5-0-pro-260628"), model: seedream, locked: false, chained: true, imageCount: 1, hasRegions: true,
      sendPlan: {
        text: "测试提示词", nativeNegativePrompt: "不要模糊", workflow: "image_edit",
        negativeInlined: false, referenceCount: 1, referenceProblems: { issues: [], warnings: [], unreferenced: [] },
      },
      previewOpen: true, onTogglePreview: togglePreview, apply,
    }));
    expect(container.textContent).toContain("测试提示词");
    expect(container.textContent).toContain("负向：不要模糊");
    const rawBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("只发原词"))!;
    await act(async () => rawBtn.click());
    expect(applied.some((c) => c.kind === "setPromptOptions" && c.options.reference_note === false)).toBe(true);
    const firstToggle = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => firstToggle.click());
    expect(applied.filter((c) => c.kind === "setPromptOptions").length).toBeGreaterThanOrEqual(2);

    // 全关时显示「恢复默认」且 sendPlan=null 时显示无法预览提示
    await renderIn(port, createElement(TaskPromptAssembly, {
      node: makeTask("doubao-seedream-5-0-pro-260628", {
        prompt_options: { ...DEFAULT_PROMPT_OPTIONS, reference_note: false, chain_phrase: false, region_phrases: false },
      }),
      model: seedream, locked: false, chained: true, imageCount: 1, hasRegions: true,
      sendPlan: null, previewOpen: true, onTogglePreview: togglePreview, apply,
    }));
    expect(container.textContent).toContain("恢复默认");
    expect(container.textContent).toContain("无法预览提示词");

    // TaskDebugDetails / DebugProtocolControls / RequestPayloadPreview / CollapsiblePayloadPreview
    const onCopy = vi.fn();
    const onToggle = vi.fn();
    await renderIn(port, createElement(TaskDebugDetails, {
      node: makeTask("doubao-seedream-5-5-261028", { output_options: { response_format: "b64_json", output_format: "png", watermark: false } }),
      model: flash, locked: false, chained: false,
      preview: { path: "/v1/images/generations", body: { model: "doubao-seedream-5-5-261028" }, error: null },
      open: true, onToggle, onCopy, apply,
    }));
    expect(container.textContent).toContain("已调整");
    expect(container.textContent).toContain("POST /v1/images/generations");
    const respSelect = container.querySelector('select[aria-label="返回格式"]') as HTMLSelectElement;
    await setSelect(respSelect, "url");
    const normCb = container.querySelector('input[type="checkbox"]') as HTMLInputElement;
    await act(async () => normCb.click());
    const copyBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("复制 JSON"))!;
    await act(async () => copyBtn.click());
    expect(onCopy).toHaveBeenCalledWith(expect.stringContaining("doubao-seedream-5-5-261028"));
    expect(container.textContent).toContain("已复制");

    // Seedream 链式 opaque 开关 + RequestPayloadPreview 错误分支 + CollapsiblePayloadPreview 展开
    await renderIn(port, createElement(TaskDebugDetails, {
      node: makeTask("doubao-seedream-5-0-pro-260628"), model: seedream, locked: false, chained: true,
      preview: { path: "/v1/images/generations", body: null, error: "缺少提示词" },
      open: true, onToggle, apply,
    }));
    expect(container.textContent).toContain("background: opaque");
    expect(container.textContent).toContain("缺少提示词");
    await act(async () => (container.querySelector('input[type="checkbox"]') as HTMLInputElement).click());

    await renderIn(port, createElement(CollapsiblePayloadPreview, {
      preview: { path: "/v1/videos", body: { model: "happywan" }, error: null }, onCopy,
    }));
    await act(async () => container.querySelector("button.debug-toggle")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(container.textContent).toContain("POST /v1/videos");
    await renderIn(port, createElement(RequestPayloadPreview, { preview: null }));
    expect(container.innerHTML).toBe("");
  });

  it("BoardPackDialog 导出确认、进度取消与导入冲突清单契约", async () => {
    const port = createFakePort();
    let emitProgress: ((p: { done: number; total: number }) => void) | null = null;
    port.ui.onPackProgress = async (cb) => {
      emitProgress = cb;
      return () => { emitProgress = null; };
    };
    const onExport = vi.fn();
    const onCancel = vi.fn();
    const onClose = vi.fn();

    // 1. 导出确认：缺失图片 vs 缺失视频文案分支
    const baseConfirm: Extract<PackDialogState, { stage: "confirmExport" }> = {
      stage: "confirmExport",
      boardFile: "demo.ugcboard.json",
      plan: {
        board: newBoard("demo"),
        taskDirs: ["2026-12-12/t1"],
        files: [{ source: "/root/references/a.png", entry: "references/a.png" }],
        missing: [{ nodeId: "r1", path: "references/missing.png" }],
      },
      contents: { duplicates: {}, bytes: 1024, totalBytes: 2048 },
    };
    await renderIn(port, createElement(BoardPackDialog, { state: baseConfirm, onExport, onCancelProgress: onCancel, onClose }));
    expect(container.textContent).toContain("张图片缺失");
    await act(async () => container.querySelector("button.primary")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onExport).toHaveBeenCalledTimes(1);

    const videoMissingConfirm: Extract<PackDialogState, { stage: "confirmExport" }> = {
      ...baseConfirm,
      plan: { ...baseConfirm.plan, missing: [{ nodeId: "v1", path: "2026-12-12/t1/result.mp4" }] },
    };
    await renderIn(port, createElement(BoardPackDialog, { state: videoMissingConfirm, onExport, onCancelProgress: onCancel, onClose }));
    expect(container.textContent).toContain("个文件缺失");

    // 2. 进度阶段：接收进度更新并点击取消
    await renderIn(port, createElement(BoardPackDialog, {
      state: { stage: "progress", title: "正在导出", detail: "打包媒体文件" },
      onExport, onCancelProgress: onCancel, onClose,
    }));
    await act(async () => emitProgress?.({ done: 2, total: 5 }));
    expect(container.textContent).toContain("打包媒体文件");
    const cancelBtn = container.querySelector("button")!;
    await act(async () => cancelBtn.click());
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(cancelBtn.disabled).toBe(true);

    // 3. 导入结局：显示 notice 与冲突清单，点击知道了关闭
    await renderIn(port, createElement(BoardPackDialog, {
      state: { stage: "importDone", message: "导入完成（部分跳过）", conflicts: ["2026-12-12/t1"], notice: "请核对版本" },
      onExport, onCancelProgress: onCancel, onClose,
    }));
    expect(container.textContent).toContain("请核对版本");
    expect(container.textContent).toContain("2026-12-12/t1");
    await act(async () => container.querySelector("button.primary")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("ActionMenu 键盘导航（方向键/Home/End/回车/空格/Esc）、全禁用项与外部点击关闭", async () => {
    const items: ActionMenuItem<"a" | "b" | "c" | "d">[] = [
      { action: "a", label: "项A", disabledReason: "不可用A" },
      { action: "b", label: "项B", disabledReason: null },
      { action: "c", label: "项C", disabledReason: "不可用C", separatorBefore: true },
      { action: "d", label: "项D", disabledReason: null },
    ];
    expect(nextIndex(items, -1, "ArrowDown")).toBe(1);
    expect(nextIndex(items, -1, "ArrowUp")).toBe(3);
    expect(nextIndex(items, 1, "ArrowDown")).toBe(3);
    expect(nextIndex(items, 3, "ArrowDown")).toBe(1);
    expect(nextIndex(items, 1, "ArrowUp")).toBe(3);
    expect(nextIndex(items, 3, "Home")).toBe(1);
    expect(nextIndex(items, 1, "End")).toBe(3);
    expect(nextIndex([{ action: "a", label: "禁用", disabledReason: "x" }], -1, "ArrowDown")).toBeNull();

    const opener = document.createElement("button");
    document.body.appendChild(opener);
    opener.focus();

    const onPick = vi.fn();
    const onClose = vi.fn();
    await renderIn(createFakePort(), createElement(ActionMenu, { at: { x: 10, y: 10 }, items, onPick, onClose }));
    const buttons = () => [...container.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')];
    expect(buttons()[1].getAttribute("aria-current")).toBe("true");

    // ArrowDown 跳过禁用项落到项D；End/Home 与 ArrowUp 正常切换；回车触发并归还焦点
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })); });
    expect(buttons()[3].getAttribute("aria-current")).toBe("true");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Home", bubbles: true })); });
    expect(buttons()[1].getAttribute("aria-current")).toBe("true");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "End", bubbles: true })); });
    expect(buttons()[3].getAttribute("aria-current")).toBe("true");
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(onPick).toHaveBeenCalledWith("d");
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(document.activeElement).toBe(opener);

    // 空格执行当前项；Escape 关闭不触发 onPick；外部 pointerdown 关闭
    onPick.mockClear();
    onClose.mockClear();
    await renderIn(createFakePort(), createElement(ActionMenu, { key: "m2", at: { x: 10, y: 10 }, items, onPick, onClose }));
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: " ", bubbles: true })); });
    expect(onPick).toHaveBeenCalledWith("b");
    expect(onClose).toHaveBeenCalledTimes(1);

    // Tab 与实际聚焦项同步：Tab / 聚焦到项D后按 Enter 必须执行项D（而非旧 activeRef 项B），且菜单打开期间拦截 R 键穿透
    onPick.mockClear();
    onClose.mockClear();
    const leaked = vi.fn();
    window.addEventListener("keydown", leaked);
    try {
      await renderIn(createFakePort(), createElement(ActionMenu, { key: "m-tab", at: { x: 10, y: 10 }, items, onPick, onClose }));
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true }));
      });
      expect(leaked).not.toHaveBeenCalled();
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true }));
      });
      expect(buttons()[3].getAttribute("aria-current")).toBe("true");
      await act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      });
      expect(onPick).toHaveBeenCalledWith("d");

      // 若外部焦点直接落到项D，Enter 也按当前焦点项执行
      onPick.mockClear();
      await renderIn(createFakePort(), createElement(ActionMenu, { key: "m-focus", at: { x: 10, y: 10 }, items, onPick, onClose }));
      await act(async () => { buttons()[3].focus(); });
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
      expect(onPick).toHaveBeenCalledWith("d");
    } finally {
      window.removeEventListener("keydown", leaked);
    }

    onPick.mockClear();
    onClose.mockClear();
    await renderIn(createFakePort(), createElement(ActionMenu, { key: "m3", at: { x: 10, y: 10 }, items, onPick, onClose }));
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })); });
    expect(onPick).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledTimes(1);

    onClose.mockClear();
    await renderIn(createFakePort(), createElement(ActionMenu, { key: "m4", at: { x: 10, y: 10 }, items, onPick, onClose }));
    await act(async () => { document.body.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true })); });
    expect(onClose).toHaveBeenCalledTimes(1);

    // 全禁用菜单下方向键与回车不触发 onPick
    onPick.mockClear();
    const allDisabled: ActionMenuItem<"x">[] = [{ action: "x", label: "禁用", disabledReason: "锁定" }];
    await renderIn(createFakePort(), createElement(ActionMenu, { key: "m5", at: { x: 10, y: 10 }, items: allDisabled, onPick, onClose: vi.fn() }));
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "z", bubbles: true }));
    });
    expect(onPick).not.toHaveBeenCalled();

    opener.remove();
  });
});
