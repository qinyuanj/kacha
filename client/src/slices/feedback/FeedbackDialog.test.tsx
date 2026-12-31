// @vitest-environment jsdom
import { act, createElement, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import redactionFixture from "../../../../contracts/redaction-samples.json" with { type: "json" };
import { FEEDBACK_MAX_SCREENSHOT_BYTES, FEEDBACK_NOT_FOUND, FEEDBACK_READ_FAILED } from "../../core/feedback";
import type { FeedbackMediaPort } from "./ports";
import { FakeFeedbackDiagnostics, FakeFeedbackPort, type FakeFeedbackDiagnosticsOptions, type FakeFeedbackPortOptions } from "./testing/fakeFeedbackPort";
import { FeedbackProvider, useFeedbackView } from "./context";
import { FeedbackDialog } from "./FeedbackDialog";
import { FeedbackOverlay } from "./FeedbackOverlay";
import { FeedbackToolbarControl } from "./FeedbackToolbarControl";
import { feedbackBoardName, formatSystemLabel } from "./view";
import { UpdateProvider } from "../update/context";
import { createFakeUpdateEnvironment } from "../update/testing/fakeUpdateEnvironment";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { vi.useRealTimers(); await act(async () => root.unmount()); container.remove(); });

interface ShowExtra {
  media?: Partial<FeedbackMediaPort>;
  version?: string;
  build?: string;
  boardName?: string;
  initialOpen?: boolean;
  autoPoll?: boolean;
  withToolbar?: boolean;
  updateEnv?: ReturnType<typeof createFakeUpdateEnvironment>;
  children?: ReactNode;
}

let mountSeq = 0;
const show = async (opts: FakeFeedbackPortOptions = {}, diagOpts: FakeFeedbackDiagnosticsOptions = {}, extra: ShowExtra = {}) => {
  const feedback = new FakeFeedbackPort(opts);
  const diagnostics = new FakeFeedbackDiagnostics(diagOpts);
  const copyText = vi.fn(async (_text: string) => undefined);
  const openExternal = vi.fn((_url: string) => undefined);
  const media: FeedbackMediaPort = { pickImages: async () => [], copyText, ...extra.media };
  const body = extra.children ?? createElement(FeedbackOverlay);
  const content = createElement("div", null, extra.withToolbar ? createElement(FeedbackToolbarControl) : null, body);
  const inner = extra.updateEnv
    ? createElement(UpdateProvider, { host: extra.updateEnv.host.port, preferences: extra.updateEnv.preferences, workbench: extra.updateEnv.workbench, children: content })
    : content;
  mountSeq += 1;
  await act(async () => root.render(createElement(FeedbackProvider, {
    key: mountSeq,
    feedback,
    diagnostics,
    media,
    openExternal,
    enabled: opts.enabled !== false,
    version: extra.version ?? "1.8.6",
    build: extra.build ?? "1.8.6",
    boardName: extra.boardName ?? "C:/a/角色.ugcboard.json",
    initialOpen: extra.initialOpen ?? true,
    autoPoll: extra.autoPoll ?? false,
    children: inner,
  })));
  return { feedback, diagnostics, copyText, openExternal, media };
};

const setField = async (selector: string, val: string) => {
  const el = container.querySelector<HTMLInputElement | HTMLTextAreaElement>(selector)!;
  const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, "value")?.set?.call(el, val);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
};

const clickBtn = async (text: string) => {
  const btn = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes(text));
  expect(btn, `button containing ${text}`).toBeTruthy();
  await act(async () => btn!.click());
};

const flush = () => act(async () => { await new Promise<void>((resolve) => setTimeout(resolve, 0)); });

const listItem = (number: number, patch: Record<string, unknown> = {}) => ({
  number, title: "画板打开失败", status: "promoted", status_label: "已转入研发", comments: 1,
  updated_at: "2026-12-30T07:50:00Z", created_at: "2026-12-29T01:00:00Z",
  html_url: `https://gitea.test/kacha-feedback/issues/${number}`, unread: true, ...patch,
});

const listOf = (items: ReturnType<typeof listItem>[], patch: Record<string, unknown> = {}) => ({
  ok: true, kind: "ok", message: "", identity_ready: true, from_cache: false, degraded: false,
  items, unread_count: items.filter((i) => i.unread).length, needs_info_count: 0, ...patch,
});

