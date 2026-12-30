// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FeedbackListOutcome, ShellPort } from "../shell/port";
import { createFakePort } from "../shell/testing/fakePort";
import { ShellProvider } from "./shell";
import { useFeedbackReceipts, type FeedbackReceiptsControl } from "./useFeedbackReceipts";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

function Harness({ port, onControl }: { port: ShellPort; onControl(control: FeedbackReceiptsControl): void }) {
  const control = useFeedbackReceipts(port, { auto: false });
  onControl(control);
  return null;
}

const FLUSH_LIST: FeedbackListOutcome = {
  ok: true, kind: "ok", message: "", identity_ready: true, from_cache: false, degraded: false,
  items: [{
    number: 17, title: "画板打开失败", status: "promoted", status_label: "已转入研发", comments: 1,
    updated_at: "2026-12-30T07:50:00Z", created_at: "2026-12-29T01:00:00Z",
    html_url: "https://gitea.test/kacha-feedback/issues/17", unread: true,
  }],
  unread_count: 1, needs_info_count: 0,
};

describe("useFeedbackReceipts", () => {
  it("clear 递增代次并丢弃在途与排队中的旧请求结果", async () => {
    let release!: (value: FeedbackListOutcome) => void;
    const pending = new Promise<FeedbackListOutcome>((resolve) => { release = resolve; });
    const port = createFakePort({ feedbackList: () => pending });
    let control!: FeedbackReceiptsControl;
    await act(async () => {
      root.render(createElement(ShellProvider, { port, children: createElement(Harness, { port, onControl: (next: FeedbackReceiptsControl) => { control = next; } }) }));
    });
    let first!: Promise<void>;
    let second!: Promise<void>;
    await act(async () => {
      first = control.refresh(true);
      second = control.refresh(true);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    });
    expect(port.calls.feedbackList).toHaveLength(1);
    await act(async () => { control.clear(); });
    await act(async () => {
      release(FLUSH_LIST);
      await Promise.all([first, second]);
    });
    expect(control.list).toBeNull();
    expect(control.unreadCount).toBe(0);
    expect(port.calls.feedbackList).toHaveLength(1);
  });

  it("反馈特性关闭时不发起回执请求", async () => {
    const port = createFakePort({ feedbackDisabled: true });
    let control!: FeedbackReceiptsControl;
    await act(async () => {
      root.render(createElement(ShellProvider, { port, children: createElement(Harness, { port, onControl: (next: FeedbackReceiptsControl) => { control = next; } }) }));
    });
    await act(async () => { await control.refresh(true); });
    expect(port.calls.feedbackList).toHaveLength(0);
    expect(control.list).toBeNull();
  });
});
