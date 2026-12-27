// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { base64Of } from "../core/base64";
import { PNG_1X1 } from "../core/testing/png";

const runtime = vi.hoisted(() => ({ isMyGo: vi.fn(() => true), call: vi.fn() }));
vi.mock("mygo-runtime", () => ({ isMyGo: runtime.isMyGo, call: runtime.call }));

import { createDesktopPort } from "./desktop";
import { mygoBridge } from "./desktopBridge";
import { clipboardContentOf, extensionOf } from "./desktopClipboard";
import { servedFileUrl, updateSnapshotOf } from "./desktopStores";
import { PortError, portFailureOf, type FeedbackAuthStart, type FeedbackAuthStatus } from "./port";
import { createFakePort } from "./testing/fakePort";
import { makeBridge, TEST_INFO as INFO } from "./testing/portContracts";

beforeEach(() => {
  runtime.isMyGo.mockReset().mockReturnValue(true);
  runtime.call.mockReset().mockResolvedValue(INFO);
});

describe("port / bridge / boot", () => {
  it("portFailureOf 保留 PortError 并把普通异常折成 failed", () => {
    const err = new PortError({ kind: "conflict", code: "c", message: "m", status: 409 });
    expect(portFailureOf(err)).toEqual({ kind: "conflict", code: "c", message: "m", status: 409 });
    expect(portFailureOf(new Error("boom"))).toEqual({ kind: "failed", code: "unknown", message: "boom", status: 0 });
  });

  it("mygoBridge 映射各 Go 服务绑定名与覆盖方法", async () => {
    const b = mygoBridge();
    await b.info();
    await b.setTheme?.("dark");
    await b.local.readBoard("a");
    await b.local.pickVideo();
    await b.local.openTaskDir("C:/data/2026-12-11/t1/result.mp4");
    await b.clipboard.read();
    await b.pack.exportPack("t", { texts: [], task_dirs: [], files: [], omitted: [] }, true);
    await b.gateway.hasApiKey("openai");
    await b.gateway.writeApiKeyForSource("openai", "sk-new");
    await b.gateway.deleteApiKeyForSource("openai");
    await b.gateway.applySourceSettings({ write_settings: true, settings_text: "{}", changes: [], prefixes: ["lzxsvn"] });
    await b.gateway.requestForSource("http://gw/v1/models", "GET", {}, "", "openai", "");
    await b.gateway.downloadToFile({ url: "http://gw/v.mp4", target_path: "C:/data/2026-12-11/t1/result.mp4" });
    await b.gateway.cancelDownload("dl-1");
    await b.usage.usage();
    await b.update?.check();
    await b.diagnostics.export();
    await b.diagnostics.pack();
    b.diagnostics.log("system", { a: "1" });
    await b.feedback.authStatus();
    await b.dataRoot.status();
    const names = runtime.call.mock.calls.map((c) => c[0]);
    expect(names).toEqual(expect.arrayContaining(["Shell.Info", "Shell.SetTheme", "Local.ReadBoard", "Local.PickVideo", "Local.OpenTaskDir", "Clipboard.Read", "Pack.Export", "Gateway.HasApiKey", "Gateway.WriteApiKeyForSource", "Gateway.DeleteApiKeyForSource", "Gateway.ApplySourceSettings", "Gateway.RequestForSource", "Gateway.DownloadToFile", "Gateway.CancelDownload", "Usage.Usage", "Update.Check", "Diagnostics.Export", "Diagnostics.Bundle", "Diagnostics.Log", "Feedback.AuthStatus", "Storage.Status"]));
    expect(names).not.toContain("Gateway.ReadApiKey");
    runtime.call.mockRejectedValueOnce(new Error("ignore"));
    b.diagnostics.log("system", {});
  });

  it("mygoBridge 经底层 Feedback.Contributors RPC 回执把实时贡献者按原序交给端口调用者", async () => {
    const transportReceipt = ["回执画师甲", "回执画师乙"];
    runtime.call.mockImplementation((method: string) => {
      if (method === "Shell.Info") return Promise.resolve(INFO);
      if (method === "Feedback.Contributors") return Promise.resolve(transportReceipt);
      return Promise.reject(new Error(`unexpected rpc: ${method}`));
    });
    const { port } = await createDesktopPort(mygoBridge());
    // 期望数组与交给底层 transport 的可变数组独立，防止原地改写回执绕过断言。
    await expect(port.feedback.contributors()).resolves.toEqual(["回执画师甲", "回执画师乙"]);
    expect(runtime.call.mock.calls.filter(([method]) => method === "Feedback.Contributors")).toEqual([["Feedback.Contributors"]]);
  });

  it("feedback 授权状态与开始回执按真实边界完整透传，authReset 等待底层复位完成", async () => {
    const bridge = makeBridge();
    // 夹具对照 desktop/internal/feedbackservice 与 feedbackauth 的真实可发生回执：已授权且非 pending 才带用户身份，开始成功才带授权地址。
    const statusCases: Array<{ label: string; input: FeedbackAuthStatus; expected: FeedbackAuthStatus }> = [
      {
        label: "已授权带身份",
        input: { authorized: true, pending: false, message: "已完成授权", user_id: 42, user_name: "测试画师" },
        expected: { authorized: true, pending: false, message: "已完成授权", user_id: 42, user_name: "测试画师" },
      },
      {
        label: "授权等待中",
        input: { authorized: false, pending: true, message: "等待浏览器完成授权" },
        expected: { authorized: false, pending: true, message: "等待浏览器完成授权" },
      },
      {
        label: "未授权失败回执",
        input: { authorized: false, pending: false, message: "授权失败，请重试" },
        expected: { authorized: false, pending: false, message: "授权失败，请重试" },
      },
    ];
    const startCases: Array<{ label: string; input: FeedbackAuthStart; expected: FeedbackAuthStart }> = [
      {
        label: "授权开始成功带测试地址",
        input: { ok: true, url: "https://auth.example.invalid/start?state=case-1", message: "正在打开授权页" },
        expected: { ok: true, url: "https://auth.example.invalid/start?state=case-1", message: "正在打开授权页" },
      },
      {
        label: "授权开始失败无地址",
        input: { ok: false, url: "", message: "回调端口暂时不可用" },
        expected: { ok: false, url: "", message: "回调端口暂时不可用" },
      },
    ];
    let releaseReset!: () => void;
    const authReset = vi.fn(() => new Promise<void>((resolve) => {
      releaseReset = resolve;
    }));
    bridge.feedback.authReset = authReset;
    const { port } = await createDesktopPort(bridge);

    for (const c of statusCases) {
      vi.mocked(bridge.feedback.authStatus).mockResolvedValueOnce({ ...c.input });
      expect(await port.feedback.authStatus(), c.label).toEqual(c.expected);
    }
    expect(bridge.feedback.authStatus).toHaveBeenCalledTimes(statusCases.length);

    for (const c of startCases) {
      vi.mocked(bridge.feedback.authStart).mockResolvedValueOnce({ ...c.input });
      expect(await port.feedback.authStart(), c.label).toEqual(c.expected);
    }
    expect(bridge.feedback.authStart).toHaveBeenCalledTimes(startCases.length);

    let settled = false;
    const resetPromise = port.feedback.authReset();
    resetPromise.then(() => { settled = true; }, () => { settled = true; });
    expect(authReset).toHaveBeenCalledTimes(1);
    // 跨过真实事件循环宏任务以排空任意微任务链，证实底层仍待决时不会提前完成。
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);

    releaseReset();
    await expect(resetPromise).resolves.toBeUndefined();
    expect(settled).toBe(true);

    let rejectReset!: (reason?: unknown) => void;
    authReset.mockImplementationOnce(() => new Promise<void>((_resolve, reject) => {
      rejectReset = reject;
    }));
    let failureSettled = false;
    const failingReset = port.feedback.authReset();
    failingReset.then(() => { failureSettled = true; }, () => { failureSettled = true; });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(failureSettled).toBe(false);
    rejectReset(new Error("reset failed"));
    await expect(failingReset).rejects.toThrow("reset failed");
    expect(failureSettled).toBe(true);
  });

  it("feedback.contributors 在 RPC 返回非法值时静默过滤或回退空数组", async () => {
    const bridge = makeBridge();
    const { port } = await createDesktopPort(bridge);
    vi.mocked(bridge.feedback.contributors).mockResolvedValueOnce(null as unknown as string[]);
    expect(await port.feedback.contributors()).toEqual([]);
    vi.mocked(bridge.feedback.contributors).mockResolvedValueOnce(["有效画师", 42, null] as unknown as string[]);
    expect(await port.feedback.contributors()).toEqual(["有效画师"]);
  });

  it("desktopBoot 缺少 MyGo 时拒绝，就绪后缓存端口", async () => {
    vi.resetModules();
    const { bootDesktop, selectShellPort } = await import("./desktopBoot");
    runtime.isMyGo.mockReturnValueOnce(false);
    await expect(bootDesktop()).rejects.toThrow("MyGo");
    runtime.isMyGo.mockReturnValue(true);
    const port1 = await selectShellPort();
    const port2 = await selectShellPort();
    expect(port1).toBe(port2);
  });
});

