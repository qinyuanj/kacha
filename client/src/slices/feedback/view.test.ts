import { describe, expect, it, vi } from "vitest";
import { FEEDBACK_FAILURE_MESSAGES } from "../../core/feedback";
import {
  diagnosticsMessageOf, feedbackAttachmentSummary, feedbackBoardName, feedbackClipboardText, feedbackDismiss,
  feedbackMessage, feedbackModalClass, feedbackSpecOf, feedbackSubmitterLabel, formatSystemLabel, formatVersionLabel,
  isSafeHttpUrl, screenshotError, type FeedbackSpecInput,
} from "./view";

const baseInput: FeedbackSpecInput = {
  title: "  画板打不开  ",
  category: "bug",
  body: "  Bearer sk-abcdef123456  ",
  version: "1.9.18",
  build: "20261231",
  boardName: "C:/画板/角色设定.ugcboard.json",
  screenshots: [],
  diagnosticsPack: null,
};

describe("反馈切片纯视图与规格构造规则", () => {
  it("feedbackBoardName 去掉路径与 .ugcboard.json 后缀", () => {
    expect(feedbackBoardName("C:\\a\\角色.ugcboard.json")).toBe("角色");
    expect(feedbackBoardName("/tmp/测试.ugcboard.json")).toBe("测试");
    expect(feedbackBoardName("")).toBe("");
    expect(feedbackBoardName("未保存")).toBe("未保存");
  });

  it("formatSystemLabel 与 formatVersionLabel 映射系统与版本显示", () => {
    expect(formatSystemLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64)")).toBe("Windows");
    expect(formatSystemLabel("Win32")).toBe("Windows");
    expect(formatSystemLabel("Macintosh; Intel Mac OS X")).toBe("macOS");
    expect(formatSystemLabel("darwin arm64")).toBe("macOS");
    expect(formatSystemLabel("X11; Linux x86_64")).toBe("Linux");
    expect(formatSystemLabel("OtherOS")).toBe("桌面系统");
    expect(formatSystemLabel("  ")).toBe("未知系统");
    expect(formatVersionLabel("1.9.18", "20261231")).toBe("1.9.18（20261231）");
    expect(formatVersionLabel("1.9.18", "1.9.18")).toBe("1.9.18");
    expect(formatVersionLabel("1.9.18", "")).toBe("1.9.18");
  });

  it("feedbackSpecOf 构造脱敏规格并按需附带截图与诊断包", () => {
    const spec = feedbackSpecOf(baseInput, "Windows NT");
    expect(spec.title).toBe("画板打不开");
    expect(spec.body).toBe("Bearer <已隐藏>");
    expect(spec.os).toBe("Windows NT");
    expect(spec.board_name).toBe("角色设定");
    expect("screenshots" in spec).toBe(false);
    expect("diagnostics_pack" in spec).toBe(false);
    const withAttachments = feedbackSpecOf({
      ...baseInput,
      screenshots: [{ name: "s.png", content_type: "image/png", data: "AAA" }],
      diagnosticsPack: { name: "d.zip", content_type: "application/zip", data: "UEs=" },
    }, "UA");
    expect(withAttachments.screenshots).toHaveLength(1);
    expect(withAttachments.diagnostics_pack?.name).toBe("d.zip");
  });

  it("feedbackMessage 区分重复提交编号与其他失败文案", () => {
    expect(feedbackMessage({ ok: false, kind: "duplicate", message: "", number: 17 })).toContain("#17");
    expect(feedbackMessage({ ok: false, kind: "duplicate", message: "" })).toBe(FEEDBACK_FAILURE_MESSAGES.duplicate);
    expect(feedbackMessage({ ok: false, kind: "unauthorized", message: "ignored" })).toBe(FEEDBACK_FAILURE_MESSAGES.unauthorized);
  });

  it("feedbackSubmitterLabel 与 feedbackClipboardText 只含展示字段且不含密钥或路径", () => {
    expect(feedbackSubmitterLabel({ user_id: 7, user_name: " 小画师 " })).toBe("小画师（ID: 7）");
    expect(feedbackSubmitterLabel({ user_id: 7, user_name: "  " })).toBe("当前 Gitea 授权账号");
    expect(feedbackSubmitterLabel({})).toBe("当前 Gitea 授权账号");
    const spec = feedbackSpecOf({ ...baseInput, title: "标题", screenshots: [{ name: "a.png", content_type: "image/png", data: "x" }] }, "Mozilla/5.0 (Windows NT 10.0)");
    const text = feedbackClipboardText(spec, "小画师（ID: 7）");
    expect(text).toContain("标题：标题");
    expect(text).toContain("分类：缺陷");
    expect(text).toContain("截图：a.png");
    expect(text).toContain("诊断包：（未附带）");
    expect(text).toContain("提交者：小画师（ID: 7）");
    expect(feedbackClipboardText({ ...spec, title: "", screenshots: [] }, "u")).toContain("标题：（无）");
    expect(feedbackClipboardText({ ...spec, title: "", screenshots: [] }, "u")).toContain("截图：（无）");
    expect(feedbackClipboardText({ ...spec, board_name: "" }, "u")).toContain("当前画板：（未打开画板）");
    expect(text).not.toContain("C:/画板");
  });

  it("feedbackAttachmentSummary、feedbackModalClass、feedbackDismiss 与 screenshotError 覆盖边界分支", () => {
    expect(feedbackAttachmentSummary([], null)).toBe("截图 0 张（无）；诊断包 未附带");
    expect(feedbackAttachmentSummary([{ name: "a.png", content_type: "image/png", data: "x" }], { name: "d.zip", content_type: "application/zip", data: "y" })).toBe("截图 1 张（a.png）；诊断包 d.zip");
    expect(feedbackModalClass("mine")).toBe("modal feedback-modal-wide");
    expect(feedbackModalClass("submit")).toBe("modal");
    const close = vi.fn();
    expect(feedbackDismiss(true, close)).toBeUndefined();
    expect(feedbackDismiss(false, close)).toBe(close);
    expect(screenshotError(new File(["x"], "a.txt", { type: "text/plain" }))).toContain("PNG/JPG");
    const big = new File([new Uint8Array(16)], "big.png", { type: "image/png" });
    Object.defineProperty(big, "size", { value: 11 * 1024 * 1024 });
    expect(screenshotError(big)).toContain("超过 10MB");
    expect(screenshotError(new File(["x"], "ok.jpg", { type: "image/jpeg" }))).toBeNull();
  });

  it("diagnosticsMessageOf 与 isSafeHttpUrl 遵守诊断回执与安全链接边界", () => {
    expect(diagnosticsMessageOf({ kind: "saved", bytes: 42 })).toBe("诊断包已保存（42 字节）");
    expect(diagnosticsMessageOf({ kind: "cancelled" })).toContain("取消");
    expect(diagnosticsMessageOf({ kind: "failed", message: "bad" })).toBe("bad");
    expect(isSafeHttpUrl("https://gitea.example/a?b=1")).toBe(true);
    expect(isSafeHttpUrl("http://gitea.example/")).toBe(true);
    expect(isSafeHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeHttpUrl("ftp://gitea.example/x")).toBe(false);
    expect(isSafeHttpUrl("not a url")).toBe(false);
    expect(isSafeHttpUrl("http://")).toBe(false);
  });
});
