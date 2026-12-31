// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FeedbackListOutcome, FeedbackReceiptsPort, FeedbackSummary } from "./ports";
import { useFeedbackReceipts, type FeedbackReceiptsControl } from "./useFeedbackReceipts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
let unmounted = false;
beforeEach(() => { unmounted = false; container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { vi.useRealTimers(); if (!unmounted) await act(async () => root.unmount()); container.remove(); });

function itemOf(patch: Partial<FeedbackSummary> = {}): FeedbackSummary {
  return {
    number: 17, title: "画板打开失败", status: "promoted", status_label: "已转入研发", comments: 1,
    updated_at: "2026-12-30T07:50:00Z", created_at: "2026-12-29T01:00:00Z",
    html_url: "https://gitea.test/kacha-feedback/issues/17", unread: true, ...patch,
  };
}

function listOf(patch: Partial<FeedbackListOutcome> = {}): FeedbackListOutcome {
  const items = patch.items ?? [itemOf()];
  return {
    ok: true, kind: "ok", message: "", identity_ready: true, from_cache: false, degraded: false,
    unread_count: items.filter((i) => i.unread).length, needs_info_count: 0, ...patch, items,
  };
}

function mountHook(port: FeedbackReceiptsPort, options: { enabled: boolean; auto?: boolean }) {
  let latest!: FeedbackReceiptsControl;
  function Probe() { latest = useFeedbackReceipts(port, options); return null; }
  return {
    render: async () => { await act(async () => root.render(createElement(Probe))); },
    view: () => latest,
    unmount: async () => { await act(async () => root.unmount()); unmounted = true; },
  };
}

describe("useFeedbackReceipts 窄端口回执状态与竞态恢复", () => {
  it("clear 递增代次并丢弃在途与排队中的旧请求结果", async () => {
    let release!: (value: FeedbackListOutcome) => void;
    const pending = new Promise<FeedbackListOutcome>((resolve) => { release = resolve; });
    const port: FeedbackReceiptsPort = {
      listMine: vi.fn(() => pending),
      markRead: vi.fn(async () => undefined),
    };
    const h = mountHook(port, { enabled: true, auto: false });
    await h.render();
    let first!: Promise<void>;
    let second!: Promise<void>;
    await act(async () => {
      first = h.view().refresh(true);
      second = h.view().refresh(true);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(port.listMine).toHaveBeenCalledTimes(1);
    await act(async () => { h.view().clear(); });
    await act(async () => { release(listOf()); await Promise.all([first, second]); });
    expect(h.view().list).toBeNull();
    expect(h.view().unreadCount).toBe(0);
    expect(port.listMine).toHaveBeenCalledTimes(1);
  });

  it("enabled=false 时不发起回执请求；首次 listMine 抛错返回 EMPTY_LIST", async () => {
    const offList = vi.fn(async () => listOf());
    const off = mountHook({ listMine: offList, markRead: vi.fn(async () => undefined) }, { enabled: false, auto: true });
    await off.render();
    await act(async () => { await off.view().refresh(true); });
    expect(offList).not.toHaveBeenCalled();
    expect(off.view().list).toBeNull();

    const fail = vi.fn(async () => { throw new Error("offline"); });
    const on = mountHook({ listMine: fail, markRead: vi.fn(async () => undefined) }, { enabled: true, auto: false });
    await on.render();
    await act(async () => { await on.view().refresh(true); });
    expect(on.view().list).toMatchObject({ ok: false, kind: "unreachable", degraded: true, items: [] });
    expect(on.view().refreshing).toBe(false);
  });

  it("已有列表遇到抛错或空失败时保留原条目与身份，no_identity 不保留", async () => {
    let mode: "ok" | "throw" | "emptyFail" | "noIdentity" | "cachedFail" = "ok";
    const port: FeedbackReceiptsPort = {
      listMine: vi.fn(async () => {
        if (mode === "throw") throw new Error("net");
        if (mode === "emptyFail") return listOf({ ok: false, kind: "unreachable", items: [], unread_count: 0, message: "断了" });
        if (mode === "noIdentity") return listOf({ ok: false, kind: "no_identity", items: [], unread_count: 0, identity_ready: false });
        if (mode === "cachedFail") return listOf({ ok: false, kind: "unreachable", items: [itemOf({ number: 99 })], message: "缓存降级" });
        return listOf();
      }),
      markRead: vi.fn(async () => undefined),
    };
    const h = mountHook(port, { enabled: true, auto: false });
    await h.render();
    await act(async () => { await h.view().refresh(false); });
    expect(h.view().unreadCount).toBe(1);
    mode = "throw";
    await act(async () => { await h.view().refresh(true); });
    expect(h.view().list?.items).toHaveLength(1);
    expect(h.view().list?.degraded).toBe(true);
    mode = "emptyFail";
    await act(async () => { await h.view().refresh(true); });
    expect(h.view().list?.message).toBe("断了");
    expect(h.view().list?.items[0].number).toBe(17);
    mode = "cachedFail";
    await act(async () => { await h.view().refresh(true); });
    expect(h.view().list?.items[0].number).toBe(99);
    // no_identity 先由 clear 清空再加载
    await act(async () => { h.view().clear(); });
    mode = "noIdentity";
    await act(async () => { await h.view().refresh(true); });
    expect(h.view().list?.kind).toBe("no_identity");
    // 上一次为 no_identity 时再返回空失败，不触发 hasPreviousItems 保留分支
    mode = "emptyFail";
    await act(async () => { await h.view().refresh(true); });
    expect(h.view().list?.kind).toBe("unreachable");
    // normalizeList 对非数组 items 兜底为空数组
    const weird = mountHook({ listMine: vi.fn(async () => ({ ...listOf(), items: undefined as never })), markRead: vi.fn(async () => undefined) }, { enabled: true, auto: false });
    await weird.render();
    await act(async () => { await weird.view().refresh(true); });
    expect(weird.view().list?.items).toEqual([]);
  });

  it("activate 首次静默拉取且重复激活不重复请求，markRead 处理未知状态与无列表初始态", async () => {
    const port: FeedbackReceiptsPort = {
      listMine: vi.fn(async () => listOf({ items: [itemOf({ status: "unknown_code" })] })),
      markRead: vi.fn(async () => undefined),
    };
    const h = mountHook(port, { enabled: true, auto: false });
    await h.render();
    // 列表尚为 null 时 markRead：setList 收到 null 原样返回
    await act(async () => { await h.view().markRead(itemOf({ status: "unknown_code" }), 5); });
    expect(port.markRead).toHaveBeenCalledWith(expect.objectContaining({ last_comment_id: 5, status: "queued" }));
    expect(h.view().list).toBeNull();

    await act(async () => { h.view().activate(); await new Promise<void>((r) => setTimeout(r, 0)); });
    expect(h.view().list?.items).toHaveLength(1);
    expect(port.listMine).toHaveBeenCalledTimes(1);
    await act(async () => { h.view().activate(); await new Promise<void>((r) => setTimeout(r, 0)); });
    expect(port.listMine).toHaveBeenCalledTimes(1);

    // markRead 期间 clear 导致代次变化时不覆盖已清空列表
    let releaseRead!: () => void;
    (port.markRead as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<void>((r) => { releaseRead = r; }));
    let pendingRead!: Promise<void>;
    await act(async () => { pendingRead = h.view().markRead(itemOf(), 9); });
    await act(async () => { h.view().clear(); releaseRead(); await pendingRead; });
    expect(h.view().list).toBeNull();
  });

  it("markAllRead 在无列表时不调用端口；逐条持久化跳过已读项并在 clear 后中止后续写入", async () => {
    const markRead = vi.fn(async () => undefined);
    const port: FeedbackReceiptsPort = { listMine: vi.fn(async () => listOf()), markRead };
    const h = mountHook(port, { enabled: true, auto: false });
    await h.render();
    await act(async () => { await h.view().markAllRead(); });
    expect(markRead).not.toHaveBeenCalled();

    const items = [
      itemOf({ number: 17, unread: true }),
      itemOf({ number: 18, unread: false }),
      itemOf({ number: 19, unread: true, status: "needs_info" }),
    ];
    port.listMine = vi.fn(async () => listOf({ items }));
    await act(async () => { await h.view().refresh(true); });
    await act(async () => { await h.view().markAllRead(); });
    expect(markRead).toHaveBeenCalledTimes(2);
    expect(h.view().unreadCount).toBe(0);
    expect(h.view().needsInfoCount).toBe(0);

    // 全部已读后 markAllRead 的 unread 过滤为空
    await act(async () => { await h.view().markAllRead(); });
    expect(markRead).toHaveBeenCalledTimes(2);

    // 中途 clear：第一条 markRead 触发 clear，循环在第二次迭代前中止
    await act(async () => { await h.view().refresh(true); });
    markRead.mockImplementationOnce(async () => { h.view().clear(); });
    await act(async () => { await h.view().markAllRead(); });
    expect(markRead).toHaveBeenCalledTimes(3);
    expect(h.view().list).toBeNull();
  });

  it("自动轮询：5s 首查、10min 活跃轮询、切回可见性冷却期判断与卸载清理", async () => {
    vi.useFakeTimers();
    let listMineCalls = 0;
    const port: FeedbackReceiptsPort = {
      listMine: vi.fn(async () => { listMineCalls += 1; return listOf(); }),
      markRead: vi.fn(async () => undefined),
    };
    const h = mountHook(port, { enabled: true, auto: true });
    await h.render();
    expect(listMineCalls).toBe(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(listMineCalls).toBe(1);
    // activeRef 为 true：10 分钟间隔触发静默刷新
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60 * 1000); });
    expect(listMineCalls).toBe(2);

    // visibilitychange：hidden 不刷新；冷却期内不刷新；超过 2 分钟冷却才刷新
    let visibility: DocumentVisibilityState = "hidden";
    const spy = vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await Promise.resolve(); });
    expect(listMineCalls).toBe(2);
    visibility = "visible";
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await Promise.resolve(); });
    expect(listMineCalls).toBe(2);
    await act(async () => { await vi.advanceTimersByTimeAsync(2 * 60 * 1000 + 1000); });
    await act(async () => { document.dispatchEvent(new Event("visibilitychange")); await Promise.resolve(); });
    expect(listMineCalls).toBe(3);
    spy.mockRestore();
  });

  it("非活跃回执（identity_ready=false）不触发 10min 定时轮询，卸载后丢弃迟到响应", async () => {
    vi.useFakeTimers();
    const port: FeedbackReceiptsPort = {
      listMine: vi.fn(async () => listOf({ identity_ready: false })),
      markRead: vi.fn(async () => undefined),
    };
    const h = mountHook(port, { enabled: true, auto: true });
    await h.render();
    await act(async () => { await vi.advanceTimersByTimeAsync(5000); });
    expect(port.listMine).toHaveBeenCalledTimes(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(10 * 60 * 1000); });
    expect(port.listMine).toHaveBeenCalledTimes(1);

    // 在途请求卸载后返回不更新状态（覆盖 aliveRef=false 分支）
    let release!: (v: FeedbackListOutcome) => void;
    (port.listMine as ReturnType<typeof vi.fn>).mockImplementationOnce(() => new Promise<FeedbackListOutcome>((r) => { release = r; }));
    let inFlight!: Promise<void>;
    await act(async () => { inFlight = h.view().refresh(true); });
    await h.unmount();
    await act(async () => { release(listOf()); await inFlight; });
    container.appendChild(document.createElement("div"));
  });
});
