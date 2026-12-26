// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as changelog from "../core/changelog";
import { createFakePort } from "../shell/testing/fakePort";
import { ChangelogDialog } from "./ChangelogDialog";
import { ShellProvider, useOptionalShell } from "./shell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
let previous: HTMLButtonElement;
let onClose: ReturnType<typeof vi.fn<() => void>>;
let scroll: ReturnType<typeof vi.fn>;
// 产品版本只由桌面配置声明；测试读取它，避免另写一条版本线。
const currentVersion = /^\s*version:\s*["']([^"']+)["']/m.exec(readFileSync("../mygo.config.ts", "utf8"))![1];

beforeEach(() => {
  container = document.createElement("div");
  previous = document.createElement("button");
  document.body.append(previous, container);
  previous.focus();
  root = createRoot(container);
  onClose = vi.fn<() => void>();
  scroll = vi.fn();
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", { value: scroll, configurable: true });
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  previous.remove();
  vi.restoreAllMocks();
  delete (HTMLElement.prototype as { scrollIntoView?: unknown }).scrollIntoView;
});
async function show(version = currentVersion) {
  await act(async () => root.render(createElement(ChangelogDialog, { currentVersion: version, onClose })));
}
async function showWithPort(port: ReturnType<typeof createFakePort>, version = currentVersion) {
  await act(async () => root.render(createElement(ShellProvider, { port, children: createElement(ChangelogDialog, { currentVersion: version, onClose }) })));
}
async function flushPromises() {
  await act(async () => {
    await Promise.resolve();
    await Promise.resolve();
  });
}
function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}
function press(key: string, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...init });
  container.querySelector('[role="dialog"]')!.dispatchEvent(event);
  return event;
}

describe("mergeThanks 致谢合并", () => {
  it("静态基线在前，实时贡献者按序追加，并忽略大小写与重复项去重", () => {
    expect(changelog.mergeThanks("叶潇彬、Bob、叶潇彬", ["bob", "小画师", "ALICE", "叶潇彬", "小画师"])).toBe("叶潇彬、Bob、小画师、ALICE");
  });

  it("静态与实时来源按同一空白归一规则去重，并保留静态展示原名", () => {
    expect(changelog.mergeThanks("Alice  Art", ["Alice Art", "ALICE   ART"])).toBe("Alice  Art");
    expect(changelog.mergeThanks("Alice  Art", [])).toBe("Alice  Art");
  });

  it("清洗换行、控制字符、零宽字符与首尾分隔符，并限制单名长度", () => {
    const longName = "画".repeat(40);
    expect(changelog.mergeThanks(" 叶潇彬 、", [" \n、 Alice\t Smith 、\x00", "A\u200bB", longName, "  ", "、"])).toBe(
      "叶潇彬、Alice Smith、AB、" + "画".repeat(32),
    );
  });

  it("两边都为空或只有空白分隔符时返回 null，只有静态或只有实时时仍正常拼接", () => {
    expect(changelog.mergeThanks(null, [])).toBeNull();
    expect(changelog.mergeThanks("", ["  ", "、、", "\n"])).toBeNull();
    expect(changelog.mergeThanks(null, ["小画师"])).toBe("小画师");
    expect(changelog.mergeThanks("叶潇彬", [])).toBe("叶潇彬");
  });

  it("空实时名单不改写静态基线，追加实时名单时也不截断合法静态长名", () => {
    const longStatic = "静".repeat(40);
    expect(changelog.mergeThanks(longStatic, [])).toBe(longStatic);
    expect(changelog.mergeThanks(`${longStatic}、Bob`, ["bob", "新画师"])).toBe(`${longStatic}、Bob、新画师`);
  });

  it("实时名单为空时原样返回静态基线，分隔符两侧的空格也不重组", () => {
    expect(changelog.mergeThanks("Alice 、 Bob", [])).toBe("Alice 、 Bob");
  });
});