describe("内存壳端口替身与 Go 来源设置同形", () => {
  const TEAM = { prefix: "lzxsvn", base_url: "http://lzxsvn:3001", protocol: "openai-compatible" } as const;
  const OPENAI = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-standard" } as const;
  const RELAY = { prefix: "relay", base_url: "https://relay.example/v1", protocol: "openai-compatible" } as const;
  const settingsText = (sources: readonly unknown[] = [TEAM, OPENAI], extra: Record<string, unknown> = {}): string =>
    JSON.stringify({ format_version: 1, base_url: TEAM.base_url, ...extra, model_sources: sources });

  it("has/write/delete/revision 统一校验前缀；空串等同删除，空白密钥与 Go 一样按非空保存", async () => {
    const port = createFakePort({ configuredSources: ["lzxsvn", "openai"] });
    const settings = port.core.settingsPorts;
    for (const bad of ["", "OpenAI", "open_ai", "-openai", "openai-", "openai--x", "../escape", "a/b"]) {
      await expect(settings.hasApiKey!(bad), bad).rejects.toMatchObject({ kind: "failed", code: "local" });
      await expect(settings.writeApiKeyForSource!(bad, "sk-bad"), bad).rejects.toMatchObject({ kind: "failed", code: "local" });
      await expect(settings.deleteApiKeyForSource!(bad), bad).rejects.toMatchObject({ kind: "failed", code: "local" });
      await expect(settings.credentialRevision!(bad), bad).rejects.toMatchObject({ kind: "failed", code: "local" });
    }
    expect(await settings.hasApiKey!("lzxsvn")).toBe(true);
    expect(await settings.hasApiKey!("openai")).toBe(true);
    const initial = await settings.credentialRevision!("openai");
    expect(initial).toMatch(/^fake-rev:openai:/);
    expect(await settings.credentialRevision!("openai")).toBe(initial);

    await settings.writeApiKeyForSource!("openai", "");
    expect(await settings.hasApiKey!("openai")).toBe(false);
    expect(await settings.credentialRevision!("openai")).toBe("");
    // WriteApiKeyForSource("") 在 Go 里走 Save/Delete 内部删除，不会另发 DeleteApiKeyForSource RPC。
    expect(port.calls.deleteApiKeyForSource).toEqual([]);
    await settings.writeApiKeyForSource!("openai", "   ");
    expect(await settings.hasApiKey!("openai")).toBe(true);
    const whitespaceRevision = await settings.credentialRevision!("openai");
    expect(whitespaceRevision).toMatch(/^fake-rev:openai:/);
    expect(whitespaceRevision).not.toBe(initial);
    await settings.deleteApiKeyForSource!("openai");
    expect(await settings.hasApiKey!("openai")).toBe(false);
    expect(await settings.credentialRevision!("openai")).toBe("");
    await settings.writeApiKeyForSource!("openai", "sk-again");
    const again = await settings.credentialRevision!("openai");
    expect(again).toMatch(/^fake-rev:openai:/);
    expect(again).not.toBe(whitespaceRevision);
    expect(port.calls.writeApiKeyForSource).toContainEqual({ prefix: "openai", key: "" });
    expect(port.calls.deleteApiKeyForSource).toEqual(["openai"]);
  });

  it("applySourceSettings 先验证全部输入：非法前缀、未知 action、无效设置都不产生部分写入", async () => {
    const port = createFakePort({ configuredSources: ["lzxsvn", "openai"] });
    const settings = port.core.settingsPorts;
    const initial = await settings.credentialRevision!("openai");
    const writtenSettings: string[] = [];
    settings.writeSettings = async (text) => { writtenSettings.push(text); };

    const invalidSettings = [
      "", "   ", "not json", "[]", "null", "42", "{}",
      settingsText([TEAM], { format_version: 2 }),
      JSON.stringify({ format_version: 1, model_sources: "nope" }),
      JSON.stringify({ format_version: 1, model_sources: [TEAM, 7] }),
      settingsText([]),
      settingsText([OPENAI]),
      settingsText([OPENAI, TEAM]),
      settingsText([TEAM, OPENAI, OPENAI]),
      settingsText([TEAM, { ...OPENAI, protocol: "anthropic" }]),
      settingsText([TEAM, { ...OPENAI, base_url: "" }]),
      settingsText([TEAM, { ...OPENAI, base_url: "ftp://relay.example/v1" }]),
      settingsText([TEAM, { ...OPENAI, base_url: "https:///v1" }]),
      settingsText([TEAM, { ...OPENAI, base_url: "http://api.openai.com/v1" }]),
      settingsText([TEAM, { ...OPENAI, base_url: "https://user:pass@example.com/v1" }]),
      settingsText([TEAM, { ...OPENAI, base_url: "https://example.com/v1?token=1" }]),
      settingsText([TEAM, { ...OPENAI, base_url: "https://example.com/v1#fragment" }]),
      settingsText([TEAM, { ...OPENAI, base_url: "https://example.com/v1/../v2" }]),
      settingsText([TEAM, { ...OPENAI, base_url: "https://example.com/v1\\\\v2" }]),
    ];
    for (const text of invalidSettings) {
      await expect(settings.applySourceSettings!({
        writeSettings: true, settingsText: text,
        changes: [{ prefix: "openai", action: "replace", key: "sk-new" }], prefixes: ["openai"],
      }), text).rejects.toMatchObject({ kind: "failed", code: "local" });
    }

    await expect(settings.applySourceSettings!({
      writeSettings: false, settingsText: "ignored when not writing",
      changes: [
        { prefix: "openai", action: "replace", key: "sk-new" },
        { prefix: "Bad_Prefix", action: "replace", key: "sk-bad" },
      ],
      prefixes: ["openai"],
    })).rejects.toMatchObject({ kind: "failed", code: "local" });
    await expect(settings.applySourceSettings!({
      writeSettings: false, settingsText: "",
      changes: [{ prefix: "openai", action: "explode" as never, key: "sk-new" }],
      prefixes: ["openai"],
    })).rejects.toMatchObject({ kind: "failed", code: "local" });
    await expect(settings.applySourceSettings!({
      writeSettings: false, settingsText: "",
      changes: [{ prefix: "openai", action: "replace", key: "sk-new" }],
      prefixes: ["Bad_Prefix"],
    })).rejects.toMatchObject({ kind: "failed", code: "local" });

    expect(writtenSettings).toEqual([]);
    expect(port.calls.writeApiKeyForSource).toEqual([]);
    expect(port.calls.deleteApiKeyForSource).toEqual([]);
    expect(await settings.hasApiKey!("openai")).toBe(true);
    expect(await settings.credentialRevision!("openai")).toBe(initial);
  });

  it("applySourceSettings 复现 Go 的重复/空白变更规范化，并为显式与设置声明的全部前缀返回 configured/revisions", async () => {
    const port = createFakePort({ configuredSources: ["lzxsvn"] });
    const settings = port.core.settingsPorts;
    const text = settingsText([TEAM, OPENAI, RELAY]);
    const written: string[] = [];
    settings.writeSettings = async (value) => { written.push(value); };
    const committed = await settings.applySourceSettings!({
      writeSettings: true,
      settingsText: text,
      changes: [
        { prefix: "openai", action: "replace", key: "sk-first" },
        { prefix: "openai", action: "replace", key: "sk-second" },
        { prefix: "openai", action: "replace", key: "   " },
        { prefix: "relay", action: "replace", key: "sk-relay" },
        { prefix: "relay", action: "delete" },
        { prefix: "ghost", action: "delete" },
      ],
      prefixes: ["lzxsvn"],
    });
    expect(committed).toEqual({
      settingsWritten: true,
      configured: { lzxsvn: true, openai: true, relay: false },
      revisions: { lzxsvn: "fake-rev:lzxsvn:0", openai: "fake-rev:openai:1", relay: "" },
    });
    expect(written).toEqual([text]);
    expect(port.calls.writeApiKeyForSource).toEqual([{ prefix: "openai", key: "sk-second" }]);
    expect(port.calls.deleteApiKeyForSource).toEqual(["relay", "ghost"]);

    const blankPort = createFakePort({ configuredSources: ["lzxsvn", "openai"] });
    const blankSettings = blankPort.core.settingsPorts;
    const before = await blankSettings.credentialRevision!("openai");
    const blankResult = await blankSettings.applySourceSettings!({
      writeSettings: false,
      settingsText: "invalid text is ignored when writeSettings=false",
      changes: [{ prefix: "openai", action: "replace", key: "   " }],
      prefixes: ["openai"],
    });
    expect(blankResult).toEqual({ settingsWritten: false, configured: { openai: true }, revisions: { openai: before } });
    expect(blankPort.calls.writeApiKeyForSource).toEqual([]);
    expect(blankPort.calls.deleteApiKeyForSource).toEqual([]);
    expect(await blankSettings.hasApiKey!("openai")).toBe(true);
  });

  it("applySourceSettings 写盘失败时回滚已替换/删除/新建的凭据、修订与调用记录", async () => {
    const port = createFakePort({ configuredSources: ["lzxsvn", "openai", "gone"] });
    const settings = port.core.settingsPorts;
    const before = {
      lzxsvn: await settings.credentialRevision!("lzxsvn"),
      openai: await settings.credentialRevision!("openai"),
      gone: await settings.credentialRevision!("gone"),
    };
    settings.writeSettings = async () => { throw new Error("disk full on settings"); };
    await expect(settings.applySourceSettings!({
      writeSettings: true,
      settingsText: settingsText([TEAM, OPENAI, { prefix: "fresh", base_url: "https://fresh.example/v1", protocol: "openai-compatible" }]),
      changes: [
        { prefix: "lzxsvn", action: "replace", key: "sk-team-new" },
        { prefix: "openai", action: "delete" },
        { prefix: "fresh", action: "replace", key: "sk-fresh-new" },
      ],
      prefixes: ["lzxsvn", "openai", "fresh"],
    })).rejects.toMatchObject({ kind: "failed", code: "local", message: expect.stringContaining("disk full on settings") });
    expect(await settings.hasApiKey!("lzxsvn")).toBe(true);
    expect(await settings.hasApiKey!("openai")).toBe(true);
    expect(await settings.hasApiKey!("gone")).toBe(true);
    expect(await settings.hasApiKey!("fresh")).toBe(false);
    expect(await settings.credentialRevision!("lzxsvn")).toBe(before.lzxsvn);
    expect(await settings.credentialRevision!("openai")).toBe(before.openai);
    expect(await settings.credentialRevision!("gone")).toBe(before.gone);
    expect(port.calls.writeApiKeyForSource).toEqual([]);
    expect(port.calls.deleteApiKeyForSource).toEqual([]);
    // 回滚后下一次真实提交重新从旧修订递增，不能沿用失败尝试消耗的序号。
    settings.writeSettings = async () => undefined;
    const retried = await settings.applySourceSettings!({
      writeSettings: true,
      settingsText: settingsText([TEAM, OPENAI]),
      changes: [{ prefix: "lzxsvn", action: "replace", key: "sk-team-new" }],
      prefixes: ["lzxsvn", "openai"],
    });
    expect(retried.revisions?.["lzxsvn"]).toBe("fake-rev:lzxsvn:1");
    expect(retried.revisions?.["openai"]).toBe(before.openai);
  });
});

