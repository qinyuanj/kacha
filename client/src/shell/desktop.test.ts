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
import { PortError, portFailureOf } from "./port";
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
    await b.gateway.readApiKey();
    await b.gateway.downloadToFile({ url: "http://gw/v.mp4", target_path: "C:/data/2026-12-11/t1/result.mp4" });
    await b.gateway.cancelDownload("dl-1");
    await b.usage.usage();
    await b.update?.check();
    await b.diagnostics.export();
    await b.diagnostics.pack();
    b.diagnostics.log("system", { a: "1" });
    await b.feedback.authStatus();
    await b.feedback.contributors();
    await b.dataRoot.status();
    const names = runtime.call.mock.calls.map((c) => c[0]);
    expect(names).toEqual(expect.arrayContaining(["Shell.Info", "Shell.SetTheme", "Local.ReadBoard", "Local.PickVideo", "Local.OpenTaskDir", "Clipboard.Read", "Pack.Export", "Gateway.ReadApiKey", "Gateway.DownloadToFile", "Gateway.CancelDownload", "Usage.Usage", "Update.Check", "Diagnostics.Export", "Diagnostics.Bundle", "Diagnostics.Log", "Feedback.AuthStatus", "Feedback.Contributors", "Storage.Status"]));
    runtime.call.mockRejectedValueOnce(new Error("ignore"));
    b.diagnostics.log("system", {});
  });

  it("feedback.contributors 透传实时贡献者，并在 RPC 异常或非法返回时静默回退空数组", async () => {
    const bridge = makeBridge();
    const { port } = await createDesktopPort(bridge);
    expect((await port.feedback.authStatus()).authorized).toBe(true);
    expect((await port.feedback.authStart()).ok).toBe(true);
    await port.feedback.authReset();
    expect(await port.feedback.contributors()).toEqual(["实时画师"]);

    vi.mocked(bridge.feedback.contributors).mockRejectedValueOnce(new Error("offline"));
    expect(await port.feedback.contributors()).toEqual([]);

    vi.mocked(bridge.feedback.contributors).mockResolvedValueOnce(null as unknown as string[]);
    expect(await port.feedback.contributors()).toEqual([]);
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
    expect(await port.core.settingsPorts.readApiKey()).toBe("sk-1");
    await port.core.settingsPorts.writeApiKey("k");
    await port.core.settingsPorts.deleteApiKey();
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
