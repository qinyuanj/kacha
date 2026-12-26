// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";

const runtime = vi.hoisted(() => ({ isMyGo: vi.fn(() => true), call: vi.fn() }));
vi.mock("mygo-runtime", () => ({ isMyGo: runtime.isMyGo, call: runtime.call }));

import { createDesktopPort } from "./desktop";
import { mygoBridge } from "./desktopBridge";
import { makeBridge, TEST_INFO as INFO } from "./testing/portContracts";

beforeEach(() => {
  runtime.isMyGo.mockReset().mockReturnValue(true);
  runtime.call.mockReset().mockResolvedValue(INFO);
});

describe("来源感知网关桥接", () => {
  it("mygoBridge 把来源密钥状态/写入/删除/带来源与冻结来源请求映射为 Gateway.* RPC", async () => {
    const bridge = mygoBridge();
    expect(await bridge.gateway.hasApiKey("openai")).toBe(INFO);
    await bridge.gateway.sourceCredentialRevision("openai");
    await bridge.gateway.writeApiKeyForSource("openai", "sk-draft");
    await bridge.gateway.deleteApiKeyForSource("openai");
    await bridge.gateway.applySourceSettings({
      write_settings: true,
      settings_text: "{}",
      changes: [{ prefix: "openai", action: "replace", key: "sk-draft" }],
      prefixes: ["lzxsvn", "openai"],
    });
    await bridge.gateway.requestForSource("https://api.openai.com/v1/models", "GET", { Accept: "application/json" }, "", "openai", "sk-draft");
    await bridge.gateway.requestForFrozenSource(
      "https://api.openai.com/v1/models", "GET", { Accept: "application/json" }, "", "openai",
      "https://api.openai.com/v1", "rev-openai",
    );
    const calls = runtime.call.mock.calls;
    expect(calls).toEqual(expect.arrayContaining([
      ["Gateway.HasApiKey", "openai"],
      ["Gateway.SourceCredentialRevision", "openai"],
      ["Gateway.WriteApiKeyForSource", "openai", "sk-draft"],
      ["Gateway.DeleteApiKeyForSource", "openai"],
      ["Gateway.ApplySourceSettings", {
        write_settings: true,
        settings_text: "{}",
        changes: [{ prefix: "openai", action: "replace", key: "sk-draft" }],
        prefixes: ["lzxsvn", "openai"],
      }],
      ["Gateway.RequestForSource", "https://api.openai.com/v1/models", "GET", { Accept: "application/json" }, "", "openai", "sk-draft"],
      ["Gateway.RequestForFrozenSource", "https://api.openai.com/v1/models", "GET", { Accept: "application/json" }, "", "openai", "https://api.openai.com/v1", "rev-openai"],
    ]));
    // 这里只证明本次桥接调用没有发出 ReadApiKey；Gateway 绑定暴露面由 Go bound_test.go 守。
    expect(calls.map((c) => c[0])).not.toContain("Gateway.ReadApiKey");
  });

  it("fetch 有 init.source 时走 requestForSource 且只把草稿带入该次调用，无来源仍走普通 request", async () => {
    const bridge = makeBridge();
    vi.mocked(bridge.gateway.requestForSource).mockResolvedValueOnce({ status: 200, headers: {}, body: '{"data":[]}' });
    const { port } = await createDesktopPort(bridge);
    const init = { method: "GET", headers: { Accept: "application/json" }, source: { prefix: "openai", baseUrl: "https://api.openai.com/v1", draftApiKey: "sk-once" } };
    type TestInit = typeof init;
    const res = await (port.core.runDeps.fetch as unknown as (url: string, input: TestInit) => Promise<{ text(): Promise<string> }>)("https://api.openai.com/v1/v1/models", init);
    expect(await res.text()).toBe('{"data":[]}');
    expect(bridge.gateway.requestForSource).toHaveBeenCalledWith("https://api.openai.com/v1/v1/models", "GET", init.headers, "", "openai", "sk-once");
    expect(bridge.gateway.request).not.toHaveBeenCalled();

    vi.mocked(bridge.gateway.requestForFrozenSource).mockResolvedValueOnce({ status: 200, headers: {}, body: '{"data":[]}' });
    const frozenInit = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: '{"model":"gpt-image-2.6-sunburst"}',
      source: {
        prefix: "openai",
        baseUrl: "https://api.openai.com/v1",
        expectedBaseUrl: "https://api.openai.com/v1",
        expectedCredentialRevision: "rev-openai-1",
      },
    };
    await (port.core.runDeps.fetch as unknown as (url: string, input: typeof frozenInit) => Promise<unknown>)(
      "https://api.openai.com/v1/images/generations",
      frozenInit,
    );
    expect(bridge.gateway.requestForFrozenSource).toHaveBeenCalledWith(
      "https://api.openai.com/v1/images/generations",
      "POST",
      frozenInit.headers,
      frozenInit.body,
      "openai",
      "https://api.openai.com/v1",
      "rev-openai-1",
    );

    await port.core.runDeps.fetch("https://cdn.test/result.png", { method: "GET", headers: {} });
    expect(bridge.gateway.request).toHaveBeenCalledWith("https://cdn.test/result.png", "GET", {}, "");
  });

  it("downloadToFile 透传 source_prefix，密钥状态方法经 localRun 包装", async () => {
    const bridge = makeBridge();
    vi.mocked(bridge.gateway.hasApiKey).mockResolvedValueOnce(true);
    const { port } = await createDesktopPort(bridge);
    expect(await port.core.settingsPorts.hasApiKey?.("openai")).toBe(true);
    await port.core.settingsPorts.writeApiKeyForSource?.("openai", "sk-new");
    await port.core.settingsPorts.deleteApiKeyForSource?.("openai");
    expect(bridge.gateway.writeApiKeyForSource).toHaveBeenCalledWith("openai", "sk-new");
    expect(bridge.gateway.deleteApiKeyForSource).toHaveBeenCalledWith("openai");
    vi.mocked(bridge.gateway.applySourceSettings).mockResolvedValueOnce({
      settings_written: true,
      configured: { lzxsvn: true, openai: true },
      revisions: { lzxsvn: "rev-lzxsvn", openai: "rev-openai" },
    });
    const committed = await port.core.settingsPorts.applySourceSettings?.({
      writeSettings: true,
      settingsText: '{"format_version":1}',
      changes: [{ prefix: "openai", action: "replace", key: "sk-new" }, { prefix: "gone", action: "delete" }],
      prefixes: ["lzxsvn", "openai"],
    });
    expect(committed).toEqual({
      settingsWritten: true,
      configured: { lzxsvn: true, openai: true },
      revisions: { lzxsvn: "rev-lzxsvn", openai: "rev-openai" },
    });
    expect(bridge.gateway.applySourceSettings).toHaveBeenCalledWith({
      write_settings: true,
      settings_text: '{"format_version":1}',
      changes: [{ prefix: "openai", action: "replace", key: "sk-new" }, { prefix: "gone", action: "delete" }],
      prefixes: ["lzxsvn", "openai"],
    });

    await (port.core.runDeps.downloadToFile as unknown as (req: Record<string, unknown>) => Promise<unknown>)({
      url: "https://api.openai.com/v1/videos/t1/content",
      targetPath: "C:/data/2026-12-26/t/result.mp4",
      sourcePrefix: "openai",
      expectedBaseUrl: "https://api.openai.com/v1",
      expectedCredentialRevision: "rev-openai-1",
    });
    expect(bridge.gateway.downloadToFile).toHaveBeenCalledWith(
      expect.objectContaining({
        source_prefix: "openai",
        expected_base_url: "https://api.openai.com/v1",
        expected_credential_revision: "rev-openai-1",
      }),
    );
    vi.mocked(bridge.gateway.hasApiKey).mockRejectedValueOnce(new Error("rpc fail"));
    await expect(port.core.settingsPorts.hasApiKey?.("openai")).rejects.toMatchObject({ kind: "failed", message: "rpc fail" });
  });
});