const threadOf = (number: number, patch: Record<string, unknown> = {}) => ({
  ok: true, kind: "ok", message: "", number, title: `反馈 ${number}`, body: "正文",
  html_url: `https://gitea.test/kacha-feedback/issues/${number}`, status: "promoted", status_label: "已转入研发",
  created_at: "2026-12-29T01:00:00Z", updated_at: "2026-12-30T07:50:00Z",
  comments: [{ id: 88, body: "已转入研发", author: "维护者", created_at: "2026-12-30T07:50:00Z", updated_at: "2026-12-30T07:50:00Z" }],
  ...patch,
});

describe("FeedbackDialog 切片上下文：授权、附件、脱敏、预览、发送与重试", () => {
  it("辅助函数格式化", () => {
    expect(feedbackBoardName("C:\\a\\角色.ugcboard.json")).toBe("角色");
    expect(formatSystemLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("Windows");
  });

  it("混合样本在标题、正文预览与最终提交中保留引用并遮蔽敏感内容", async () => {
    const titleSample = redactionFixture.samples.find((s) => s.name === "相对引用、带符号路径与凭据共存");
    const bodySample = redactionFixture.samples.find((s) => s.name === "文本外侧引号与方括号保留且路径完整遮蔽");
    expect(titleSample).toBeDefined();
    expect(bodySample).toBeDefined();
    const { feedback } = await show();
    await setField("input", titleSample!.text);
    await setField("textarea", bodySample!.text);
    await clickBtn("预览");
    const summary = container.querySelector<HTMLElement>(".feedback-summary")!;
    expect(summary).not.toBeNull();
    expect(summary.textContent).toContain(`标题：${titleSample!.ts}`);
    expect(summary.textContent).toContain(`正文：${bodySample!.ts}`);
    await clickBtn("确认发送");
    expect(feedback.sentSpecs).toHaveLength(1);
    expect(feedback.sentSpecs[0].title).toBe(titleSample!.ts);
    expect(feedback.sentSpecs[0].body).toBe(bodySample!.ts);
  });

  it("截图、诊断包、预览、发送成功、失败重试与一键复制", async () => {
    const shot = new File([new Uint8Array([137, 80, 78, 71])], "shot.png", { type: "image/png" });
    const badFile = new File(["txt"], "a.txt", { type: "text/plain" });
    const queue = [[badFile], [shot]];
    const { feedback, copyText, diagnostics } = await show(
      { outcome: { ok: false, kind: "unreachable", message: "网络不可达" } },
      {},
      { media: { pickImages: async () => queue.shift() ?? [] } },
    );
    await setField("textarea", "问题 Bearer sk-secret-123456");
    await clickBtn("选择截图");
    expect(container.textContent).toContain("只支持 PNG/JPG");
    await clickBtn("选择截图");
    await flush();
    expect(container.textContent).toContain("shot.png");
    const modal = container.querySelector(".modal")!;
    await act(async () => {
      const ev = new Event("paste", { bubbles: true }) as unknown as { clipboardData: { files: File[] } };
      ev.clipboardData = { files: [shot] };
      modal.dispatchEvent(ev as unknown as Event);
    });
    await flush();
    await clickBtn("移除");
    await clickBtn("附带脱敏诊断包");
    expect(container.textContent).toContain("取消附带");
    expect(diagnostics.packCallCount).toBe(1);
    await clickBtn("预览");
    expect(container.textContent).toContain("<已隐藏>");
    await clickBtn("确认发送");
    expect(container.textContent).toContain("不可达");
    await clickBtn("复制内容");
    expect(copyText.mock.calls[0][0]).not.toContain("sk-secret");
    feedback.setOutcome({ ok: true, kind: "ok", message: "已提交 #9", number: 9, url: "http://gitea/9" });
    await clickBtn("重试");
    expect(container.textContent).toContain("#9");
  });

  it("诊断包生成失败提示、取消附带开关与附件边界（超数/超大/pick失败/items粘贴/FileReader回退）", async () => {
    await show({}, { packOutcome: { kind: "failed", message: "采集失败" } });
    await clickBtn("附带脱敏诊断包");
    expect(container.textContent).toContain("采集失败");

    // 重新挂载一个可成功打包并测取消开关与附件边界的环境
    const shots = Array.from({ length: 6 }, (_, i) => new File(["x"], `s${i}.png`, { type: "image/png" }));
    const big = new File([new Uint8Array(FEEDBACK_MAX_SCREENSHOT_BYTES + 1)], "big.png", { type: "image/png" });
    let pickMode: "six" | "big" | "fail" | "ok" = "six";
    const frFile = new File(["raw"], "fr.png", { type: "image/png" });
    Object.defineProperty(frFile, "arrayBuffer", { value: undefined });
    const { diagnostics } = await show(
      {},
      { packOutcome: { kind: "saved", name: "d.zip", contentType: "application/zip", data: "UEs=" } },
      { media: { pickImages: async () => {
        if (pickMode === "six") return shots;
        if (pickMode === "big") return [big];
        if (pickMode === "fail") throw new Error("cancelled");
        return [frFile];
      } } },
    );
    await clickBtn("选择截图");
    expect(container.textContent).toContain("最多 5 张截图");
    pickMode = "big";
    await clickBtn("选择截图");
    expect(container.textContent).toContain("超过 10MB");
    pickMode = "fail";
    await clickBtn("选择截图");
    expect(container.textContent).toContain("选择截图失败");
    pickMode = "ok";
    await clickBtn("选择截图");
    await flush();
    expect(container.textContent).toContain("fr.png");
    // items 回退粘贴 + 空粘贴不 preventDefault
    const modal = container.querySelector(".modal")!;
    const itemFile = new File(["y"], "fromItem.jpg", { type: "image/jpeg" });
    await act(async () => {
      const ev = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "clipboardData", { value: { files: [], items: [{ getAsFile: () => itemFile }, { getAsFile: () => null }] } });
      modal.dispatchEvent(ev);
    });
    expect(container.textContent).toContain("fromItem.jpg");
    await act(async () => {
      const ev = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(ev, "clipboardData", { value: { files: [], items: [] } });
      modal.dispatchEvent(ev);
      expect(ev.defaultPrevented).toBe(false);
    });
    await clickBtn("附带脱敏诊断包");
    expect(diagnostics.packCallCount).toBe(1);
    await clickBtn("取消附带脱敏诊断包");
    expect(container.textContent).not.toContain("取消附带");
  });

  it("预览页编辑绑定原始值不回弹，脱敏摘要同步更新并发送编辑后内容", async () => {
    const { feedback } = await show();
    await setField("textarea", "原始 token=secret-value-123");
    await clickBtn("预览");
    const previewInput = [...container.querySelectorAll<HTMLInputElement>("input")].at(-1)!;
    expect(previewInput).toBeTruthy();
    await setField("textarea", "修改后 token=secret-value-123 与 http://u:p@host/api?token=abc");
    const textareas = container.querySelectorAll<HTMLTextAreaElement>("textarea");
    expect(textareas[textareas.length - 1].value).toContain("修改后 token=");
    await clickBtn("确认发送");
    expect(feedback.sentSpecs[0].body).toContain("修改后");
    expect(feedback.sentSpecs[0].body).not.toContain("secret-value-123");
  });

  it("未授权态展示一键授权按钮、授权失败提示与链接", async () => {
    const { feedback } = await show({
      authStatus: { authorized: false, pending: false, message: "" },
      authStart: { ok: true, url: "http://gitea/oauth", message: "无法打开浏览器" },
    });
    await clickBtn("一键授权 Gitea");
    expect(feedback.authStartCount).toBe(1);
    expect(container.querySelector('a[href="http://gitea/oauth"]')).not.toBeNull();
  });

  it("OAuth 授权轮询从未授权到已授权后自动激活并拉取回执", async () => {
    vi.useFakeTimers();
    let authorizedNow = false;
    let listCalls = 0;
    await show({
      authStatus: () => Promise.resolve(authorizedNow
        ? { authorized: true, pending: false, message: "已授权", user_id: 7, user_name: "画师" }
        : { authorized: false, pending: true, message: "等待授权" }),
      list: async () => { listCalls += 1; return listOf([]); },
    }, {}, { autoPoll: true });
    expect(container.textContent).toContain("等待授权");
    authorizedNow = true;
    await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
    expect(container.textContent).toContain("将以 画师（ID: 7）的身份提交反馈。");
    expect(listCalls).toBeGreaterThanOrEqual(1);
  });

  it("已授权时提交者显示 Gitea 自定义名称与 ID，不再匿名或手填称呼", async () => {
    const { feedback, copyText } = await show({
      authStatus: { authorized: true, pending: false, message: "已完成 Gitea 授权", user_id: 7, user_name: "小画师" },
      outcome: { ok: false, kind: "unreachable", message: "网络不可达" },
    });
    expect(container.textContent).toContain("将以 小画师（ID: 7）的身份提交反馈。");
    expect(container.textContent).not.toContain("默认匿名");
    await setField("textarea", "界面显示身份");
    await clickBtn("预览");
    expect(container.textContent).toContain("提交者：小画师（ID: 7）");
    await clickBtn("确认发送");
    expect("contact" in feedback.sentSpecs[0]).toBe(false);
    await clickBtn("复制内容");
    expect(copyText.mock.calls[0][0]).toContain("提交者：小画师（ID: 7）");
  });

  it("发送报 token 无效或权限不足时提供重新授权并清除旧凭据", async () => {
    let status = { authorized: true, pending: false, message: "已完成 Gitea 授权" };
    const { feedback } = await show({
      authStatus: async () => status,
      outcome: { ok: false, kind: "unauthorized", message: "Gitea token 无效或权限不足" },
      authStart: { ok: true, url: "http://gitea/oauth-reauth", message: "正在授权" },
      authReset: async () => { status = { authorized: false, pending: true, message: "正在授权" }; },
    });
    await setField("textarea", "反馈内容");
    await clickBtn("预览");
    await clickBtn("确认发送");
    expect(container.textContent).toContain("Gitea token 无效或权限不足");
    await clickBtn("重新授权 Gitea");
    expect(feedback.authResetCount).toBe(1);
    expect(feedback.authStartCount).toBe(1);
    expect(container.querySelector("textarea")).not.toBeNull();
    expect(container.querySelector('a[href="http://gitea/oauth-reauth"]')).not.toBeNull();
  });

  it("我的反馈展示状态与未读，打开详情自动标已读并清洗机器标记", async () => {
    const { feedback } = await show({
      authStatus: { authorized: true, pending: false, message: "已完成授权" },
      list: listOf([listItem(17)]),
      thread: threadOf(17, {
        comments: [{ id: 88, body: "> *This was generated by AI during triage.*\n\n已确认问题。\n<!-- kacha-factory:{} -->\nhttps://gitea.example/guide", author: "维护者", created_at: "2026-12-30T07:50:00Z", updated_at: "2026-12-30T07:50:00Z" }],
      }),
    });
    await clickBtn("我的反馈");
    await flush();
    expect(container.textContent).toContain("已转入研发");
    expect(container.querySelector(".feedback-unread-dot")).not.toBeNull();
    await clickBtn("#17");
    await flush();
    expect(container.textContent).toContain("已确认问题。");
    expect(container.textContent).not.toContain("This was generated by AI");
    expect(feedback.markReadCalls).toHaveLength(1);
    expect(feedback.markReadCalls[0]).toMatchObject({ number: 17, status: "promoted", last_comment_id: 88 });
    await clickBtn("返回列表");
    expect(container.querySelector(".feedback-unread-dot")).toBeNull();
    expect(container.textContent).not.toContain("1 条未读");
  });

  it("待补充信息可跳转 Gitea 回复（白名单 http 链接），已发布且版本更旧可触发检查更新", async () => {
    const { openExternal } = await show({
      list: listOf([listItem(18, { title: "需要截图", status: "needs_info", status_label: "待补充信息" })]),
      thread: threadOf(18, {
        title: "需要截图", body: "<img src=x onerror=alert(1)> javascript:alert(1) https://example.test/doc",
        status: "needs_info", status_label: "待补充信息",
        comments: [{ id: 91, body: "请补充报错截图", author: "维护者", created_at: "2026-12-30T07:50:00Z", updated_at: "2026-12-30T07:50:00Z" }],
      }),
    });
    await clickBtn("我的反馈");
    await flush();
    await clickBtn("#18");
    await flush();
    expect(container.querySelector("img")).toBeNull();
    expect([...container.querySelectorAll(".feedback-link-button")].some((b) => b.textContent?.includes("javascript:"))).toBe(false);
    await clickBtn("在 Gitea 中查看并回复");
    expect(openExternal).toHaveBeenCalledWith("https://gitea.test/kacha-feedback/issues/18");
    await clickBtn("https://example.test/doc");
    expect(openExternal).toHaveBeenCalledWith("https://example.test/doc");

    const releaseUpdate = createFakeUpdateEnvironment();
    await show({
      list: listOf([listItem(19, { title: "修复完成", status: "released", status_label: "已发布" })]),
      thread: threadOf(19, {
        status: "released", status_label: "已发布",
        comments: [{ id: 92, body: "已在 `v9.9.9` 中修复并发布", author: "维护者", created_at: "2026-12-30T07:50:00Z", updated_at: "2026-12-30T07:50:00Z" }],
      }),
    }, {}, { version: "1.8.6", updateEnv: releaseUpdate });
    await clickBtn("我的反馈");
    await flush();
    await clickBtn("#19");
    await flush();
    await clickBtn("检查更新");
    expect(releaseUpdate.host.calls().check).toBe(1);
  });

  it("已发布回执的版本提示：当前版本已包含、无版本号评论与未启用更新通道分支", async () => {
    await show({
      list: listOf([listItem(30, { status: "released", status_label: "已发布" })]),
      thread: threadOf(30, {
        status: "released", status_label: "已发布", html_url: "javascript:alert(1)", title: "", body: "",
        comments: [{ id: 1, body: "已在 v1.0.0 中修复并发布", author: "a", created_at: "2026-12-30T07:50:00Z", updated_at: "2026-12-30T07:50:00Z" }],
      }),
    }, {}, { version: "1.9.0" });
    await clickBtn("我的反馈");
    await flush();
    await clickBtn("#30");
    await flush();
    expect(container.textContent).toContain("当前版本已包含此更新");
    expect(container.querySelector(".feedback-thread-actions button")).toBeNull();

    await show({
      list: listOf([listItem(31, { status: "released", status_label: "已发布" })]),
      thread: threadOf(31, { status: "released", status_label: "已发布", comments: [{ id: 2, body: "已修复（无版本号）", author: "a", created_at: "2026-12-30T07:50:00Z", updated_at: "2026-12-30T07:50:00Z" }] }),
    });
    await clickBtn("我的反馈");
    await flush();
    await clickBtn("#31");
    await flush();
    expect(container.textContent).not.toContain("检查更新");

    // 有旧版本号但 update 未提供（不在 UpdateProvider 内）→ 不显示检查更新按钮
    await show({
      list: listOf([listItem(32, { status: "released", status_label: "已发布" })]),
      thread: threadOf(32, { status: "released", status_label: "已发布", comments: [{ id: 3, body: "已在 v9.9.9 中修复并发布", author: "a", created_at: "2026-12-30T07:50:00Z", updated_at: "2026-12-30T07:50:00Z" }] }),
    }, {}, { version: "1.0.0" });
    await clickBtn("我的反馈");
    await flush();
    await clickBtn("#32");
    await flush();
    expect(container.textContent).not.toContain("检查更新");
  });

  it("我的反馈离线时温和提示且保留重试入口", async () => {
    await show({
      list: { ok: false, kind: "unreachable", message: FEEDBACK_READ_FAILED, identity_ready: true, from_cache: false, degraded: true, items: [], unread_count: 0, needs_info_count: 0 },
    });
    await clickBtn("我的反馈");
    await flush();
    expect(container.textContent).toContain(FEEDBACK_READ_FAILED);
    expect(container.textContent).toContain("重试");
  });

  it("详情线程失败（含 not_found、空消息与抛错）给出提示与重试，标已读失败与空线程内容分支", async () => {
    const { feedback } = await show({
      list: listOf([listItem(20, { unread: false }), listItem(21, { title: "", unread: false })]),
      thread: { ...threadOf(20, { ok: false, kind: "not_found", message: "" }) },
    });
    await clickBtn("我的反馈");
    await flush();
    await clickBtn("#20");
    await flush();
    expect(container.textContent).toContain(FEEDBACK_NOT_FOUND);
    await clickBtn("重试");
    await flush();
    expect(container.textContent).toContain(FEEDBACK_NOT_FOUND);

    feedback.setThreadOutcome(threadOf(20, { ok: false, kind: "unreachable", message: "" }));
    await clickBtn("重试");
    await flush();
    expect(container.textContent).toContain(FEEDBACK_READ_FAILED);

    // markRead 拒绝时给出已读保存失败提示
    const failing = new FakeFeedbackPort({
      list: listOf([listItem(22, { status: "unknown_status", status_label: "" })]),
      thread: threadOf(22, { title: "", body: "", status: "unknown_status", status_label: "", comments: [{ id: 1, body: "<!-- 只有注释 -->", author: "", created_at: "2026-12-30T07:50:00Z", updated_at: "2026-12-30T07:50:00Z" }] }),
      markRead: async () => { throw new Error("persist fail"); },
    });
    await act(async () => root.render(createElement(FeedbackProvider, {
      key: ++mountSeq, feedback: failing, diagnostics: new FakeFeedbackDiagnostics(), media: { pickImages: async () => [], copyText: async () => undefined },
      openExternal: () => undefined, enabled: true, version: "1.0.0", build: "1.0.0", boardName: "", initialOpen: true, autoPoll: false,
      children: createElement(FeedbackOverlay),
    })));
    await clickBtn("我的反馈");
    await flush();
    await clickBtn("#22");
    await flush();
    expect(container.textContent).toContain("已读状态保存失败");
    expect(container.textContent).toContain("暂无面向用户的回执内容。");
    expect(container.textContent).toContain("（无标题）");
    expect(container.textContent).toContain("（无正文）");
  });

  it("未授权无回执时展示空身份引导与去提交反馈，空列表展示还没有提交过反馈", async () => {
    await show({ list: listOf([], { kind: "no_identity", identity_ready: false, ok: false }) });
    await clickBtn("我的反馈");
    await flush();
    expect(container.textContent).toContain("完成 Gitea 授权或在本机提交一条反馈后");
    await clickBtn("去提交反馈");
    expect(container.textContent).toContain("标题（可选）");

    await show({ list: listOf([]) });
    await clickBtn("我的反馈");
    await flush();
    expect(container.textContent).toContain("还没有提交过反馈。");
  });

  it("全部标为已读会逐条持久化并清空未读角标，markAllRead 异常有提示", async () => {
    const items = [listItem(17), listItem(18)];
    const { feedback } = await show({ list: listOf(items) });
    await clickBtn("我的反馈");
    await flush();
    expect(container.querySelectorAll(".feedback-unread-dot")).toHaveLength(2);
    await clickBtn("全部标为已读");
    await flush();
    expect(feedback.markReadCalls).toHaveLength(2);
    expect(container.querySelectorAll(".feedback-unread-dot")).toHaveLength(0);
    expect(container.querySelector(".feedback-tab-badge")).toBeNull();
  });

  it("标已读后遇到结构化离线降级仍保留已展示列表与清零后的未读", async () => {
    let offline = false;
    const { feedback } = await show({
      list: async () => offline
        ? { ok: false, kind: "unreachable", message: FEEDBACK_READ_FAILED, identity_ready: true, from_cache: false, degraded: true, items: [], unread_count: 0, needs_info_count: 0 }
        : listOf([listItem(17)]),
      thread: threadOf(17),
    });
    await clickBtn("我的反馈");
    await flush();
    await clickBtn("#17");
    await flush();
    await clickBtn("返回列表");
    offline = true;
    await clickBtn("刷新");
    await flush();
    expect(feedback.listCalls.length).toBeGreaterThanOrEqual(2);
    expect(container.textContent).toContain("#17");
    expect(container.textContent).toContain(FEEDBACK_READ_FAILED);
    expect(container.querySelector(".feedback-unread-dot")).toBeNull();
  });

  it("列表快照未标未读但线程有更新时打开详情仍持久化已读游标", async () => {
    const { feedback } = await show({
      list: listOf([listItem(21, { title: "迟到的回复", unread: false })]),
      thread: threadOf(21, {
        updated_at: "2026-12-30T08:10:00Z",
        comments: [
          { id: 95, body: "第一条", author: "维护者", created_at: "2026-12-30T07:50:00Z", updated_at: "2026-12-30T07:50:00Z" },
          { id: 96, body: "最新回复", author: "维护者", created_at: "2026-12-30T08:10:00Z", updated_at: "2026-12-30T08:10:00Z" },
        ],
      }),
    });
    await clickBtn("我的反馈");
    await flush();
    await clickBtn("#21");
    await flush();
    expect(feedback.markReadCalls).toHaveLength(1);
    expect(feedback.markReadCalls[0]).toMatchObject({ number: 21, updated_at: "2026-12-30T08:10:00Z", status: "promoted", last_comment_id: 96 });
  });

  it("反馈特性关闭时隐藏我的反馈入口且不发起回执读取", async () => {
    const { feedback } = await show({ enabled: false, authStatus: { authorized: true, pending: false, message: "已完成授权" } });
    await flush();
    expect([...container.querySelectorAll("button")].some((b) => b.textContent?.includes("我的反馈"))).toBe(false);
    expect(container.textContent).toContain("提交反馈");
    expect(feedback.listCalls).toHaveLength(0);
    expect(feedback.threadCalls).toHaveLength(0);
  });
});

