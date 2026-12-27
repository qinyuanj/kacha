// @vitest-environment jsdom
import { readFileSync } from "node:fs";
import { act, createElement, StrictMode, useLayoutEffect, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import contributorThanksContract from "../../../contracts/contributor-thanks.json" with { type: "json" };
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
async function show(version = currentVersion, markdown?: string) {
  const props = markdown === undefined ? { currentVersion: version, onClose } : { currentVersion: version, onClose, markdown };
  await act(async () => root.render(createElement(ChangelogDialog, props)));
}
async function showWithPort(port: ReturnType<typeof createFakePort>, markdown: string, version = currentVersion) {
  await act(async () => root.render(createElement(ShellProvider, {
    port,
    children: createElement(ChangelogDialog, { currentVersion: version, onClose, markdown }),
  })));
}
/** 在被动 useEffect 尚未运行的首个同步提交里读取一次 DOM，证明静态致谢首帧直出而非 effect 补写。 */
function FirstCommitObserver({ onFirstCommit, children }: { onFirstCommit: () => void; children: ReactNode }) {
  useLayoutEffect(() => {
    onFirstCommit();
  }, []);
  return children;
}
async function flushPromises() {
  await act(async () => {
    await Promise.resolve();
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
  it("静态基线在前，实时贡献者按序追加，同名（含大小写与空白归一）只保留一次并保留静态展示原名", () => {
    expect(changelog.mergeThanks("林溪画师、Bob、林溪画师、Alice  Art", [
      "bob", "小画师", "ALICE", "林溪画师", "小画师", "Alice Art", "ALICE   ART",
    ])).toBe("林溪画师、Bob、Alice  Art、小画师、ALICE");
  });

  it("合并实时名单时不截断超过 32 字符的静态长名，保留原始分段文本，并忽略清洗后为空的实时条目", () => {
    const longStatic = "静".repeat(40);
    expect(changelog.mergeThanks(` ${longStatic} 、Bob 、`, ["  ", "、", "Cindy"])).toBe(
      ` ${longStatic} 、Bob 、Cindy`,
    );
  });

  it("两边都为空或只有空白分隔符时返回 null，只有实时贡献者时正常拼接", () => {
    expect(changelog.mergeThanks(null, [])).toBeNull();
    expect(changelog.mergeThanks("", ["  ", "、、", "\n"])).toBeNull();
    expect(changelog.mergeThanks(null, ["小画师"])).toBe("小画师");
  });

  it("与 Go 共用 contracts/contributor-thanks.json 的实时清洗、限长与 Unicode White_Space/Cc/Cf/ZWNJ/ZWJ 契约", () => {
    expect(contributorThanksContract.cases.length).toBeGreaterThan(0);
    for (const tc of contributorThanksContract.cases) {
      expect(changelog.cleanThanksName(tc.raw), tc.name).toBe(tc.want);
    }
  });

  it("与 Go 共用 contracts/contributor-thanks.json 的固定版本 Unicode 大小写折叠去重契约（含 Σ/σ/ς、U+0130 与 Unicode 17 U+A7CE）", () => {
    expect(contributorThanksContract.dedup_cases.length).toBeGreaterThan(0);
    for (const tc of contributorThanksContract.dedup_cases) {
      expect(changelog.mergeThanks(null, tc.inputs), tc.name).toBe(tc.want.join("、"));
    }
    expect(changelog.mergeThanks("ΟΔΥΣΣΕΥΣ、\u0130STANBUL、\uA7CEArt", ["οδυσσευς", "οδυσσευσ", "istanbul", "\uA7CFart", "新画师"])).toBe(
      "ΟΔΥΣΣΕΥΣ、\u0130STANBUL、\uA7CEArt、新画师",
    );
    expect(changelog.mergeThanks("ος", ["ΟΣ", "οσ"])).toBe("ος");
  });

  it("静态基线与实时名单共用未限长文本清理做去重与判空，不重写或截断静态原文", () => {
    expect(changelog.mergeThanks("A\u200bB", ["AB"])).toBe("A\u200bB");
    expect(changelog.mergeThanks("\u0085", [])).toBeNull();
    expect(changelog.mergeThanks("\u200b\u0000\ufeff", [])).toBeNull();
    expect(changelog.mergeThanks("\u0085、\u200b", ["  ", "\u200b"])).toBeNull();
    expect(changelog.mergeThanks("\u0085", ["新画师"])).toBe("新画师");
    const staticBaseline = `Alice 、 Bob、${"静".repeat(40)}`;
    expect(changelog.mergeThanks(staticBaseline, [])).toBe(staticBaseline);
    expect(changelog.mergeThanks(staticBaseline, ["  ", "、", "\u200b"])).toBe(staticBaseline);
  });

  it("静态合法分段含边缘标点时，重复实时响应及追加新实时名均不改写原静态文本，且纯标点静态名单判空", () => {
    expect(changelog.mergeThanks("Alice；", ["Alice"])).toBe("Alice；");
    expect(changelog.mergeThanks("Alice；", ["Alice", "Bob"])).toBe("Alice；、Bob");
    expect(changelog.mergeThanks("Alice；、Bob,", ["alice", "Cindy"])).toBe("Alice；、Bob,、Cindy");
    expect(changelog.mergeThanks("Alice；", [])).toBe("Alice；");
    expect(changelog.mergeThanks("；", [])).toBeNull();
    expect(changelog.mergeThanks("；", ["新画师"])).toBe("新画师");
  });

  it("实时昵称保留内部顿号与全角逗号原名：仅含内顿号者加引号区分条目，不含顿号的双引号与反斜杠原样展示", () => {
    // 名单以「、」连接；实时昵称内部原标点不替换、不拆分，仅在含内部「、」时用 JSON 字符串字面量加引号。
    expect(changelog.mergeThanks("静态画师", ["甲、乙", "丙"])).toBe('静态画师、"甲、乙"、丙');
    expect(changelog.mergeThanks(null, ["甲、乙", "甲，乙"])).toBe('"甲、乙"、甲，乙');
    expect(changelog.mergeThanks(null, ["甲，乙", "甲、乙"])).toBe('甲，乙、"甲、乙"');
    expect(changelog.mergeThanks("甲，乙", ["甲、乙"])).toBe('甲，乙、"甲、乙"');
    expect(changelog.mergeThanks("甲，乙", ["甲、乙", "丁"])).toBe('甲，乙、"甲、乙"、丁');
    // 同一含内顿号昵称重复只保留一次；静态分段原样展示，同样拼写（含大小写折叠）仍保持静态优先。
    expect(changelog.mergeThanks(null, ["甲、乙", "甲、乙"])).toBe('"甲、乙"');
    expect(changelog.mergeThanks("甲，乙", ["甲，乙", "甲、乙"])).toBe('甲，乙、"甲、乙"');
    // 含内部「、」的昵称仍经 JSON 转义保护，避免与加引号条目撞名；不含「、」的普通昵称（含 ASCII 双引号或反斜杠）原样展示，不额外引入转义符。
    expect(changelog.mergeThanks(null, ["甲、乙", '"甲、乙"', "甲\\、乙", '甲"乙', "甲\\乙"])).toBe(
      '"甲、乙"、"\\"甲、乙\\""、"甲\\\\、乙"、甲"乙、甲\\乙',
    );
    expect(changelog.mergeThanks(null, ['Sam "Ace"', "A\\B", "甲、乙"])).toBe('Sam "Ace"、A\\B、"甲、乙"');
  });

  it("无可见字形码点与非成形连字不产生致谢条目、不绕过静态排除或去重，同时保留成形 Emoji 与波斯语连字", () => {
    // Spec r16 Major 1：独立变体选择符、连续 VS16、孤立组合标记与不可见填充符清洗后为空或仅剩可见基字。
    expect(changelog.mergeThanks(null, ["\uFE0F"])).toBeNull();
    expect(changelog.mergeThanks(null, ["\uFE0F".repeat(32) + "A"])).toBe("A");
    expect(changelog.mergeThanks(null, ["A\uFE0F", "A\u200D", "A\u200C", "A"])).toBe("A");
    expect(changelog.mergeThanks(null, ["A\u0301", "A"])).toBe("A\u0301、A");
    expect(changelog.mergeThanks(null, ["\u3164\u115F\u1160\uFFA0\u034F", "\u200D".repeat(32) + "A"])).toBe("A");
    // Spec r16 Major 2：尾随/前导/孤立/空白相邻或夹在无成形作用字符之间的连字控制符被移除，候选比较与去重同键。
    expect(changelog.mergeThanks("Alice", ["Alice\u200D"])).toBe("Alice");
    expect(changelog.mergeThanks(null, ["Alice\u200D", "ALICE\u200C", "Ali\u200Dce"])).toBe("Alice");
    expect(changelog.mergeThanks(null, ["Anonymous\u200D", "Anonymous\uFE0F", "Anonymous"])).toBe("Anonymous");
    expect(changelog.mergeThanks(null, ["می\u200C"])).toBe("می");
    expect(changelog.mergeThanks(null, ["ا\u200Cب"])).toBe("اب");
    // 真正成形语境保留：Emoji ZWJ / VS16 / keycap、Indic virama 与波斯语左右连写 ZWNJ 均与无连字写法区分。
    expect(changelog.mergeThanks(null, ["👩\u200D💻", "👩💻"])).toBe("👩\u200D💻、👩💻");
    expect(changelog.mergeThanks(null, ["می\u200Cروم", "میروم"])).toBe("می\u200Cروم、میروم");
    expect(changelog.mergeThanks(null, ["❤", "❤\uFE0F", "❤\uFE0F"])).toBe("❤、❤\uFE0F");
    expect(changelog.mergeThanks(null, ["0\uFE0F\u20E3", "0\uFE0F", "0"])).toBe("0\uFE0F\u20E3、0");
    expect(changelog.mergeThanks(null, ["क्\u200Cष", "क्\u200Dष", "क्\u200Cष"])).toBe("क्\u200Cष、क्\u200Dष");
  });

  it("Spec r16 Minor 3：纯 mergeThanks 对静态重名的去重不依赖实时列表是否为空", () => {
    expect(changelog.mergeThanks("Alice、Alice", [])).toBe("Alice");
    expect(changelog.mergeThanks("Alice、Alice", ["alice"])).toBe("Alice");
    expect(changelog.mergeThanks("Alice、alice、Bob、ALICE", [])).toBe("Alice、Bob");
    expect(changelog.mergeThanks("Alice、Alice", ["  ", "\u200b"])).toBe("Alice");
    expect(changelog.mergeThanks("Alice\u200D、Alice、Bob\uFE0F", [])).toBe("Alice\u200D、Bob\uFE0F");
    expect(changelog.mergeThanks("Alice、Bob", [])).toBe("Alice、Bob");
  });

  it("截断在复合连字或 keycap 序列中间时清除切口悬挂控制符，不留下不可见尾缀", () => {
    const prefix = "A".repeat(30);
    expect(changelog.cleanThanksName(prefix + "👩\u200D💻")).toBe(prefix + "👩");
    expect(changelog.cleanThanksName(prefix + "0\uFE0F\u20E3")).toBe(prefix + "0");
    expect(changelog.cleanThanksName("A".repeat(29) + "👨\u200D👩\u200D👧")).toBe("A".repeat(29) + "👨\u200D👩");
    expect(changelog.cleanThanksName("A".repeat(31) + "\u200D" + "B")).toBe("A".repeat(31) + "B");
  });

  it("固定版本 Unicode 17.0.0 属性表：非成形变体选择符、Hangul 填充符与私用/未分配码点被清理，合法基字与组合字符保留", () => {
    expect(changelog.cleanThanksName("A\u180B\u180D\u{E0100}")).toBe("A");
    expect(changelog.cleanThanksName("A\uE000\u0378B")).toBe("AB");
    expect(changelog.cleanThanksName("e\u0301")).toBe("e\u0301");
    expect(changelog.cleanThanksName("A \u0301 B")).toBe("A B");
    expect(changelog.cleanThanksName("👩🏽\u200D💻")).toBe("👩🏽\u200D💻");
    expect(changelog.cleanThanksName("❤️\u200D🔥")).toBe("❤️\u200D🔥");
    expect(changelog.cleanThanksName("क्\u200C")).toBe("क्");
  });
});

describe("可选桌面壳与实时致谢", () => {
  // 静态致谢夹具使用独立虚构贡献者，不复用产品文档中的正式名单。
  const STATIC_THANKS_NAME = "离线基线画师";
  const STATIC_THANKS_MARKDOWN = `${changelog.THANKS_PREFIX}${STATIC_THANKS_NAME}`;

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

  it("有 ShellProvider 时首帧先显示静态名单，实时贡献者到达后按序合并，连续同来源更新保留结果", async () => {
    const pending = deferred<string[]>();
    const contributors = vi.fn(() => pending.promise);
    const port = createFakePort({ feedbackContributors: contributors });
    let firstCommitThanks: string | null | undefined;
    let callsAtFirstCommit = -1;
    const onFirstCommit = () => {
      firstCommitThanks = container.querySelector(".changelog-thanks")?.textContent ?? null;
      callsAtFirstCommit = contributors.mock.calls.length;
    };
    const renderObserved = async (version = currentVersion) => {
      await act(async () => root.render(createElement(FirstCommitObserver, {
        onFirstCommit,
        children: createElement(ShellProvider, {
          port,
          children: createElement(ChangelogDialog, { currentVersion: version, onClose, markdown: STATIC_THANKS_MARKDOWN }),
        }),
      })));
    };
    await renderObserved();

    expect(callsAtFirstCommit).toBe(0);
    expect(firstCommitThanks).toBe(changelog.THANKS_PREFIX + STATIC_THANKS_NAME);
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + STATIC_THANKS_NAME);
    expect(contributors).toHaveBeenCalledTimes(1);

    pending.resolve(["新画师", "甲、乙", "甲，乙", "ALICE", "小画师"]);
    await flushPromises();
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + STATIC_THANKS_NAME + "、新画师、\"甲、乙\"、甲，乙、ALICE、小画师");

    await renderObserved("dev");
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + STATIC_THANKS_NAME + "、新画师、\"甲、乙\"、甲，乙、ALICE、小画师");
    expect(contributors).toHaveBeenCalledTimes(1);
  });

  it("同一实例更换 markdown 后立即改用新文档静态名单与空名单，不沿用旧文档已返回的实时名单", async () => {
    const firstLive = deferred<string[]>();
    const secondLive = deferred<string[]>();
    const emptyLive = deferred<string[]>();
    const contributors = vi.fn()
      .mockReturnValueOnce(firstLive.promise)
      .mockReturnValueOnce(secondLive.promise)
      .mockReturnValueOnce(emptyLive.promise);
    const port = createFakePort({ feedbackContributors: contributors });

    await showWithPort(port, `${changelog.THANKS_PREFIX}甲画师`);
    firstLive.resolve(["旧实时"]);
    await flushPromises();
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + "甲画师、旧实时");

    await showWithPort(port, `${changelog.THANKS_PREFIX}乙画师`);
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + "乙画师");
    expect(contributors).toHaveBeenCalledTimes(2);

    secondLive.resolve(["新实时"]);
    await flushPromises();
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + "乙画师、新实时");

    await showWithPort(port, "");
    expect(container.querySelector(".changelog-thanks")).toBeNull();
    expect(contributors).toHaveBeenCalledTimes(3);
  });

  it("同一 markdown 下来源端口 A→B→A 且 B 未完成时，不会复活旧 A 的实时名单", async () => {
    const firstA = deferred<string[]>();
    const secondA = deferred<string[]>();
    const pendingB = deferred<string[]>();
    const contributorsA = vi.fn()
      .mockReturnValueOnce(firstA.promise)
      .mockReturnValueOnce(secondA.promise);
    const portA = createFakePort({ feedbackContributors: contributorsA });
    const contributorsB = vi.fn(() => pendingB.promise);
    const portB = createFakePort({ feedbackContributors: contributorsB });

    await showWithPort(portA, STATIC_THANKS_MARKDOWN);
    firstA.resolve(["旧A实时"]);
    await flushPromises();
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + STATIC_THANKS_NAME + "、旧A实时");

    // 切换到 B 且保持 B 的请求未完成（不 resolve 也不 reject）。
    await showWithPort(portB, STATIC_THANKS_MARKDOWN);
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + STATIC_THANKS_NAME);
    expect(contributorsB).toHaveBeenCalledTimes(1);

    // 使用同一 markdown 切回 A：新生命周期待决时必须显示静态名单，不能复活旧 A 结果。
    await showWithPort(portA, STATIC_THANKS_MARKDOWN);
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + STATIC_THANKS_NAME);
    expect(contributorsA).toHaveBeenCalledTimes(2);

    // 本用例只守卫来源生命周期隔离（离线失败回退由独立用例负责）：A 新周期兑现空名单后仍保持静态名单。
    secondA.resolve([]);
    await flushPromises();
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + STATIC_THANKS_NAME);
  });

  it("静态名单为空时默认不渲染致谢栏，实时贡献者到达后渲染", async () => {
    const pending = deferred<string[]>();
    const port = createFakePort({ feedbackContributors: () => pending.promise });
    await showWithPort(port, "");
    expect(container.querySelector(".changelog-thanks")).toBeNull();
    pending.resolve(["小画师", "新画师"]);
    await flushPromises();
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + "小画师、新画师");
  });

  it("实时名单底层请求失败时静默保留静态名单，不显示错误提示", async () => {
    const pending = deferred<string[]>();
    const contributors = vi.fn(() => pending.promise);
    const port = createFakePort({ feedbackContributors: contributors });
    const consoleError = vi.spyOn(console, "error").mockImplementation(() => undefined);
    await showWithPort(port, STATIC_THANKS_MARKDOWN);

    expect(contributors).toHaveBeenCalledTimes(1);
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + STATIC_THANKS_NAME);

    // 底层回调拒绝经 createFakePort 转为 []，与桌面端口失败契约同形；弹窗静默保留静态回退且无错误提示。
    pending.reject(new Error("offline"));
    await flushPromises();

    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + STATIC_THANKS_NAME);
    expect(container.querySelector(".notice-warn")).toBeNull();
    expect(consoleError).not.toHaveBeenCalled();
  });

  it("静态原文清理后为空时，初始帧、实时空数组与请求失败都直接从 doc.thanks 渲染", async () => {
    // 纯 mergeThanks 判空已由上方单测独占守卫；此处验证弹窗在首个提交与无实时条目时原样呈现 doc.thanks。
    const punctuationOnly = "；";
    const markdown = changelog.THANKS_PREFIX + punctuationOnly;

    await show(currentVersion, markdown);
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + punctuationOnly);

    const pending = deferred<string[]>();
    const pendingContributors = vi.fn(() => pending.promise);
    const pendingPort = createFakePort({ feedbackContributors: pendingContributors });
    let firstCommitThanks: string | null | undefined;
    let callsAtFirstCommit = -1;
    await act(async () => root.render(createElement(FirstCommitObserver, {
      onFirstCommit: () => {
        firstCommitThanks = container.querySelector(".changelog-thanks")?.textContent ?? null;
        callsAtFirstCommit = pendingContributors.mock.calls.length;
      },
      children: createElement(ShellProvider, {
        port: pendingPort,
        children: createElement(ChangelogDialog, { currentVersion, onClose, markdown }),
      }),
    })));
    expect(callsAtFirstCommit).toBe(0);
    expect(firstCommitThanks).toBe(changelog.THANKS_PREFIX + punctuationOnly);
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + punctuationOnly);

    pending.resolve([]);
    await flushPromises();
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + punctuationOnly);

    const failing = deferred<string[]>();
    const failingPort = createFakePort({ feedbackContributors: () => failing.promise });
    await showWithPort(failingPort, markdown);
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + punctuationOnly);
    failing.reject(new Error("offline"));
    await flushPromises();
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + punctuationOnly);
    expect(container.querySelector(".notice-warn")).toBeNull();
  });

  it("首帧与实时空数组保留含重名的静态原文，实时同名到达后由纯 mergeThanks 统一去重", async () => {
    const staticWithDuplicate = "Alice、Alice；";
    const markdown = changelog.THANKS_PREFIX + staticWithDuplicate;
    const pending = deferred<string[]>();
    const port = createFakePort({ feedbackContributors: vi.fn(() => pending.promise) });
    await showWithPort(port, markdown);
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + staticWithDuplicate);

    pending.resolve([]);
    await flushPromises();
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + staticWithDuplicate);

    // 纯函数独立成立：静态重名在无实时条目时同样去重；组件仅在首帧/空实时数组时回退原文。
    expect(changelog.mergeThanks(staticWithDuplicate, [])).toBe("Alice");
    const live = deferred<string[]>();
    const livePort = createFakePort({ feedbackContributors: vi.fn(() => live.promise) });
    await showWithPort(livePort, markdown);
    live.resolve(["alice"]);
    await flushPromises();
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + "Alice");
  });

  it("StrictMode 清理后的过期响应不能更新致谢 DOM", async () => {
    const first = deferred<string[]>();
    const second = deferred<string[]>();
    const contributors = vi.fn()
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);
    const port = createFakePort({ feedbackContributors: contributors });
    await act(async () => root.render(createElement(StrictMode, null, createElement(ShellProvider, {
      port, children: createElement(ChangelogDialog, { currentVersion, markdown: STATIC_THANKS_MARKDOWN, onClose }),
    }))));
    expect(contributors).toHaveBeenCalledTimes(2);

    first.resolve(["清理前的旧画师"]);
    await flushPromises();
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + STATIC_THANKS_NAME);

    second.resolve(["新画师"]);
    await flushPromises();
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + STATIC_THANKS_NAME + "、新画师");
  });

  it("无 ShellProvider 时同一实例更换 markdown 直接跟随新文档的静态名单与空名单", async () => {
    await show(currentVersion, `${changelog.THANKS_PREFIX}甲画师`);
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + "甲画师");

    await show(currentVersion, `${changelog.THANKS_PREFIX}乙画师`);
    expect(container.querySelector(".changelog-thanks")?.textContent).toBe(changelog.THANKS_PREFIX + "乙画师");

    await show(currentVersion, "");
    expect(container.querySelector(".changelog-thanks")).toBeNull();
  });
});

