// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FeedbackAuthPort, FeedbackAuthStart, FeedbackAuthStatus } from "./ports";
import { useFeedbackAuth, type FeedbackAuthView } from "./useFeedbackAuth";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { vi.useRealTimers(); await act(async () => root.unmount()); container.remove(); });

function mount(port: FeedbackAuthPort) {
  let latest!: FeedbackAuthView;
  function Probe() { latest = useFeedbackAuth(port); return null; }
  return {
    render: async () => { await act(async () => root.render(createElement(Probe))); },
    flush: async () => { await act(async () => { await new Promise<void>((r) => setTimeout(r, 0)); }); },
    view: () => latest,
  };
}

describe("useFeedbackAuth 窄端口授权状态、轮询与重置", () => {
  it("初始读取失败回落到需要授权提示", async () => {
    const port: FeedbackAuthPort = {
      authStatus: vi.fn(async () => { throw new Error("status down"); }),
      authStart: vi.fn(async () => ({ ok: true, url: "", message: "" })),
      authReset: vi.fn(async () => undefined),
    };
    const h = mount(port);
    await h.render();
    await h.flush();
    expect(h.view().auth.authorized).toBe(false);
    expect(h.view().auth.message).toContain("授权");
  });

  it("pending 期间每秒轮询授权状态、吞掉瞬时异常，授权成功后停止轮询", async () => {
    vi.useFakeTimers();
    let statusCalls = 0;
    let rejectNext = false;
    let authorizedNow = false;
    const port: FeedbackAuthPort = {
      authStatus: vi.fn(async (): Promise<FeedbackAuthStatus> => {
        statusCalls += 1;
        if (rejectNext) throw new Error("poll transient");
        return { authorized: authorizedNow, pending: !authorizedNow, message: authorizedNow ? "已授权" : "等待中" };
      }),
      authStart: vi.fn(async () => ({ ok: true, url: "http://oauth", message: "go" })),
      authReset: vi.fn(async () => undefined),
    };
    const h = mount(port);
    await h.render();
    expect(h.view().auth.pending).toBe(true);
    const initialCalls = statusCalls;
    rejectNext = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(statusCalls).toBeGreaterThan(initialCalls);
    expect(h.view().auth.pending).toBe(true);
    expect(h.view().auth.authorized).toBe(false);
    rejectNext = false;
    authorizedNow = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(h.view().auth.authorized).toBe(true);
    expect(h.view().auth.pending).toBe(false);
    const afterAuth = statusCalls;
    await act(async () => { await vi.advanceTimersByTimeAsync(3000); });
    expect(statusCalls).toBe(afterAuth);
  });

  it("start 覆盖成功进入 pending、返回非 ok（含空消息默认文案）与 Promise 拒绝", async () => {
    let started = false;
    const authStart = vi.fn(async (): Promise<FeedbackAuthStart> => { started = true; return { ok: true, url: "http://oauth", message: "已打开" }; });
    const port: FeedbackAuthPort = {
      authStatus: vi.fn(async () => ({ authorized: false, pending: started, message: started ? "等待中" : "" })),
      authStart,
      authReset: vi.fn(async () => undefined),
    };
    const h = mount(port);
    await h.render();
    await h.flush();
    expect(h.view().auth.authorized).toBe(false);
    await act(async () => { h.view().start(); });
    expect(h.view().auth.pending).toBe(true);
    expect(h.view().url).toBe("http://oauth");
    expect(h.view().busy).toBe(false);

    started = false;
    authStart.mockResolvedValueOnce({ ok: false, url: "", message: "浏览器未打开" });
    await act(async () => { h.view().start(); });
    expect(h.view().message).toBe("浏览器未打开");
    authStart.mockResolvedValueOnce({ ok: false, url: "", message: "" });
    await act(async () => { h.view().start(); });
    expect(h.view().message).toBe("Gitea 授权失败，请重试");
    authStart.mockRejectedValueOnce(new Error("start crash"));
    await act(async () => { h.view().start(); });
    expect(h.view().message).toBe("Gitea 授权失败，请重试");
    expect(h.view().busy).toBe(false);
  });

  it("restart 先重置授权再发起新授权，reset 拒绝时给出失败文案", async () => {
    const calls: string[] = [];
    let pendingNow = false;
    const reset = vi.fn(async () => { calls.push("reset"); pendingNow = false; });
    const start = vi.fn(async () => { calls.push("start"); pendingNow = true; return { ok: true, url: "http://reauth", message: "重新授权中" }; });
    const port: FeedbackAuthPort = {
      authStatus: vi.fn(async () => ({ authorized: false, pending: pendingNow, message: pendingNow ? "正在授权" : "" })),
      authStart: start,
      authReset: reset,
    };
    const h = mount(port);
    await h.render();
    await h.flush();
    await act(async () => { h.view().restart(); });
    expect(calls).toEqual(["reset", "start"]);
    expect(h.view().url).toBe("http://reauth");
    expect(h.view().auth.pending).toBe(true);

    reset.mockRejectedValueOnce(new Error("reset fail"));
    await act(async () => { h.view().restart(); });
    expect(h.view().message).toBe("Gitea 授权失败，请重试");
    expect(h.view().busy).toBe(false);
  });
});