describe("可选桌面壳与实时致谢", () => {
  it("useOptionalShell 在没有 Provider 时返回 null，在 Provider 内返回注入的端口", async () => {
    const seen: Array<unknown> = [];
    function Probe() {
      seen.push(useOptionalShell());
      return null;
    }
    await act(async () => root.render(createElement(Probe)));
    expect(seen.at(-1)).toBeNull();
    const port = createFakePort();
    await act(async () => root.render(createElement(ShellProvider, { port, children: createElement(Probe) })));
    expect(seen.at(-1)).toBe(port);
  });

  it("有 ShellProvider 时首帧先显示静态名单，实时贡献者到达后按序合并", async () => {
    vi.spyOn(changelog, "parseChangelog").mockReturnValue({ thanks: "叶潇彬", versions: [] });
    const pending = deferred<string[]>();
    const port = createFakePort();
    const contributors = vi.fn(() => pending.promise);
    port.feedback.contributors = contributors;
    await showWithPort(port);

    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + "叶潇彬");
    expect(contributors).toHaveBeenCalledTimes(1);

    pending.resolve(["叶潇彬", "新画师", "ALICE"]);
    await flushPromises();
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + "叶潇彬、新画师、ALICE");
  });

  it("静态名单为空但实时贡献者非空时也渲染致谢栏", async () => {
    vi.spyOn(changelog, "parseChangelog").mockReturnValue({ thanks: null, versions: [] });
    const port = createFakePort({ feedbackContributors: ["小画师", "新画师"] });
    await showWithPort(port);
    await flushPromises();
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + "小画师、新画师");
  });

  it("实时名单请求失败时静默保留静态名单，不显示错误提示", async () => {
    vi.spyOn(changelog, "parseChangelog").mockReturnValue({ thanks: "叶潇彬", versions: [] });
    const port = createFakePort();
    const contributors = vi.fn(async () => { throw new Error("offline"); });
    port.feedback.contributors = contributors;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await showWithPort(port);
    await flushPromises();

    expect(contributors).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + "叶潇彬");
    expect(container.querySelector(".notice-warn")).toBeNull();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("实时名单为空数组时，组件在 DOM 原样保留静态基线（含分隔符两侧空格与超过 32 字符的合法名字）", async () => {
    const longStatic = "静".repeat(40);
    const staticThanks = `Alice 、 Bob、${longStatic}`;
    vi.spyOn(changelog, "parseChangelog").mockReturnValue({ thanks: staticThanks, versions: [] });
    const port = createFakePort({ feedbackContributors: [] });
    await showWithPort(port);
    await flushPromises();

    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + staticThanks);
    expect(container.querySelector(".notice-warn")).toBeNull();
  });

  it("StrictMode 清理后的过期响应被忽略，卸载后不残留错误", async () => {
    vi.spyOn(changelog, "parseChangelog").mockReturnValue({ thanks: "叶潇彬", versions: [] });
    const first = deferred<string[]>();
    const second = deferred<string[]>();
    const port = createFakePort();
    const contributors = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    port.feedback.contributors = contributors;
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await act(async () => root.render(createElement(StrictMode, null, createElement(ShellProvider, {
      port, children: createElement(ChangelogDialog, { currentVersion, onClose }),
    }))));
    expect(contributors).toHaveBeenCalledTimes(2);

    first.resolve(["清理前的旧画师"]);
    await flushPromises();
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + "叶潇彬");

    second.resolve(["新画师"]);
    await flushPromises();
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + "叶潇彬、新画师");

    await act(async () => root.render(null));
    expect(consoleError).not.toHaveBeenCalled();
  });
});

