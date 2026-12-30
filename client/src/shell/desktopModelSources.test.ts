import { describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, serializeSettings, type ModelSource } from "../core/settings";
import { resumeNeedsCredentialRevision } from "../core/modelSources";
import { ModelSourcesController } from "../slices/modelSources/controller";
import { createDesktopModelSourcesHarness } from "./testing/desktopModelSourcesHarness";

const TEAM: ModelSource = { prefix: "lzxsvn", base_url: "http://lzxsvn:3001", protocol: "openai-compatible", enabled: true };
const OPENAI: ModelSource = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible", enabled: true };
const RELAY: ModelSource = { prefix: "relay", base_url: "https://relay.example/v1", protocol: "openai-compatible", enabled: true };

describe("桌面模型来源适配器", () => {
  it("冷启动按来源隔离凭据查询故障，健康来源保留配置并继续启动探测", async () => {
    const harness = createDesktopModelSourcesHarness();
    harness.seedSettings(serializeSettings({ ...DEFAULT_SETTINGS, model_sources: [TEAM, OPENAI, RELAY] }));
    await harness.port.vault.commit({
      writeSettings: false,
      settingsText: "",
      changes: [
        { prefix: "lzxsvn", action: "replace", key: "sk-team" },
        { prefix: "openai", action: "replace", key: "sk-openai" },
        { prefix: "relay", action: "replace", key: "sk-relay" },
      ],
      prefixes: ["lzxsvn", "openai", "relay"],
    });
    harness.failCredentialFact("openai", "exists");
    harness.failCredentialFact("relay", "revision");
    harness.queueProbe({ ok: true, ids: ["healthy-model"] });
    harness.queueProbe({ ok: true, ids: ["healthy-model"] });

    const controller = new ModelSourcesController(harness.port);
    await controller.start();
    await vi.waitFor(() => {
      const snapshot = controller.getSnapshot();
      expect(snapshot.sources.find((state) => state.source.prefix === "lzxsvn")?.discovery.source).toBe("live");
      expect(snapshot.sources.find((state) => state.source.prefix === "relay")?.discovery.source).toBe("live");
    });

    const byPrefix = Object.fromEntries(controller.getSnapshot().sources.map((state) => [state.source.prefix, state]));
    expect(byPrefix.lzxsvn).toMatchObject({ keyConfigured: true, discovery: { source: "live", ids: ["healthy-model"] } });
    expect(byPrefix.lzxsvn.credentialRevision).toBeTruthy();
    expect(byPrefix.openai).toMatchObject({ keyConfigured: false, credentialRevision: "", discovery: { source: "none" } });
    expect(byPrefix.relay).toMatchObject({ keyConfigured: true, credentialRevision: "", discovery: { source: "live", ids: ["healthy-model"] } });
    expect(harness.probeLog().map((entry) => entry.prefix)).toEqual(["lzxsvn", "relay"]);
  });

  it("一次修订查询失败后保留配置态并暂缓同址续查，修订恢复后可续查原远端任务", async () => {
    const harness = createDesktopModelSourcesHarness();
    harness.seedSettings(serializeSettings({ ...DEFAULT_SETTINGS, model_sources: [TEAM, RELAY] }));
    await harness.port.vault.commit({
      writeSettings: false,
      settingsText: "",
      changes: [{ prefix: "relay", action: "replace", key: "sk-relay" }],
      prefixes: ["relay"],
    });
    harness.failCredentialFactOnce("relay", "revision");
    harness.queueProbe({ ok: true, ids: ["relay-model"] });

    const controller = new ModelSourcesController(harness.port);
    await controller.start();
    await vi.waitFor(() => {
      expect(controller.getSnapshot().sources.find((state) => state.source.prefix === "relay")?.discovery.source).toBe("live");
    });
    const remote = { source_prefix: "relay", base_url: RELAY.base_url };
    const failed = controller.getSnapshot();
    expect(failed.sources.find((state) => state.source.prefix === "relay")).toMatchObject({ keyConfigured: true, credentialRevision: "" });
    expect(failed.runTarget.sourceKeys.relay).toBe(true);
    expect(failed.runTarget.sourceCredentials.relay).toBe("");
    expect(resumeNeedsCredentialRevision(failed.runTarget, "relay/model", remote)).toBe(true);

    harness.queueProbe({ ok: true, ids: ["relay-model"] });
    expect(await controller.refreshSource(RELAY)).toEqual({ ok: true, count: 1 });
    const second = controller.getSnapshot();
    expect(second.sources.find((state) => state.source.prefix === "relay")).toMatchObject({ keyConfigured: true });
    expect(second.runTarget.sourceCredentials.relay).toBeTruthy();
    expect(resumeNeedsCredentialRevision(second.runTarget, "relay/model", remote)).toBe(false);
    expect(harness.probeLog().filter((entry) => entry.prefix === "relay")).toHaveLength(2);
  });
});