describe("标准内存壳端口替身反馈授权复位", () => {
  it("无选项时立即兑现，注入待决或失败时原样等待底层 Promise、原样拒绝并保留调用计数", async () => {
    const defaultPort = createFakePort();
    await expect(defaultPort.feedback.authReset()).resolves.toBeUndefined();
    expect(defaultPort.calls.feedbackAuthReset).toBe(1);

    let releaseReset!: () => void;
    const pendingReset = new Promise<void>((resolve) => { releaseReset = resolve; });
    let rejectReset!: (reason?: unknown) => void;
    const failingResetPromise = new Promise<void>((_resolve, reject) => { rejectReset = reject; });
    const injected = vi.fn()
      .mockImplementationOnce(() => pendingReset)
      .mockImplementationOnce(() => failingResetPromise);
    const port = createFakePort({ feedbackAuthReset: injected });

    let settled = false;
    const resetPromise = port.feedback.authReset();
    resetPromise.then(() => { settled = true; }, () => { settled = true; });
    expect(injected).toHaveBeenCalledTimes(1);
    expect(port.calls.feedbackAuthReset).toBe(1);
    // 跨过真实事件循环宏任务，确认底层仍待决时替身不会提前兑现。
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(settled).toBe(false);
    releaseReset();
    await expect(resetPromise).resolves.toBeUndefined();
    expect(settled).toBe(true);

    const failure = new Error("reset failed");
    let failureSettled = false;
    const failingReset = port.feedback.authReset();
    failingReset.then(() => { failureSettled = true; }, () => { failureSettled = true; });
    expect(injected).toHaveBeenCalledTimes(2);
    expect(port.calls.feedbackAuthReset).toBe(2);
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    expect(failureSettled).toBe(false);
    rejectReset(failure);
    await expect(failingReset).rejects.toBe(failure);
    expect(failureSettled).toBe(true);
  });
});