describe("更新说明弹窗", () => {
  it("加载产品说明，在滚动区上方常驻显示反馈致谢，标出当前版本与注意事项并定位到当前版本", async () => {
    await show();
    expect(container.querySelector('[role="dialog"]')?.getAttribute("aria-labelledby")).toBe("changelog-title");
    const thanks = container.querySelector(".changelog-thanks");
    const releases = container.querySelector(".changelog-releases")!;
    expect(thanks?.textContent).toMatch(/^感谢反馈：\S+/);
    expect(releases.contains(thanks)).toBe(false);
    expect(thanks!.compareDocumentPosition(releases) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(container.textContent).toContain(currentVersion + "当前版本");
    expect(container.textContent).toContain("Windows 桌面客户端");
    expect(container.querySelector(".changelog-notice")?.textContent).toBe(changelog.NOTICE_PREFIX);
    expect(scroll).toHaveBeenCalledWith({ block: "start" });
    expect(document.activeElement?.getAttribute("aria-label")).toBe("关闭");
  });
  it("只展示当前及更早版本，尚未发布版本不进入弹窗；无致谢时不渲染致谢栏", async () => {
    vi.spyOn(changelog, "parseChangelog").mockReturnValue({
      thanks: null,
      versions: [
        { version: "1.6.0", groups: [{ title: "新增", items: [{ text: "未来功能", notice: false }] }] },
        { version: "1.5.0", groups: [{ title: "改进", items: [{ text: "当前说明", notice: false }] }] },
        { version: "1.4.0", groups: [{ title: "修复", items: [{ text: "旧版说明", notice: false }] }] },
      ],
    });
    await show("1.5.5");
    expect(container.querySelector(".changelog-thanks")).toBeNull();
    const headings = [...container.querySelectorAll("section.changelog-release h2")].map((h) => h.textContent);
    expect(headings).toEqual(["1.5.0", "1.4.0"]);
    expect(container.textContent).not.toContain("未来功能");
  });
  it("当前版本未收录时仍展示已有说明，不误标当前版本", async () => {
    await show("dev");
    expect(container.textContent).toContain("Windows 桌面客户端");
    expect(container.textContent).not.toContain("当前版本");
    expect(scroll).not.toHaveBeenCalled();
  });
  it("关闭按钮、Escape和点击背景都关闭；点击内容不关闭", async () => {
    await show();
    container.querySelector("h2")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(onClose).not.toHaveBeenCalled();
    container.querySelector("button")!.click();
    expect(onClose).toHaveBeenCalledTimes(1);
    press("Escape");
    expect(onClose).toHaveBeenCalledTimes(2);
    container.querySelector(".modal-backdrop")!.dispatchEvent(new MouseEvent("mousedown", { bubbles: true }));
    expect(onClose).toHaveBeenCalledTimes(3);
  });
  it("Tab依次经过关闭按钮、致谢栏和正文并循环，卸载后恢复先前焦点", async () => {
    await show();
    expect(press("Tab").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(container.querySelector(".changelog-thanks"));
    press("Tab");
    expect(document.activeElement).toBe(container.querySelector(".changelog-releases"));
    press("Tab");
    expect(document.activeElement).toBe(container.querySelector("button"));
    press("Tab", { shiftKey: true });
    expect(document.activeElement).toBe(container.querySelector(".changelog-releases"));
    expect(press("ArrowDown").defaultPrevented).toBe(false);
    await act(async () => root.render(null));
    expect(document.activeElement).toBe(previous);
  });
  it("说明为空时明确显示空状态", async () => {
    vi.spyOn(changelog, "parseChangelog").mockReturnValue({ thanks: null, versions: [] });
    await show();
    expect(container.textContent).toContain("暂无更新说明");
    expect(container.querySelector("section")).toBeNull();
  });
  it.each([new Error("说明格式错误"), "说明读取异常"])("解析失败时保留可关闭弹窗并显示原因：%s", async (error) => {
    vi.spyOn(changelog, "parseChangelog").mockImplementation(() => { throw error; });
    await show();
    expect(container.querySelector(".notice-warn")?.textContent).toContain(String(error instanceof Error ? error.message : error));
    expect(container.querySelector("section")).toBeNull();
    container.querySelector("button")!.click();
    expect(onClose).toHaveBeenCalledOnce();
  });
});