describe("更新说明弹窗", () => {
  it("加载产品说明，在滚动区上方常驻显示反馈致谢，标出当前版本与注意事项并定位到当前版本", async () => {
    // 本用例刻意读取实际默认产品文档，不用静态致谢夹具替代或反向约束正式名单。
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
  it("按 currentVersion 过滤可见版本，未发布条目不呈现、版本升级后可见", async () => {
    // 版本比较边界矩阵由 core/changelog.test.ts 独占守卫；此处仅验证弹窗将 currentVersion 接入过滤呈现。
    const controlled = [
      "# 2.0.0",
      `## ${changelog.GROUP_TITLES[0]}`,
      "- 未来条目-FUTURE-9C1E",
      "# 1.0.0",
      `## ${changelog.GROUP_TITLES[1]}`,
      "- 当前条目-CURRENT-4A2B",
    ].join("\n");
    // 首次传入未收录且位于两版本之间的合法版本，确保弹窗走版本号区间过滤而非仅在精确命中时生效。
    await show("1.5.0", controlled);
    expect(container.textContent).toContain("当前条目-CURRENT-4A2B");
    expect(container.textContent).not.toContain("未来条目-FUTURE-9C1E");

    await show("2.0.0", controlled);
    expect(container.textContent).toContain("未来条目-FUTURE-9C1E");
    expect(container.textContent).toContain("当前条目-CURRENT-4A2B");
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
  it("Shift+Tab 反向退到正文，Tab 从尾部回绕到关闭按钮，非 Tab 键不拦截且卸载后归还焦点", async () => {
    await show();
    expect(press("Tab", { shiftKey: true }).defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(container.querySelector(".changelog-releases"));
    expect(press("Tab").defaultPrevented).toBe(true);
    expect(document.activeElement).toBe(container.querySelector("button"));
    expect(press("ArrowDown").defaultPrevented).toBe(false);
    await act(async () => root.render(null));
    expect(document.activeElement).toBe(previous);
  });
  it("说明为空时明确显示空状态", async () => {
    await show(currentVersion, "");
    expect(container.textContent).toContain("暂无更新说明");
    expect(container.querySelector("section")).toBeNull();
  });
  it("解析失败时保留可关闭弹窗并显示原因", async () => {
    const invalidLine = "这不是更新说明标题-LEAK-7F3A";
    await show(currentVersion, invalidLine);
    const notice = container.querySelector(".notice-warn");
    expect(notice?.textContent).toContain(invalidLine);
    expect(container.querySelector("section")).toBeNull();
    container.querySelector("button")!.click();
    expect(onClose).toHaveBeenCalledOnce();

    vi.spyOn(changelog, "parseChangelog").mockImplementationOnce(() => { throw "说明读取异常"; });
    await show(currentVersion, ["# 1.0.0", `## ${changelog.GROUP_TITLES[0]}`, "- 条目"].join("\n"));
    expect(container.querySelector(".notice-warn")?.textContent).toContain("说明读取异常");
  });
});
