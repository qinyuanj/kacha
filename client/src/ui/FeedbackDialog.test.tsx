// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import redactionFixture from "../../../contracts/redaction-samples.json" with { type: "json" };
import { createFakePort, type FakePort } from "../shell/testing/fakePort";
import { FeedbackDialog, feedbackBoardName, formatSystemLabel } from "./FeedbackDialog";
import { ShellProvider } from "./shell";
import { UpdateProvider } from "../slices/update";
import { createFakeUpdateEnvironment } from "../slices/update/testing/fakeUpdateEnvironment";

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

const flush = () => act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); });

describe("FeedbackDialog 授权、附件、脱敏、预览、发送与重试", () => {
  it("辅助函数格式化", () => {
    expect(feedbackBoardName("C:\\a\\角色.ugcboard.json")).toBe("角色");
    expect(formatSystemLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("Windows");
    expect(formatSystemLabel("Macintosh; Intel Mac OS X")).toBe("macOS");
    expect(formatSystemLabel("X11; Linux x86_64")).toBe("Linux");
    expect(formatSystemLabel("OtherOS")).toBe("桌面系统");
  });

  it("混合样本在标题、正文预览与最终提交中保留引用并遮蔽敏感内容", async () => {
    const titleSample = redactionFixture.samples.find((sample) => sample.name === "相对引用、带符号路径与凭据共存");
    const bodySample = redactionFixture.samples.find((sample) => sample.name === "文本外侧引号与方括号保留且路径完整遮蔽");
    expect(titleSample).toBeDefined();
    expect(bodySample).toBeDefined();
    const port = createFakePort();
    await show(port);
    await setField("input", titleSample!.text);
    await setField("textarea", bodySample!.text);
    await clickBtn("预览");
    const summary = container.querySelector<HTMLElement>(".feedback-summary")!;
    expect(summary).not.toBeNull();
    expect(summary.textContent).toContain(`标题：${titleSample!.ts}`);
    expect(summary.textContent).toContain(`正文：${bodySample!.ts}`);
    await clickBtn("确认发送");
    expect(port.calls.feedback).toHaveLength(1);
    expect(port.calls.feedback[0].title).toBe(titleSample!.ts);
    expect(port.calls.feedback[0].body).toBe(bodySample!.ts);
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

  it("我的反馈展示状态与未读，打开详情自动标已读并清洗机器标记", async () => {
    const port = createFakePort({
      feedbackAuthStatus: { authorized: true, pending: false, message: "已完成授权" },
      feedbackList: {
        ok: true, kind: "ok", message: "", identity_ready: true, from_cache: false, degraded: false,
        items: [{
          number: 17, title: "画板打开失败", status: "promoted", status_label: "已转入研发", comments: 1,
          updated_at: "2026-12-30T07:50:00Z", created_at: "2026-12-29T01:00:00Z",
          html_url: "https://gitea.test/kacha-feedback/issues/17", unread: true,
        }],
        unread_count: 1, needs_info_count: 0,
      },
      feedbackThread: {
        ok: true, kind: "ok", message: "", number: 17, title: "画板打开失败", body: "启动后点不开最近画板",
        html_url: "https://gitea.test/kacha-feedback/issues/17", status: "promoted", status_label: "已转入研发",
        created_at: "2026-12-29T01:00:00Z", updated_at: "2026-12-30T07:50:00Z",
        comments: [{ id: 88, body: "> *This was generated by AI during triage.*\n\n已确认问题。\n<!-- kacha-factory:{} -->\nhttps://gitea.example/guide", author: "维护者", created_at: "2026-12-30T07:50:00Z", updated_at: "2026-12-30T07:50:00Z" }],
      },
    });
    await show(port);
    await clickBtn("我的反馈");
    await flush();
    expect(container.textContent).toContain("已转入研发");
    expect(container.querySelector(".feedback-unread-dot")).not.toBeNull();
    await clickBtn("#17");
    await flush();
    expect(container.textContent).toContain("已确认问题。");
    expect(container.textContent).not.toContain("This was generated by AI");
    expect(port.calls.feedbackMarkRead).toHaveLength(1);
    expect(port.calls.feedbackMarkRead[0]).toMatchObject({ number: 17, status: "promoted", last_comment_id: 88 });
    await clickBtn("返回列表");
    expect(container.querySelector(".feedback-unread-dot")).toBeNull();
    expect(container.textContent).not.toContain("1 条未读");
  });

  it("待补充信息可跳转 Gitea 回复，已发布且版本更旧可触发检查更新", async () => {
    const port = createFakePort({
      feedbackAuthStatus: { authorized: true, pending: false, message: "已完成授权" },
      feedbackList: {
        ok: true, kind: "ok", message: "", identity_ready: true, from_cache: false, degraded: false,
        items: [{
          number: 18, title: "需要截图", status: "needs_info", status_label: "待补充信息", comments: 1,
          updated_at: "2026-12-30T07:50:00Z", created_at: "2026-12-29T01:00:00Z",
          html_url: "https://gitea.test/kacha-feedback/issues/18", unread: true,
        }],
        unread_count: 1, needs_info_count: 1,
      },
      feedbackThread: {
        ok: true, kind: "ok", message: "", number: 18, title: "需要截图", body: "<img src=x onerror=alert(1)> javascript:alert(1)",
        html_url: "https://gitea.test/kacha-feedback/issues/18", status: "needs_info", status_label: "待补充信息",
        created_at: "2026-12-29T01:00:00Z", updated_at: "2026-12-30T07:50:00Z",
        comments: [{ id: 91, body: "请补充报错截图", author: "维护者", created_at: "2026-12-30T07:50:00Z", updated_at: "2026-12-30T07:50:00Z" }],
      },
    });
    await show(port);
    await clickBtn("我的反馈");
    await flush();
    await clickBtn("#18");
    await flush();
    expect(container.querySelector("img")).toBeNull();
    expect([...container.querySelectorAll(".feedback-link-button")].some((button) => button.textContent?.includes("javascript:"))).toBe(false);
    await clickBtn("在 Gitea 中查看并回复");
    expect(port.calls.openExternal?.[0]).toBe("https://gitea.test/kacha-feedback/issues/18");

    const releasePort = createFakePort({
      feedbackAuthStatus: { authorized: true, pending: false, message: "已完成授权" },
      feedbackList: {
        ok: true, kind: "ok", message: "", identity_ready: true, from_cache: false, degraded: false,
        items: [{
          number: 19, title: "修复完成", status: "released", status_label: "已发布", comments: 1,
          updated_at: "2026-12-30T07:50:00Z", created_at: "2026-12-29T01:00:00Z",
          html_url: "https://gitea.test/kacha-feedback/issues/19", unread: true,
        }],
        unread_count: 1, needs_info_count: 0,
      },
      feedbackThread: {
        ok: true, kind: "ok", message: "", number: 19, title: "修复完成", body: "已处理",
        html_url: "https://gitea.test/kacha-feedback/issues/19", status: "released", status_label: "已发布",
        created_at: "2026-12-29T01:00:00Z", updated_at: "2026-12-30T07:50:00Z",
        comments: [{ id: 92, body: "已在 `v9.9.9` 中修复并发布", author: "维护者", created_at: "2026-12-30T07:50:00Z", updated_at: "2026-12-30T07:50:00Z" }],
      },
    });
    const releaseUpdate = createFakeUpdateEnvironment();
    await act(async () => root.render(createElement(ShellProvider, { key: "release", port: releasePort, children: createElement(UpdateProvider, { host: releaseUpdate.host.port, preferences: releaseUpdate.preferences, workbench: releaseUpdate.workbench, children: createElement(FeedbackDialog, { key: "release", version: "1.8.6", build: "1.8.6", boardName: "b", onClose: vi.fn() }) }) })));
    await clickBtn("我的反馈");
    await flush();
    await clickBtn("#19");
    await flush();
    await clickBtn("检查更新");
    expect(releaseUpdate.host.calls().check).toBe(1);
  });

  it("我的反馈离线时温和提示且保留重试入口", async () => {
    const port = createFakePort({
      feedbackAuthStatus: { authorized: true, pending: false, message: "已完成授权" },
      feedbackList: { ok: false, kind: "unreachable", message: "反馈回执暂时无法加载，请稍后重试", identity_ready: true, from_cache: false, degraded: true, items: [], unread_count: 0, needs_info_count: 0 },
    });
    await show(port);
    await clickBtn("我的反馈");
    await flush();
    expect(container.textContent).toContain("反馈回执暂时无法加载，请稍后重试");
    expect(container.textContent).toContain("重试");
  });

  it("详情线程读取失败时给出温和提示与重试，不破坏列表入口", async () => {
    const port = createFakePort({
      feedbackAuthStatus: { authorized: true, pending: false, message: "已完成授权" },
      feedbackList: {
        ok: true, kind: "ok", message: "", identity_ready: true, from_cache: false, degraded: false,
        items: [{
          number: 20, title: "读取失败", status: "queued", status_label: "排队处理中", comments: 0,
          updated_at: "2026-12-30T07:50:00Z", created_at: "2026-12-29T01:00:00Z",
          html_url: "https://gitea.test/kacha-feedback/issues/20", unread: false,
        }],
        unread_count: 0, needs_info_count: 0,
      },
      feedbackThread: {
        ok: false, kind: "unreachable", message: "反馈回执暂时无法加载，请稍后重试", number: 20, title: "", body: "",
        html_url: "", status: "queued", status_label: "", created_at: "", updated_at: "", comments: [],
      },
    });
    await show(port);
    await clickBtn("我的反馈");
    await flush();
    await clickBtn("#20");
    await flush();
    expect(container.textContent).toContain("反馈回执暂时无法加载，请稍后重试");
    expect(container.textContent).toContain("重试");
  });

  it("全部标为已读会逐条持久化并清空未读角标", async () => {
    const items = [17, 18].map((number) => ({
      number, title: `反馈 ${number}`, status: "promoted" as const, status_label: "已转入研发", comments: 1,
      updated_at: "2026-12-30T07:50:00Z", created_at: "2026-12-29T01:00:00Z",
      html_url: `https://gitea.test/kacha-feedback/issues/${number}`, unread: true,
    }));
    const port = createFakePort({
      feedbackAuthStatus: { authorized: true, pending: false, message: "已完成授权" },
      feedbackList: {
        ok: true, kind: "ok", message: "", identity_ready: true, from_cache: false, degraded: false,
        items, unread_count: 2, needs_info_count: 0,
      },
    });
    await show(port);
    await clickBtn("我的反馈");
    await flush();
    expect(container.querySelectorAll(".feedback-unread-dot")).toHaveLength(2);
    await clickBtn("全部标为已读");
    await flush();
    expect(port.calls.feedbackMarkRead).toHaveLength(2);
    expect(container.querySelectorAll(".feedback-unread-dot")).toHaveLength(0);
    expect(container.querySelector(".feedback-tab-badge")).toBeNull();
  });

  it("标已读后遇到结构化离线降级仍保留已展示列表与清零后的未读", async () => {
    let offline = false;
    const port = createFakePort({
      feedbackAuthStatus: { authorized: true, pending: false, message: "已完成授权" },
      feedbackList: () => offline
        ? { ok: false, kind: "unreachable", message: "反馈回执暂时无法加载，请稍后重试", identity_ready: true, from_cache: false, degraded: true, items: [], unread_count: 0, needs_info_count: 0 }
        : {
          ok: true, kind: "ok", message: "", identity_ready: true, from_cache: false, degraded: false,
          items: [{
            number: 17, title: "画板打开失败", status: "promoted", status_label: "已转入研发", comments: 1,
            updated_at: "2026-12-30T07:50:00Z", created_at: "2026-12-29T01:00:00Z",
            html_url: "https://gitea.test/kacha-feedback/issues/17", unread: true,
          }],
          unread_count: 1, needs_info_count: 0,
        },
      feedbackThread: {
        ok: true, kind: "ok", message: "", number: 17, title: "画板打开失败", body: "启动后点不开最近画板",
        html_url: "https://gitea.test/kacha-feedback/issues/17", status: "promoted", status_label: "已转入研发",
        created_at: "2026-12-29T01:00:00Z", updated_at: "2026-12-30T07:50:00Z",
        comments: [{ id: 88, body: "已转入研发", author: "维护者", created_at: "2026-12-30T07:50:00Z", updated_at: "2026-12-30T07:50:00Z" }],
      },
    });
    await show(port);
    await clickBtn("我的反馈");
    await flush();
    await clickBtn("#17");
    await flush();
    await clickBtn("返回列表");
    offline = true;
    await clickBtn("刷新");
    await flush();
    expect(container.textContent).toContain("#17");
    expect(container.textContent).toContain("反馈回执暂时无法加载，请稍后重试");
    expect(container.querySelector(".feedback-unread-dot")).toBeNull();
    expect(container.textContent).not.toContain("1 条未读");
  });

  it("列表快照未标未读但线程有更新时打开详情仍持久化已读游标", async () => {
    const port = createFakePort({
      feedbackAuthStatus: { authorized: true, pending: false, message: "已完成授权" },
      feedbackList: {
        ok: true, kind: "ok", message: "", identity_ready: true, from_cache: false, degraded: false,
        items: [{
          number: 21, title: "迟到的回复", status: "promoted", status_label: "已转入研发", comments: 1,
          updated_at: "2026-12-30T07:50:00Z", created_at: "2026-12-29T01:00:00Z",
          html_url: "https://gitea.test/kacha-feedback/issues/21", unread: false,
        }],
        unread_count: 0, needs_info_count: 0,
      },
      feedbackThread: {
        ok: true, kind: "ok", message: "", number: 21, title: "迟到的回复", body: "正文",
        html_url: "https://gitea.test/kacha-feedback/issues/21", status: "promoted", status_label: "已转入研发",
        created_at: "2026-12-29T01:00:00Z", updated_at: "2026-12-30T08:10:00Z",
        comments: [
          { id: 95, body: "第一条", author: "维护者", created_at: "2026-12-30T07:50:00Z", updated_at: "2026-12-30T07:50:00Z" },
          { id: 96, body: "最新回复", author: "维护者", created_at: "2026-12-30T08:10:00Z", updated_at: "2026-12-30T08:10:00Z" },
        ],
      },
    });
    await show(port);
    await clickBtn("我的反馈");
    await flush();
    await clickBtn("#21");
    await flush();
    expect(port.calls.feedbackMarkRead).toHaveLength(1);
    expect(port.calls.feedbackMarkRead[0]).toMatchObject({
      number: 21, updated_at: "2026-12-30T08:10:00Z", status: "promoted", last_comment_id: 96,
    });
  });

  it("反馈特性关闭时隐藏我的反馈入口且不发起回执读取", async () => {
    const port = createFakePort({
      feedbackDisabled: true,
      feedbackAuthStatus: { authorized: true, pending: false, message: "已完成授权" },
    });
    await show(port);
    await flush();
    expect([...container.querySelectorAll("button")].some((button) => button.textContent?.includes("我的反馈"))).toBe(false);
    expect(container.textContent).toContain("提交反馈");
    expect(port.calls.feedbackList).toHaveLength(0);
    expect(port.calls.feedbackThread).toHaveLength(0);
  });
});
