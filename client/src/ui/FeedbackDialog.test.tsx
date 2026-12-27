// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import redactionFixture from "../../../contracts/redaction-samples.json" with { type: "json" };
import { createFakePort, type FakePort } from "../shell/testing/fakePort";
import { FeedbackDialog, feedbackBoardName, formatSystemLabel } from "./FeedbackDialog";
import { ShellProvider } from "./shell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

const show = (port: FakePort, onClose = vi.fn()) =>
  act(async () => root.render(createElement(ShellProvider, { port, children: createElement(FeedbackDialog, { version: "1.8.6", build: "1.8.6", boardName: "C:/a/角色.ugcboard.json", onClose }) })));

const setField = async (selector: string, val: string) => {
  const el = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, val);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const clickBtn = async (text: string) => {
  const btn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text))!;
  await act(async () => btn.click());
};

describe("FeedbackDialog 授权、附件、脱敏、预览、发送与重试", () => {
  it("辅助函数格式化", () => {
    expect(feedbackBoardName("C:\\a\\角色.ugcboard.json")).toBe("角色");
    expect(formatSystemLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("Windows");
    expect(formatSystemLabel("Macintosh; Intel Mac OS X")).toBe("macOS");
    expect(formatSystemLabel("X11; Linux x86_64")).toBe("Linux");
    expect(formatSystemLabel("OtherOS")).toBe("桌面系统");
  });

  it("混合样本在标题、正文预览与最终提交中保留引用并遮蔽敏感内容", async () => {
    const titleSample = redactionFixture.samples.find((sample) => sample.name === "无协议头引用、标点后绝对路径与凭据共存");
    const bodySample = redactionFixture.samples.find((sample) => sample.name === "无协议头引用旁的本地路径与凭据仍隐藏");
    expect(titleSample).toBeDefined();
    expect(bodySample).toBeDefined();
    expect(titleSample!.hidden.length).toBeGreaterThan(0);
    expect(bodySample!.hidden.length).toBeGreaterThan(0);
    expect(titleSample!.ts).not.toBe(titleSample!.text);
    expect(bodySample!.ts).not.toBe(bodySample!.text);
    const port = createFakePort();
    await show(port);
    await setField("input", titleSample!.text);
    await setField("textarea", bodySample!.text);
    await clickBtn("预览");
    const summary = container.querySelector<HTMLElement>(".feedback-summary")!;
    expect(summary).not.toBeNull();
    expect(summary.textContent).toContain(`标题：${titleSample!.ts}`);
    expect(summary.textContent).toContain(`正文：${bodySample!.ts}`);
    for (const secret of [...titleSample!.hidden, ...bodySample!.hidden]) {
      expect(summary.textContent).not.toContain(secret);
    }
    await clickBtn("确认发送");
    expect(port.calls.feedback).toHaveLength(1);
    expect(port.calls.feedback[0].title).toBe(titleSample!.ts);
    expect(port.calls.feedback[0].body).toBe(bodySample!.ts);
    for (const secret of [...titleSample!.hidden, ...bodySample!.hidden]) {
      expect(port.calls.feedback[0].title).not.toContain(secret);
      expect(port.calls.feedback[0].body).not.toContain(secret);
    }
  });

  it("截图、诊断包、预览、发送成功、失败重试与一键复制", async () => {
    const shot = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
    const badFile = new File(["txt"], "a.txt", { type: "text/plain" });
    const port = createFakePort({
      pickImages: [[badFile], [shot]],
      feedbackOutcome: { ok: false, kind: "unreachable", message: "网络不可达" },
    });
    const onClose = vi.fn();
    await show(port, onClose);

    await setField("textarea", "问题 Bearer sk-secret-123456");
    // 非图片报错，再选合法截图，再移除与粘贴
    await clickBtn("选择截图");
    expect(container.textContent).toContain("PNG");
    await clickBtn("选择截图");
    expect(container.textContent).toContain("shot.png");

    // 粘贴截图
    const modal = container.querySelector(".modal")!;
    await act(async () => {
      const ev = new Event("paste", { bubbles: true }) as unknown as { clipboardData: { files: File[] } };
      ev.clipboardData = { files: [shot] };
      modal.dispatchEvent(ev as unknown as Event);
    });
    await clickBtn("移除");

    // 附带诊断包（先成功再失败）
    await clickBtn("附带脱敏诊断包");
    expect(container.textContent).toContain("取消附带");

    // 预览 → 发送失败 → 复制 → 重试成功
    await clickBtn("预览");
    expect(container.textContent).toContain("<已隐藏>");
    await clickBtn("确认发送");
    expect(container.textContent).toContain("不可达");
    await clickBtn("复制内容");
    expect(port.calls.copyText[0]).not.toContain("sk-secret");

    port.feedback.send = async () => ({ ok: true, kind: "ok", message: "已提交 #9", number: 9, url: "http://gitea/9" });
    await clickBtn("重试");
    expect(container.textContent).toContain("#9");
    await clickBtn("返回修改").catch(() => undefined);

    // 诊断包生成失败提示（重新挂载回到表单）
    const failPort = createFakePort({ diagnosticsPackOutcome: { kind: "failed", message: "采集失败" } });
    await act(async () => root.render(createElement(ShellProvider, { key: "fail", port: failPort, children: createElement(FeedbackDialog, { key: "fail", version: "1.8.6", build: "1.8.6", boardName: "b", onClose }) })));
    await clickBtn("附带脱敏诊断包");
    expect(container.textContent).toContain("采集失败");
  });

  it("未授权态展示一键授权按钮、授权失败提示与链接", async () => {
    const port = createFakePort({
      feedbackAuthStatus: { authorized: false, pending: false, message: "" },
      feedbackAuthStart: { ok: true, url: "http://gitea/oauth", message: "无法打开浏览器" },
    });
    await show(port);
    await clickBtn("一键授权 Gitea");
    expect(port.calls.feedbackAuthStart).toBe(1);
    expect(container.querySelector('a[href="http://gitea/oauth"]')).not.toBeNull();
  });

  it("已授权时提交者显示 Gitea 自定义名称与 ID，不再匿名或手填称呼", async () => {
    const port = createFakePort({
      feedbackAuthStatus: { authorized: true, pending: false, message: "已完成 Gitea 授权", user_id: 7, user_name: "小画师" },
      feedbackOutcome: { ok: false, kind: "unreachable", message: "网络不可达" },
    });
    await show(port);
    expect(container.textContent).toContain("将以 小画师（ID: 7）的身份提交反馈。");
    expect(container.textContent).not.toContain("默认匿名");

    await setField("textarea", "界面显示身份");
    await clickBtn("预览");
    expect(container.textContent).toContain("提交者：小画师（ID: 7）");
    expect(container.textContent).not.toContain("匿名");

    await clickBtn("确认发送");
    expect("contact" in port.calls.feedback[0]).toBe(false);
    await clickBtn("复制内容");
    expect(port.calls.copyText[0]).toContain("提交者：小画师（ID: 7）");
  });

  it("发送报 token 无效或权限不足时提供重新授权并清除旧凭据", async () => {
    const port = createFakePort({
      feedbackAuthStatus: { authorized: true, pending: false, message: "已完成 Gitea 授权" },
      feedbackOutcome: { ok: false, kind: "unauthorized", message: "Gitea token 无效或权限不足" },
      feedbackAuthStart: { ok: true, url: "http://gitea/oauth-reauth", message: "正在授权" },
    });
    let status = { authorized: true, pending: false, message: "已完成 Gitea 授权" };
    port.feedback.authStatus = async () => status;
    port.feedback.authReset = async () => {
      port.calls.feedbackAuthReset = (port.calls.feedbackAuthReset ?? 0) + 1;
      status = { authorized: false, pending: true, message: "正在授权" };
    };
    await show(port);
    await setField("textarea", "反馈内容");
    await clickBtn("预览");
    await clickBtn("确认发送");
    expect(container.textContent).toContain("Gitea token 无效或权限不足");

    await clickBtn("重新授权 Gitea");
    expect(port.calls.feedbackAuthReset).toBe(1);
    expect(port.calls.feedbackAuthStart).toBe(1);
    expect(container.querySelector("textarea")).not.toBeNull();
    expect(container.querySelector('a[href="http://gitea/oauth-reauth"]')).not.toBeNull();
  });
});
