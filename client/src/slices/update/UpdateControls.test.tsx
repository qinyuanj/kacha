// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UpdateController } from "./controller";
import { UpdateProvider } from "./context";
import { UpdateNoticeBar, UpdateStatusBar } from "./UpdateBars";
import { UpdateToolbarControl } from "./UpdateToolbarControl";
import { emptySnapshot, type UpdateSnapshot } from "./update";
import { createFakeUpdateEnvironment, type FakeUpdateEnvironment } from "./testing/fakeUpdateEnvironment";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); vi.useRealTimers(); });

const ready: UpdateSnapshot = { ...emptySnapshot(), phase: "ready", version: "2.0.0", verified: true, installable: true };
async function flushPromises() { for (let i = 0; i < 8; i++) await Promise.resolve(); }

async function renderSlice(env: FakeUpdateEnvironment, children: ReturnType<typeof createElement>) {
  const controller = new UpdateController(env.ports);
  await act(async () => root.render(createElement(UpdateProvider, {
    host: env.host.port, preferences: env.preferences, workbench: env.workbench, controller, children,
  })));
  await act(async () => { await flushPromises(); });
  return controller;
}

describe("更新切片自包含工具栏与状态提示", () => {
  it("安装失败解除提交保护、露出受信手动下载并可重试；非 http(s) 地址不渲染为按钮", async () => {
    const env = createFakeUpdateEnvironment({ snapshot: { ...ready, page_url: "http://lzxsvn:3000/qinyuanj/kacha-cd/releases/tag/v2.0.0" } });
    env.setFacts({ boardsReady: false });
    const controller = await renderSlice(env, createElement(UpdateToolbarControl));
    env.host.queueInstall(new Error("替换失败"));
    const installBtn = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "下载并安装") as HTMLButtonElement | undefined;
    const manualBtn = () => [...container.querySelectorAll("button")].find((b) => b.textContent === "手动下载") as HTMLButtonElement | undefined;
    await act(async () => { installBtn()!.click(); await flushPromises(); });
    expect(env.observation.guards.at(-1)).toBeNull();
    expect(installBtn()?.disabled).toBe(false);
    expect(manualBtn()).toBeDefined();
    await act(async () => manualBtn()!.click());
    expect(env.openExternalLog()).toEqual(["http://lzxsvn:3000/qinyuanj/kacha-cd/releases/tag/v2.0.0"]);
    await act(async () => { installBtn()!.click(); await flushPromises(); });
    expect(env.host.calls().install).toBe(2);
    expect(env.observation.saveBoards).toBe(2);
    expect(manualBtn()).toBeUndefined();

    env.host.setSnapshot({ ...emptySnapshot(), phase: "error", error: "替换失败", page_url: "javascript:alert(1)" });
    await act(async () => { await controller.refresh(); });
    expect(manualBtn()).toBeUndefined();
  });

  it("下载、就绪、安装阶段展示精简标签、禁用状态、高亮版本与状态文案", async () => {
    const env = createFakeUpdateEnvironment({ snapshot: { ...emptySnapshot(), phase: "downloading", version: "2.0.0", downloaded: 50, total: 200 } });
    const controller = await renderSlice(env, createElement("div", null, createElement(UpdateToolbarControl), createElement(UpdateStatusBar)));
    const cases = [
      { snap: { ...emptySnapshot(), phase: "downloading" as const, version: "2.0.0", downloaded: 50, total: 200 }, label: "下载并安装", disabled: true, text: "正在下载 2.0.0（25%）" },
      { snap: ready, label: "下载并安装", disabled: false, text: "新版本 2.0.0 已下载并验签，可安装" },
      { snap: { ...emptySnapshot(), phase: "installing" as const, version: "2.0.0" }, label: "安装中…", disabled: true, text: "正在安装，安装完成后请重新启动" },
    ];
    for (const c of cases) {
      env.host.setSnapshot(c.snap);
      await act(async () => { await controller.refresh(); await flushPromises(); });
      const toolbar = container.querySelector(".topbar-update")!;
      expect(toolbar.querySelector(".topbar-update-status")).toBeNull();
      const versionBtn = toolbar.querySelector(".topbar-update-btn") as HTMLButtonElement;
      expect(versionBtn.dataset.updateTone).toBe("action");
      expect(versionBtn.getAttribute("aria-label")).toContain(c.text);
      const installBtn = toolbar.querySelector(".topbar-update-install") as HTMLButtonElement;
      expect(installBtn.textContent).toBe(c.label);
      expect(installBtn.disabled).toBe(c.disabled);
      const banner = container.querySelector(".update-status") as HTMLElement;
      expect(banner).not.toBeNull();
      if (c.snap.phase === "ready") expect(banner.textContent).toContain("30 秒后");
      else expect(banner.textContent).toContain(c.text);
    }
  });

  it("更新状态条允许稍后；能力关闭时隐藏安装入口并明确不可用", async () => {
    const env = createFakeUpdateEnvironment();
    const controller = await renderSlice(env, createElement("div", null, createElement(UpdateToolbarControl), createElement(UpdateStatusBar)));
    env.host.setSnapshot(ready);
    await act(async () => { await controller.refresh(); });
    const defer = [...container.querySelectorAll(".update-status button")].find((b) => b.textContent === "稍后") as HTMLButtonElement;
    await act(async () => defer.click());
    expect(controller.getView().auto.deferred).toBe(true);
    expect(container.querySelector(".update-status")?.textContent).toContain("本次不再自动安装");

    const off = createFakeUpdateEnvironment({ enabled: false, snapshot: { ...emptySnapshot(), phase: "error", error: "net" } });
    off.setFacts({ boardsReady: false });
    await renderSlice(off, createElement(UpdateToolbarControl));
    expect(container.querySelector(".topbar-update-install")).toBeNull();
    expect(container.querySelector(".topbar-update-btn")?.getAttribute("data-update-tone")).toBe("neutral");
    expect(container.querySelector(".topbar-update-btn")?.getAttribute("aria-label")).toContain("自动更新尚不可用");
  });
});

