// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBoard } from "../core/board";
import { emptyHistory } from "../core/history";
import { emptySnapshot, type UpdatePhase } from "../core/update";
import type { BoardListing } from "../shell/port";
import { createFakePort, type FakePort } from "../shell/testing/fakePort";
import { BoardListDialog } from "./BoardListDialog";
import { BoardToolbar } from "./BoardToolbar";
import { redoHint, selectedLabel, toolbarHint, undoHint } from "./boardToolbarText";
import { CanvasToolbar } from "./canvasToolbar";
import { ShellProvider } from "./shell";
import { TabBar } from "./TabBar";
import { ThemeSwitch } from "./ThemeSwitch";
import { UpdateToolbarControl } from "./UpdateToolbarControl";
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
    const onActivate = vi.fn(), onClose = vi.fn(), onRename = vi.fn(), onCreate = vi.fn(), onExportPack = vi.fn();
    await renderIn(createFakePort(), createElement(TabBar, {
      sessions: [session()], activeKey: "k1", onActivate, onClose, onRename, onCreate, onExportPack,
    }));
    const tab = container.querySelector(".tab") as HTMLElement;
    await act(async () => tab.click());
    expect(onActivate).toHaveBeenCalledWith("k1");
    await act(async () => { tab.dispatchEvent(new MouseEvent("dblclick", { bubbles: true })); });
    const input = container.querySelector(".tab input") as HTMLInputElement;
    await act(async () => { input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(onRename).toHaveBeenCalled();
    await act(async () => { tab.dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, clientX: 5, clientY: 5 })); });
    await act(async () => (container.querySelector('[role="menuitem"]') as HTMLElement).click());
    expect(onExportPack).toHaveBeenCalledWith("k1");
    await act(async () => (container.querySelector(".tab-close") as HTMLElement).click());
    expect(onClose).toHaveBeenCalledWith("k1");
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
});
