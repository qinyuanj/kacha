import { describe, expect, it } from "vitest";
import { emptySnapshot, type UpdatePhase } from "./update";
import { IDLE_AUTO_VIEW } from "./updateAutoInstall";
import { manualDownloadUrl, updateButtonView, updateSectionView, updateStatusView, updateToolbarView } from "./updateView";

const snap = (phase: UpdatePhase, patch: Partial<ReturnType<typeof emptySnapshot>> = {}) => ({ ...emptySnapshot(), phase, ...patch });
const page = "http://lzxsvn:3000/qinyuanj/kacha-cd/releases/tag/v2.0.0";

describe("更新切片视图投影", () => {
  it("只有可操作阶段显示顶栏更新提示，倒计时期间允许稍后", () => {
    for (const p of ["available", "downloading", "ready", "installing"] as UpdatePhase[]) {
      expect(updateStatusView({ snapshot: snap(p), auto: IDLE_AUTO_VIEW }).visible).toBe(true);
      expect(updateButtonView(snap(p), "1.8.6", true).tone).toBe("action");
    }
    for (const p of ["disabled", "idle", "checking", "up_to_date", "error"] as UpdatePhase[]) {
      expect(updateStatusView({ snapshot: snap(p), auto: IDLE_AUTO_VIEW }).visible).toBe(false);
      expect(updateButtonView(snap(p), "1.8.6", true).tone).toBe("neutral");
    }
    expect(updateStatusView({ snapshot: snap("ready"), auto: { ...IDLE_AUTO_VIEW, counting: true } }).canDefer).toBe(true);
    expect(updateStatusView({ snapshot: snap("ready"), auto: IDLE_AUTO_VIEW }).canDefer).toBe(false);
  });

  it("版本按钮在能力关闭时明确不可用并保持中性色", () => {
    expect(updateButtonView(snap("available"), "1.8.6", false)).toEqual({ label: "1.8.6", tone: "neutral", status: "自动更新尚不可用" });
    expect(updateButtonView(snap("available"), "1.8.6", true).status).toContain("发现新版本");
  });

  it("设置区视图在准备中同时禁用检查与安装并透传错误", () => {
    expect(updateSectionView({ snapshot: snap("ready", { verified: true, installable: true }), preparing: true, prepareError: "busy" })).toMatchObject({
      canCheck: false, canInstall: false, preparing: true, prepareError: "busy",
    });
    expect(updateSectionView({ snapshot: snap("available"), preparing: false, prepareError: "" })).toMatchObject({ canCheck: true, canInstall: false });
  });

  it("手动下载只接受桌面服务给出的 http(s) 发布页，准备中或非失败态不露出", () => {
    expect(manualDownloadUrl(snap("error", { error: "net", page_url: page }), "", false)).toBe(page);
    expect(manualDownloadUrl(snap("error", { error: "net", page_url: page }), "", true)).toBe("");
    expect(manualDownloadUrl(snap("error", { error: "net", page_url: "file:///C:/evil.exe" }), "", false)).toBe("");
    expect(manualDownloadUrl(snap("error", { error: "net", page_url: "javascript:alert(1)" }), "", false)).toBe("");
    expect(manualDownloadUrl(snap("idle", { page_url: page }), "", false)).toBe("");
    expect(manualDownloadUrl(snap("ready", { page_url: page }), "替换失败", false)).toBe(page);
  });

  it("工具栏视图组合安装入口、可安装状态、错误原因与受信手动下载", () => {
    expect(updateToolbarView({ snapshot: snap("ready", { verified: true, installable: true }), preparing: false, prepareError: "", installError: "", updateEnabled: true })).toMatchObject({
      showInstall: true, canInstall: true, manualUrl: "",
    });
    expect(updateToolbarView({ snapshot: snap("installing"), preparing: true, prepareError: "busy", installError: "", updateEnabled: true })).toMatchObject({
      canInstall: false, reason: "busy",
    });
    expect(updateToolbarView({ snapshot: snap("ready", { error: "安装失败，可重试", page_url: page }), preparing: false, prepareError: "", installError: "", updateEnabled: true })).toMatchObject({
      reason: "安装失败，可重试", manualUrl: page,
    });
    expect(updateToolbarView({ snapshot: snap("ready", { verified: true, installable: true, page_url: page }), preparing: false, prepareError: "", installError: "", updateEnabled: false })).toMatchObject({
      showInstall: false, manualUrl: "",
    });
  });
});
