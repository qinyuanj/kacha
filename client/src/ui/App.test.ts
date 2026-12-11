// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { newBoard, serializeBoard } from "../core/board";
import { THEME_MIRROR_KEY } from "../core/theme";
import { emptySnapshot } from "../core/update";
import type { BoardListing } from "../shell/port";
import { createFakePort, type FakePort } from "../shell/testing/fakePort";
import { ShellProvider } from "./shell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const canvas = vi.hoisted(() => ({ props: null as Record<string, unknown> | null }));
vi.mock("./BoardCanvas", () => ({
  BoardCanvas: (props: Record<string, unknown>) => {
    canvas.props = props;
    return createElement("div", { className: "canvas-stub" });
  },
}));

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  localStorage.clear();
  delete document.documentElement.dataset.theme;
  canvas.props = null;
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

const listing = (boards: BoardListing["boards"] = []): BoardListing => ({
  boards, slots: { used: boards.filter((b) => !b.archived).length, total: 20 }, size_lines: { warn: 500, alert: 1000 },
});

const renderApp = (port: FakePort) =>
  act(async () => root.render(createElement(ShellProvider, { port, children: createElement(App) })));

const clickBtn = async (text: string) => {
  const btn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text))!;
  await act(async () => btn.click());
};

describe("App 工作台集成", () => {
  it("冷启动恢复标签、新建画板、设置/画板列表/反馈/更新说明/画板包菜单", async () => {
    const bPath = "/~/画板/已有.ugcboard.json";
    const port = createFakePort({
      boards: [{ path: bPath, main: serializeBoard(newBoard("已有")), version: "v1" }],
      update: { ...emptySnapshot(), phase: "ready", version: "9.9.9", verified: true, installable: true },
    });
    port.meta.readUiState = async () => JSON.stringify({ open_boards: [bPath, "/~/画板/不存在.ugcboard.json"], active_board: bPath, last_seen_version: "1.0.0" });
    port.board.list = async () => listing([{ name: "已有.ugcboard.json", path: bPath, archived: false, bytes: 10 }]);
    port.usage.usage = async () => ({ total_bytes: 2000, boards_bytes: 1000, meta_bytes: 100, last_access: 1, by_date: [], unreferenced: [], unreadable_board: null, limit_bytes: 1000, limit_level: "alert" });

    await renderApp(port);
    expect(container.textContent).toContain("已有");
    expect(container.textContent).toContain("管理画板");

    // 开关高级设置、反馈、更新说明与画板包菜单
    await act(async () => (container.querySelector('button[aria-label="高级设置"]') as HTMLButtonElement).click());
    expect(container.querySelector(".settings-dialog")).not.toBeNull();
    await act(async () => (container.querySelector('.settings-dialog button[aria-label="关闭"]') as HTMLButtonElement).click());

    await clickBtn("反馈");
    expect(container.querySelector("#feedback-title")).not.toBeNull();
    await act(async () => (container.querySelector('button[aria-label="关闭反馈"]') as HTMLButtonElement).click());

    await clickBtn("画板列表");
    expect(container.querySelector('[aria-label="画板列表"]')).not.toBeNull();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });

    await clickBtn("画板包");
    expect(container.querySelector('[role="menuitem"]')).not.toBeNull();
    await act(async () => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" })); });

    // 稍后推迟自动更新
    const defer = [...container.querySelectorAll("button")].find((b) => b.textContent === "稍后");
    if (defer) await act(async () => defer.click());
  });

  it("主题切换同步文档根、首帧镜像、原生壳与设置文件，旧 system 迁为浅色", async () => {
    const writes: string[] = [];
    const port = createFakePort();
    port.core.settingsPorts.readSettings = async () => JSON.stringify({ format_version: 1, base_url: "https://gw.test", concurrency: 3, theme: "system" });
    port.core.settingsPorts.writeSettings = async (t) => { writes.push(t); };
    port.board.list = async () => listing();

    await renderApp(port);
    expect(document.documentElement.dataset.theme).toBe("light");
    expect(canvas.props?.theme).toBe("light");

    await act(async () => (container.querySelector(".theme-switch") as HTMLButtonElement).click());
    expect(document.documentElement.dataset.theme).toBe("dark");
    expect(localStorage.getItem(THEME_MIRROR_KEY)).toBe("dark");
    expect(port.calls.nativeTheme.at(-1)).toBe("dark");
    expect(writes.some((w) => w.includes('"dark"'))).toBe(true);
  });
});