describe("desktopStores / desktopClipboard / createDesktopPort", () => {
  it("servedFileUrl 与 clipboard 转换覆盖全部路径与扩展名", () => {
    expect(servedFileUrl("C:\\data", "C:\\data\\画板\\a b.png")).toBe("http://kacha.localhost/%E7%94%BB%E6%9D%BF/a%20b.png");
    expect(servedFileUrl("C:/data", "C:/data")).toBe("http://kacha.localhost/");
    expect(servedFileUrl("C:/data", "D:/other/a.png")).toBe("file:///D:/other/a.png");
    expect(extensionOf(new File([], "a.jpg", { type: "image/jpeg" }))).toBe("jpg");
    expect(extensionOf(new File([], "a.webp", { type: "image/webp" }))).toBe("webp");
    expect(extensionOf(new File([], "a.gif", { type: "image/gif" }))).toBe("gif");
    expect(extensionOf(new File([], "a.bin", { type: "application/octet-stream" }))).toBe("png");
    expect(clipboardContentOf({ kind: "images", text: "", images: [base64Of(PNG_1X1)], reason: "files", formats: [] })).toMatchObject({ kind: "images", text: null, reason: "files", readFailureCount: 1 });
    expect(clipboardContentOf({ kind: "weird", text: "t", images: [], reason: "weird", formats: [] })).toMatchObject({ kind: "unsupported", text: "t", reason: "failed", readFailureCount: 0 });
    expect(updateSnapshotOf({ phase: "unknown", current: "", version: "", notes: "", page_url: "", downloaded: 0, total: 0, verified: false, installable: false, error: "", checked_at: "" }).phase).toBe("error");
  });

  it("board / file / meta / media / gateway / usage / update / dataRoot / ui 接线完整", async () => {
    const bridge = makeBridge();
    const { port } = await createDesktopPort(bridge);

    // board + file + meta
    expect((await port.board.read("p")).version).toBe("v1");
    await port.board.write("p", "{}", { version: "v1", createOnly: true });
    await port.board.rename("a", "b", "v1");
    await port.board.renameText("a", "b", "{}", "v1");
    await port.board.remove("a", "v1");
    await port.board.archive("a", "b", "v1");
    await port.board.unarchive("a", "b");
    expect(await port.board.listNames("d")).toEqual(["a.ugcboard.json"]);
    expect((await port.board.list()).boards[0].path.replace(/\\/g, "/")).toBe("C:/data/画板/a.ugcboard.json");
    expect(await port.files.readFile("a")).toEqual(PNG_1X1);
    vi.mocked(bridge.local.readFile).mockRejectedValueOnce(new Error("missing: open remote.json: file not found"));
    await expect(port.files.readFile("remote.json")).rejects.toMatchObject({ kind: "missing", code: "missing" });
    await port.files.writeNewFile("a", PNG_1X1);
    expect(await port.files.isFile("a")).toBe(true);
    expect(await port.files.listDir("d")).toEqual([{ name: "x.png", is_dir: false }]);
    expect(await port.files.sha256("a")).toBe("sha1");
    expect((await port.files.inspectImage("a")).width).toBe(1);
    expect(await port.meta.readSettings()).toBeNull();
    expect(await port.meta.readUiState()).toBe('{"active_board":null}');
    await port.meta.writeSettings("{}");
    await port.meta.writeUiState("{}");
    expect(await port.meta.readModelsCache()).toBeNull();
    await port.meta.writeModelsCache("{}");
    expect(await port.meta.readCapabilityOverride()).toBeNull();

    // media + clipboard + save
    expect(port.media.imageUrl("C:/data/a.png")).toBe("http://kacha.localhost/a.png");
    expect(port.media.thumbUrl("C:/data/a.png")).toBe("http://kacha.localhost/a.png");
    expect((await port.media.pickImages(true)).length).toBe(1);
    expect(await port.media.pickVideo()).toEqual({ path: "导入参考图/v.mp4", name: "v.mp4", sha256: "sha-v" });
    vi.mocked(bridge.local.pickVideo).mockResolvedValueOnce({ ok: false, kind: "cancelled", message: "已取消", version: "", path: "", name: "", sha256: "" });
    expect(await port.media.pickVideo()).toBeNull();
    vi.mocked(bridge.local.pickVideo).mockResolvedValueOnce({ ok: false, kind: "invalid", message: "不支持的视频格式", version: "", path: "", name: "", sha256: "" });
    await expect(port.media.pickVideo()).rejects.toMatchObject({ kind: "invalid" });
    const refFile = new File([PNG_1X1], "x.png", { type: "image/png" });
    expect((await port.media.uploadReference(refFile)).path).toContain("导入参考图/");
    // uploadReference 去重与非 alreadyExists 错误
    vi.mocked(bridge.local.writeNewFileBase64).mockResolvedValueOnce({ ok: false, kind: "alreadyExists", message: "exists", version: "" });
    await port.media.uploadReference(refFile);
    vi.mocked(bridge.local.writeNewFileBase64).mockResolvedValueOnce({ ok: false, kind: "invalid", message: "bad", version: "" });
    await expect(port.media.uploadReference(refFile)).rejects.toMatchObject({ kind: "invalid" });

    expect((await port.media.readClipboard())?.kind).toBe("text");
    await port.media.copyText("hi");
    vi.mocked(bridge.clipboard.writeText).mockResolvedValueOnce({ ok: false, kind: "failed", message: "" });
    await expect(port.media.copyText("hi")).rejects.toMatchObject({ kind: "failed" });
    expect(await port.media.copyImage("p")).toEqual({ ok: true });
    vi.mocked(bridge.clipboard.copyImage).mockResolvedValueOnce({ ok: false, kind: "unsupported", message: "", container: "tiff", bytes: 0 });
    expect(await port.media.copyImage("p", "tiff")).toEqual({ ok: false, reason: "unsupported", detail: "tiff" });
    vi.mocked(bridge.clipboard.copyImage).mockResolvedValueOnce({ ok: false, kind: "other", message: "", bytes: 0 });
    expect(await port.media.copyImage("p")).toEqual({ ok: false, reason: "failed" });
    expect(await port.media.saveCopyAs("p")).toEqual({ kind: "saved" });
    vi.mocked(bridge.local.saveResult).mockResolvedValueOnce({ ok: false, kind: "cancelled", message: "", version: "" });
    expect(await port.media.downloadImage("p")).toEqual({ kind: "cancelled" });
    vi.mocked(bridge.local.saveCopyAs).mockResolvedValueOnce({ ok: false, kind: "missing", message: "gone", version: "" });
    await expect(port.media.saveCopyAs("p")).rejects.toMatchObject({ kind: "missing" });
    await port.media.openTaskDir("C:/data/2026-12-11/t1/result.mp4");
    vi.mocked(bridge.local.openTaskDir).mockResolvedValueOnce({ ok: false, kind: "missing", message: "目录不存在", version: "" });
    await expect(port.media.openTaskDir("C:/data/2026-12-11/missing/result.mp4")).rejects.toMatchObject({ kind: "missing" });

    // gateway + core
    expect(await port.core.settingsPorts.hasApiKey?.("openai")).toBe(true);
    await port.core.settingsPorts.writeApiKeyForSource?.("openai", "k");
    await port.core.settingsPorts.deleteApiKeyForSource?.("openai");
    expect(await port.core.settingsPorts.defaultBaseUrl()).toMatch(/^https?:\/\//);
    const resp = await port.core.runDeps.fetch("http://gw/v1", { method: "GET", headers: {} });
    expect(resp.headers.get("content-type")).toBe("application/json");
    expect(resp.headers.get("Content-Type")).toBe("application/json");
    expect(resp.headers.get("missing")).toBeNull();
    expect(await resp.text()).toBe('{"ok":true}');
    expect(new Uint8Array(await resp.arrayBuffer()).length).toBeGreaterThan(0);
    vi.mocked(bridge.gateway.request).mockResolvedValueOnce({ status: 200, headers: {}, body: "", body_base64: base64Of(PNG_1X1) });
    const bin = await port.core.runDeps.fetch("http://gw/img", { method: "GET", headers: {} });
    expect(new Uint8Array(await bin.arrayBuffer())).toEqual(PNG_1X1);

    // downloadToFile 透传、错误映射、预取消与进行中取消转发
    const dlRes = await port.core.runDeps.downloadToFile({
      url: "https://cdn.example/v.mp4",
      targetPath: "C:/data/2026-12-11/20261211T120000Z-abcdef01/result.mp4",
      headers: { Accept: "video/mp4" },
      maxBytes: 64 * 1024 * 1024,
    });
    expect(dlRes).toEqual({ bytes: 1024, format: "mp4", status: 200 });
    expect(bridge.gateway.downloadToFile).toHaveBeenCalledWith(expect.objectContaining({
      url: "https://cdn.example/v.mp4",
      target_path: "C:/data/2026-12-11/20261211T120000Z-abcdef01/result.mp4",
      headers: { Accept: "video/mp4" },
      max_bytes: 64 * 1024 * 1024,
      download_id: expect.any(String),
    }));

    const kindCases: [string, string, number][] = [
      ["moving", "conflict", 0],
      ["tooLarge", "tooLarge", 200],
      ["invalid", "invalid", 0],
      ["alreadyExists", "alreadyExists", 0],
      ["cancelled", "cancelled", 0],
      ["timeout", "timeout", 0],
      ["network", "network", 0],
      ["unauthenticated", "unauthenticated", 401],
      ["forbidden", "forbidden", 403],
      ["notFound", "notFound", 404],
      ["weird", "failed", 500],
    ];
    for (const [goKind, portKind, status] of kindCases) {
      vi.mocked(bridge.gateway.downloadToFile).mockResolvedValueOnce({ ok: false, kind: goKind, message: "err-" + goKind, status });
      await expect(port.core.runDeps.downloadToFile({ url: "https://cdn.example/v.mp4", targetPath: "C:/data/2026-12-11/t/result.mp4" }))
        .rejects.toMatchObject({ kind: portKind, status });
    }

    const preAborted = new AbortController();
    preAborted.abort();
    const callsBefore = vi.mocked(bridge.gateway.downloadToFile).mock.calls.length;
    await expect(port.core.runDeps.downloadToFile({
      url: "https://cdn.example/v.mp4",
      targetPath: "C:/data/2026-12-11/t/result.mp4",
      signal: preAborted.signal,
    })).rejects.toMatchObject({ kind: "cancelled" });
    expect(vi.mocked(bridge.gateway.downloadToFile).mock.calls.length).toBe(callsBefore);

    const inflightController = new AbortController();
    let resolveInflight!: (v: { ok: boolean; kind: string; message: string }) => void;
    let capturedId = "";
    vi.mocked(bridge.gateway.downloadToFile).mockImplementationOnce((req) => {
      capturedId = req.download_id ?? "";
      return new Promise((r) => { resolveInflight = r; });
    });
    const inflightPromise = port.core.runDeps.downloadToFile({
      url: "https://cdn.example/slow.mp4",
      targetPath: "C:/data/2026-12-11/t/result.mp4",
      signal: inflightController.signal,
    });
    inflightController.abort();
    expect(bridge.gateway.cancelDownload).toHaveBeenCalledWith(capturedId);
    resolveInflight({ ok: false, kind: "cancelled", message: "已取消下载" });
    await expect(inflightPromise).rejects.toMatchObject({ kind: "cancelled" });

    const cancel = port.core.runDeps.schedule(1000, () => undefined);
    cancel();
    expect(port.core.runDeps.now()).toBeInstanceOf(Date);
    expect(port.core.settingsPorts.now()).toBeInstanceOf(Date);
    port.core.settingsPorts.log("connection", { ok: true, n: 1, nil: null, obj: { a: 1 } });

    // usage / update / dataRoot / ui
    expect((await port.usage.usage()).limit_level).toBe("warn");
    vi.mocked(bridge.usage.usage).mockResolvedValueOnce({ total_bytes: 0, boards_bytes: 0, meta_bytes: 0, last_access: 0, by_date: [], unreferenced: null, unreadable_board: null, limit_bytes: null, limit_level: "" });
    expect((await port.usage.usage()).limit_level).toBeNull();
    await port.usage.cleanupUnreferenced([]);
    await port.usage.setLimit(10);
    await port.usage.recycle();
    await port.usage.restore("id");
    await port.usage.purgeExpired();
    expect((await port.update.status()).phase).toBe("idle");
    await port.update.check();
    await port.update.install();
    expect((await port.dataRoot.status()).root).toBe("C:/data");
    expect(await port.dataRoot.pick()).toBe("D:/new");
    expect((await port.dataRoot.move("D:/new")).files).toBe(2);
    vi.mocked(bridge.dataRoot.move).mockResolvedValueOnce({ ok: false, kind: "notEmpty", message: "非空", root: "", files: 0, bytes: 0 });
    await expect(port.dataRoot.move("D:/x")).rejects.toMatchObject({ kind: "conflict" });
    vi.mocked(bridge.dataRoot.move).mockResolvedValueOnce({ ok: false, kind: "other", message: "err", root: "", files: 0, bytes: 0 });
    await expect(port.dataRoot.move("D:/x")).rejects.toMatchObject({ kind: "failed" });

    // ui + diagnostics + theme
    vi.spyOn(window, "confirm").mockReturnValue(true);
    vi.spyOn(window, "alert").mockImplementation(() => undefined);
    vi.spyOn(window, "open").mockImplementation(() => null);
    expect(await port.ui.ask("ok?")).toBe(true);
    await port.ui.message("hi");
    port.ui.openExternal("http://x");
    expect(await port.ui.version()).toBe("1.8.6");
    port.ui.log("system", { msg: "ok" });
    await port.ui.setNativeTheme("dark");
    expect(await port.ui.exportDiagnostics()).toEqual({ kind: "saved", bytes: 42 });
    vi.mocked(bridge.diagnostics.export).mockResolvedValueOnce({ ok: false, kind: "cancelled", message: "", bytes: 0 });
    expect(await port.ui.exportDiagnostics()).toEqual({ kind: "cancelled" });
    vi.mocked(bridge.diagnostics.export).mockResolvedValueOnce({ ok: false, kind: "failed", message: "", bytes: 0 });
    expect(await port.ui.exportDiagnostics()).toEqual({ kind: "failed", message: "导出诊断包失败" });
    expect(await port.ui.diagnosticsPack()).toMatchObject({ kind: "saved", name: "diag.zip" });
    vi.mocked(bridge.diagnostics.pack).mockResolvedValueOnce({ ok: false, kind: "failed", message: "bad", name: "", data: "", bytes: 0 });
    expect(await port.ui.diagnosticsPack()).toEqual({ kind: "failed", message: "bad" });

    // localRun 包装原生异常 & update 关闭分支
    vi.mocked(bridge.local.isFile).mockRejectedValueOnce(new Error("rpc fail"));
    await expect(port.files.isFile("a")).rejects.toMatchObject({ kind: "failed", message: "rpc fail" });
    const offPort = (await createDesktopPort(makeBridge({ info: async () => ({ ...INFO, features: { update: false } }) }))).port;
    expect(offPort.features.update).toBe(false);
    await expect(offPort.update.status()).rejects.toMatchObject({ kind: "unavailable" });
    await expect(offPort.update.check()).rejects.toMatchObject({ kind: "unavailable" });
    await expect(offPort.update.install()).rejects.toMatchObject({ kind: "unavailable" });
  });
});