describe("更新后横幅生命周期", () => {
  it("8 秒自动关闭并持久化已读版本，焦点在内时暂停，离开后重新计时；手动关闭立即生效", async () => {
    vi.useFakeTimers();
    const env = createFakeUpdateEnvironment({ lastSeenVersion: "1.0.0" });
    env.setFacts({ version: "1.9.18", ready: true, boardsReady: false });
    const controller = new UpdateController(env.ports, {
      now: () => Date.now(),
      schedule: (ms, run) => { const t = setTimeout(run, ms); return () => clearTimeout(t); },
    });
    await act(async () => root.render(createElement(UpdateProvider, {
      host: env.host.port, preferences: env.preferences, workbench: env.workbench, controller, children: createElement(UpdateNoticeBar),
    })));
    await act(async () => { await flushPromises(); });
    expect(container.querySelector(".update-notice")?.textContent).toContain("已更新到 1.9.18");
    await act(async () => { vi.advanceTimersByTime(6000); });
    const changelogBtn = container.querySelector(".update-notice button:not([aria-label])") as HTMLButtonElement;
    await act(async () => { changelogBtn.focus(); });
    await act(async () => { vi.advanceTimersByTime(30_000); });
    expect(container.querySelector(".update-notice")).not.toBeNull();
    await act(async () => { changelogBtn.blur(); });
    await act(async () => { vi.advanceTimersByTime(7999); });
    expect(container.querySelector(".update-notice")).not.toBeNull();
    await act(async () => { vi.advanceTimersByTime(1); });
    expect(container.querySelector(".update-notice")).toBeNull();
    expect(env.preferenceState.lastSeenVersion).toBe("1.9.18");
    controller.stop();
  });

  it("手动关闭立即写入已读版本且推进时间不再二次写入", async () => {
    vi.useFakeTimers();
    const env = createFakeUpdateEnvironment({ lastSeenVersion: "1.0.0" });
    env.setFacts({ version: "1.9.18", ready: true, boardsReady: false });
    const controller = new UpdateController(env.ports, {
      now: () => Date.now(),
      schedule: (ms, run) => { const t = setTimeout(run, ms); return () => clearTimeout(t); },
    });
    await act(async () => root.render(createElement(UpdateProvider, {
      host: env.host.port, preferences: env.preferences, workbench: env.workbench, controller, children: createElement(UpdateNoticeBar),
    })));
    await act(async () => { await flushPromises(); });
    await act(async () => (container.querySelector('button[aria-label="关闭更新提示"]') as HTMLButtonElement).click());
    expect(container.querySelector(".update-notice")).toBeNull();
    expect(env.preferenceState.writes).toEqual(["1.9.18"]);
    await act(async () => { vi.advanceTimersByTime(20_000); });
    expect(env.preferenceState.writes).toEqual(["1.9.18"]);
    controller.stop();
  });
});
