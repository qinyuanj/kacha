// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { UsageProvider, useUsageView } from "./context";
import { UsageLimitBar } from "./UsageLimitBar";
import { UsageSection } from "./UsageSection";
import { useUsageLimit } from "./useUsageLimit";
import type { Usage } from "./ports";
import { createFakeUsagePort, type UsagePortHarness } from "./testing/fakeUsagePort";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

const usageOf = (patch: Partial<Usage> = {}): Usage => ({
  total_bytes: 2048, boards_bytes: 1024, meta_bytes: 256, last_access: 1700000000,
  by_date: [{ date: "2026-01-01", bytes: 1024 }], unreferenced: [{ dir: "2026-01-01/t1", bytes: 1024, last_write: 1 }],
  unreadable_board: null, limit_bytes: 4096, limit_level: "warn", ...patch,
});

function renderWithUsage(fake: UsagePortHarness, element: ReturnType<typeof createElement>, enabled = true) {
  return act(async () => root.render(createElement(UsageProvider, { host: fake.port, enabled, children: element })));
}

async function remount() {
  await act(async () => root.unmount());
  root = createRoot(container);
}

describe("存储用量与回收区切片界面", () => {
  it("面板读取用量、上限档位、不可读画板阻断清理、确认清理后自动复查并展示回收区", async () => {
    const fake = createFakeUsagePort({
      usage: usageOf({ unreadable_board: "坏画板" }),
      recycle: [
        { id: "r1", dir: "2026-01-01/t1", bytes: 1024, cleaned_at: 1700000000, location: "/rec/r1", expired: false },
        { id: "r2", dir: "2026-01-01/t2", bytes: 512, cleaned_at: 1600000000, location: "/rec/r2", expired: true },
      ],
    });
    await renderWithUsage(fake, createElement(UsageSection));
    await vi.waitFor(() => expect(container.querySelector("[data-testid=usage-total]")?.textContent).toContain("2.0 KiB"));
    expect(container.textContent).toContain("画板读不懂（坏画板）");
    const cleanBtn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("清理未引用")) as HTMLButtonElement;
    expect(cleanBtn.disabled).toBe(true);
    await vi.waitFor(() => expect(container.querySelectorAll("[data-testid=recycle-entry]")).toHaveLength(2));
    expect(container.textContent).toContain("已期满");
    const restoreButtons = [...container.querySelectorAll("[data-testid=recycle-restore]")] as HTMLButtonElement[];
    expect(restoreButtons[1].disabled).toBe(true);
    const usageBefore = fake.calls().usage;
    await act(async () => restoreButtons[0].click());
    await vi.waitFor(() => expect(fake.calls().restore).toBe(1));
    expect(fake.calls().usage).toBeGreaterThan(usageBefore);
    await vi.waitFor(() => expect(container.querySelectorAll("[data-testid=recycle-entry]")).toHaveLength(1));
    await act(async () => (container.querySelector("[data-testid=recycle-purge]") as HTMLButtonElement).click());
    await vi.waitFor(() => expect(fake.calls().purge).toBe(1));
    expect(container.querySelector("[data-testid=recycle-empty]")).not.toBeNull();

    fake.setUsage({ unreadable_board: null });
    await remount();
    await renderWithUsage(fake, createElement(UsageSection));
    await vi.waitFor(() => expect(container.querySelector("[data-testid=usage-total]")?.textContent).toContain("2.0 KiB"));
    const enabledClean = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("清理未引用")) as HTMLButtonElement;
    expect(enabledClean.disabled).toBe(false);
    await act(async () => enabledClean.click());
    const confirmBtn = container.querySelector(".modal button.primary, .modal button.danger") as HTMLButtonElement;
    await act(async () => confirmBtn.click());
    await vi.waitFor(() => expect(fake.calls().cleanup).toBe(1));
    expect(fake.cleanupDirs()).toEqual(["2026-01-01/t1"]);
    expect(container.textContent).toContain("1 个任务目录移入回收区");
  });

  it("保存容量提醒阈值写回端口并自动复查", async () => {
    const fake = createFakeUsagePort({ usage: usageOf({ limit_bytes: 1024 * 1024 }) });
    await renderWithUsage(fake, createElement(UsageSection));
    await vi.waitFor(() => expect(container.querySelector("[data-testid=usage-limit-input]")).not.toBeNull());
    const input = container.querySelector("[data-testid=usage-limit-input]") as HTMLInputElement;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, "10");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const usageBefore = fake.calls().usage;
    await act(async () => (container.querySelector("[data-testid=usage-limit-save]") as HTMLButtonElement).click());
    await vi.waitFor(() => expect(fake.calls().setLimit).toBe(1));
    expect(fake.limitValues()).toEqual([10 * 1024 * 1024]);
    await vi.waitFor(() => expect(fake.calls().usage).toBeGreaterThan(usageBefore));
  });

  it("顶栏横幅自包含读取提醒、可关闭忽略，窄触发器可刷新用量并升级到 alert", async () => {
    const fake = createFakeUsagePort({ usage: usageOf({ limit_level: "warn" }) });
    const onManage = vi.fn();
    function Probe() {
      const usage = useUsageView();
      const { notice } = useUsageLimit(true);
      return createElement("div", null,
        createElement("div", { "data-testid": "probe-notice" }, notice?.level ?? "none"),
        createElement("button", { "data-testid": "refresh-trigger", onClick: usage.trigger.refresh }, "refresh"));
    }
    await renderWithUsage(fake, createElement("div", null, createElement(UsageLimitBar, { onManage }), createElement(Probe)));
    await vi.waitFor(() => expect(container.querySelector(".usage-limit-notice")?.textContent).toContain("用量接近上限"));
    expect(container.querySelector("[data-testid=probe-notice]")?.textContent).toBe("warn");
    await act(async () => (container.querySelector(".usage-limit-notice button") as HTMLButtonElement).click());
    expect(onManage).toHaveBeenCalled();
    await act(async () => (container.querySelector(".usage-limit-notice .link") as HTMLButtonElement).click());
    expect(container.querySelector(".usage-limit-notice")).toBeNull();
    fake.setUsage({ limit_level: "alert" });
    const before = fake.calls().usage;
    await act(async () => (container.querySelector("[data-testid=refresh-trigger]") as HTMLButtonElement).click());
    await vi.waitFor(() => expect(fake.calls().usage).toBeGreaterThan(before));
    await vi.waitFor(() => expect(container.querySelector(".usage-limit-notice")?.textContent).toContain("用量已满"));
    expect(container.querySelector("[data-testid=probe-notice]")?.textContent).toBe("alert");
  });

  it("同一 Provider 内关闭并重开设置会重新读取回收区到期状态", async () => {
    const recycle = [
      { id: "r1", dir: "t1", bytes: 10, cleaned_at: 1, location: "/rec/r1", expired: false },
    ];
    const fake = createFakeUsagePort({ usage: usageOf(), recycle });
    await renderWithUsage(fake, createElement(UsageSection));
    await vi.waitFor(() => expect(container.querySelectorAll("[data-testid=recycle-entry]")).toHaveLength(1));
    expect(container.textContent).toContain("保留中");
    expect((container.querySelector("[data-testid=recycle-purge]") as HTMLButtonElement).disabled).toBe(true);
    const recycleCalls = fake.calls().recycle;
    await act(async () => {
      root.render(createElement(UsageProvider, { host: fake.port, enabled: true, children: null }));
    });
    fake.setRecycle([{ ...recycle[0], expired: true }]);
    await act(async () => {
      root.render(createElement(UsageProvider, { host: fake.port, enabled: true, children: createElement(UsageSection) }));
    });
    await vi.waitFor(() => expect(container.textContent).toContain("已期满"));
    expect(container.textContent).not.toContain("保留中");
    expect(fake.calls().recycle).toBeGreaterThan(recycleCalls);
    expect((container.querySelector("[data-testid=recycle-purge]") as HTMLButtonElement).disabled).toBe(false);
  });
});