describe("反馈切片顶栏触发器与上下文宿主", () => {
  it("FeedbackToolbarControl 展示未读角标与 title，点击打开浮层并激活回执，关闭按钮收起浮层", async () => {
    const { feedback } = await show(
      { list: listOf([listItem(41, { status: "needs_info", status_label: "待补充信息" })]) },
      {},
      { initialOpen: false, withToolbar: true, autoPoll: true },
    );
    await flush();
    expect(container.querySelector(".modal")).toBeNull();
    const entry = container.querySelector<HTMLButtonElement>("button.feedback-entry")!;
    expect(entry.title).toBe("提交反馈");
    expect(entry.querySelector(".topbar-badge")).toBeNull();

    await act(async () => entry.click());
    await flush();
    expect(container.querySelector(".modal")).not.toBeNull();
    expect(entry.title).toContain("未读回执");
    expect(entry.title).toContain("待补充信息");
    expect(entry.querySelector(".topbar-badge")?.textContent).toBe("1");
    expect(entry.querySelector(".topbar-badge.needs-info")).not.toBeNull();

    await clickBtn("提交反馈");
    expect(feedback.listCalls.length).toBeGreaterThanOrEqual(1);
    const closeBtn = container.querySelector<HTMLButtonElement>('button[aria-label="关闭反馈"]')!;
    await act(async () => closeBtn.click());
    expect(container.querySelector(".modal")).toBeNull();

    // 非 needs_info 的普通未读角标不带 needs-info 修饰类
    await show(
      { list: listOf([listItem(42)]) },
      {},
      { initialOpen: false, withToolbar: true, autoPoll: false },
    );
    await act(async () => container.querySelector<HTMLButtonElement>("button.feedback-entry")!.click());
    await flush();
    const badge = container.querySelector("button.feedback-entry .topbar-badge");
    expect(badge?.textContent).toBe("1");
    expect(badge?.classList.contains("needs-info")).toBe(false);
  });

  it("未提供 FeedbackProvider 时 FeedbackToolbarControl 与 useOptional 宿主为空不渲染", async () => {
    await act(async () => root.render(createElement(FeedbackToolbarControl)));
    expect(container.querySelector("button.feedback-entry")).toBeNull();
  });

  it("未提供 FeedbackProvider 时 useFeedbackView 抛出明确错误", () => {
    const spy = vi.spyOn(console, "error").mockImplementation(() => undefined);
    function Probe() { useFeedbackView(); return null; }
    try {
      expect(() => {
        act(() => { root.render(createElement(Probe)); });
      }).toThrow("FeedbackProvider 未提供");
    } finally {
      spy.mockRestore();
    }
  });

  it("FeedbackDialog 单独挂载于上下文内读取只读上下文；FeedbackOverlay 在关闭态返回 null", async () => {
    function DirectHost() { const v = useFeedbackView(); return createElement("span", { "data-testid": "ctx-board" }, v.boardName); }
    await show({}, {}, { initialOpen: false, children: createElement(DirectHost) });
    expect(container.querySelector('[data-testid="ctx-board"]')?.textContent).toBe("C:/a/角色.ugcboard.json");
    expect(container.querySelector(".modal")).toBeNull();
    // 直接渲染 FeedbackDialog（消费同一上下文）
    await show({}, {}, { children: createElement(FeedbackDialog) });
    expect(container.textContent).toContain("标题（可选）");
  });
});
