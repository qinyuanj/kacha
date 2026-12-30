import { describe, expect, it, vi } from "vitest";
import { BUILTIN_TABLE } from "../../core/capabilities";
import { availableSourceModels } from "../../core/settings";
import {
  DEFAULT_SETTINGS,
  serializeModelsCaches,
  serializeSettings,
  type ModelSource,
  type Settings,
} from "../../core/settings";
import { ModelSourcesController } from "./controller";
import { createFakeModelSourcesPort, type ModelSourcesTestHarness } from "./testing/fakeModelSourcesPort";

const BUILTIN: ModelSource = { prefix: "lzxsvn", base_url: "http://lzxsvn:3001", protocol: "openai-compatible", enabled: true };
const OPENAI: ModelSource = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible", enabled: true };
const RELAY: ModelSource = { prefix: "relay", base_url: "https://relay.example/v1", protocol: "openai-compatible", enabled: true };
const NOW = () => new Date("2026-12-30T12:00:00.000Z");

const tick = () => new Promise<void>((resolve) => { setTimeout(resolve, 5); });

async function grant(fake: ModelSourcesTestHarness, prefix: string, key = `sk-${prefix}`): Promise<void> {
  await fake.port.vault.commit({ writeSettings: false, settingsText: "", changes: [{ prefix, action: "replace", key }], prefixes: [prefix] });
}

function settingsWith(...sources: ModelSource[]): Settings {
  return { ...DEFAULT_SETTINGS, model_sources: sources };
}

describe("ModelSourcesController 配置、凭据与刷新纵切契约", () => {
  it("缺省设置按默认团队地址载入，只暴露凭据配置态与不透明修订", async () => {
    const fake = createFakeModelSourcesPort({ defaultTeamGatewayBaseUrl: "http://team.local:3001/", now: NOW });
    await grant(fake, "lzxsvn", "sk-team-secret");
    const controller = new ModelSourcesController(fake.port);
    await controller.start();
    const snapshot = controller.getSnapshot();
    expect(snapshot.loaded).toBe(true);
    expect(snapshot.file).toBe("ok");
    expect(snapshot.settings.base_url).toBe("http://team.local:3001");
    expect(snapshot.sources[0]).toMatchObject({
      source: { prefix: "lzxsvn", base_url: "http://team.local:3001", enabled: true },
      keyConfigured: true,
    });
    expect(snapshot.sources[0].credentialRevision).toBeTruthy();
    expect(snapshot.runTarget.sourceCredentials.lzxsvn).toBe(snapshot.sources[0].credentialRevision);
    expect(JSON.stringify(snapshot)).not.toContain("sk-team-secret");
  });

  it("载入分桶缓存只命中同来源且同规范化地址的发现", async () => {
    const disabled = { ...OPENAI, enabled: false };
    const fake = createFakeModelSourcesPort({ now: NOW });
    fake.seedSettings(serializeSettings(settingsWith(BUILTIN, disabled)));
    fake.seedCache(serializeModelsCaches({
      version: 2,
      sources: {
        openai: { prefix: "openai", base_url: "https://api.openai.com/v1", fetched_at: "cached-at", model_ids: ["cached-model"] },
        relay: { prefix: "relay", base_url: RELAY.base_url, fetched_at: "other-at", model_ids: ["other-model"] },
      },
    }));
    const controller = new ModelSourcesController(fake.port);
    await controller.start();
    const snapshot = controller.getSnapshot();
    expect(snapshot.sources.find((state) => state.source.prefix === "openai")?.discovery).toEqual({
      source: "cached", ids: ["cached-model"], fetchedAt: "cached-at",
    });
    expect(snapshot.sources.find((state) => state.source.prefix === "lzxsvn")?.discovery).toEqual({ source: "none" });
    expect(snapshot.cache.sources.openai.model_ids).toEqual(["cached-model"]);
  });

  it.each([
    ["较新版本", '{"format_version":99,"theme":"light"}', false, "newer", "更新版本"],
    ["损坏", '{"format_version":1,"model_sources":"bad"}', false, "corrupt", "无法解析"],
    ["不可读", serializeSettings(DEFAULT_SETTINGS), true, "unreadable", "无法读取"],
  ] as const)("%s设置只读降级仍允许单独清钥且绝不覆写原文件", async (_label, seed, failRead, kind, problemText) => {
    const fake = createFakeModelSourcesPort({ settingsText: seed, now: NOW });
    await grant(fake, "lzxsvn", "sk-team");
    const controller = new ModelSourcesController(fake.port);
    if (failRead) fake.failNextSettingsRead();
    await controller.start();
    await tick();
    const originalText = fake.settingsText();
    const probesBefore = fake.probeLog().length;
    expect(controller.getSnapshot().file).toBe(kind);
    expect(controller.getSnapshot().fileProblem).toContain(problemText);
    const cleared = await controller.clearApiKey("lzxsvn");
    expect(cleared).toBeNull();
    expect(controller.getSnapshot().sources[0]).toMatchObject({ keyConfigured: false, credentialRevision: "" });
    expect(controller.getSnapshot().file).toBe(kind);
    expect(controller.getSnapshot().fileProblem).toContain(problemText);
    expect(fake.settingsText()).toBe(originalText);
    expect(fake.probeLog().length).toBe(probesBefore);
  });

  it("两阶段保存成功后同步发布最新快照与冻结目标，失败回滚且不改旧快照", async () => {
    const fake = createFakeModelSourcesPort({ settingsText: serializeSettings(DEFAULT_SETTINGS), now: NOW });
    await grant(fake, "lzxsvn", "sk-team-old");
    const controller = new ModelSourcesController(fake.port);
    await controller.start();
    await tick();
    const frozenSnapshot = controller.getSnapshot();
    const frozenTarget = frozenSnapshot.runTarget;
    const next = settingsWith(BUILTIN, { ...OPENAI, protocol: "openai-standard" });
    const first = await controller.save(next, [{ prefix: "openai", action: "replace", key: "sk-openai-secret" }]);
    expect(first).toBeNull();
    const saved = controller.currentState();
    expect(saved).not.toBe(frozenSnapshot);
    expect(saved.settings.model_sources).toEqual(next.model_sources);
    expect(saved.sources.find((state) => state.source.prefix === "openai")).toMatchObject({ keyConfigured: true });
    expect(saved.runTarget.sources).toEqual(next.model_sources);
    expect(saved.runTarget.sourceKeys.openai).toBe(true);
    expect(saved.runTarget.sourceCredentials.openai).toBeTruthy();
    expect(saved.runTarget.sourceCredentials.openai).toBe(
      saved.sources.find((state) => state.source.prefix === "openai")?.credentialRevision,
    );
    expect(saved.runTarget.sourceStates.openai.source).toEqual(next.model_sources[1]);
    expect(JSON.stringify(saved)).not.toContain("sk-openai-secret");
    // 先前冻结的目标保持原值，不被后续增删来源、改址或换钥回写。
    expect(frozenTarget.sources).toEqual(DEFAULT_SETTINGS.model_sources);
    expect(frozenTarget.sourceKeys).toEqual({ lzxsvn: true });
    expect(frozenTarget.sourceCredentials.openai).toBeUndefined();
    expect(frozenTarget.sourceStates.openai).toBeUndefined();

    const frozenAfterAdd = controller.getSnapshot().runTarget;
    const addedRevision = frozenAfterAdd.sourceCredentials.openai;
    const moved = settingsWith(BUILTIN, { ...OPENAI, base_url: "https://moved.example/v1", enabled: false });
    expect(await controller.save(moved, [{ prefix: "openai", action: "replace", key: "sk-moved-secret" }])).toBeNull();
    const movedState = controller.currentState();
    expect(movedState.runTarget.sources[1]).toMatchObject({ base_url: "https://moved.example/v1", enabled: false });
    expect(movedState.runTarget.sourceCredentials.openai).not.toBe(addedRevision);
    expect(frozenAfterAdd.sources[1]).toMatchObject({ base_url: OPENAI.base_url, enabled: true });
    expect(frozenAfterAdd.sourceCredentials.openai).toBe(addedRevision);
    expect(frozenAfterAdd.sourceKeys.openai).toBe(true);
    expect(frozenAfterAdd.sourceStates.openai.source).toMatchObject({ base_url: OPENAI.base_url, enabled: true });

    for (const fault of ["settings-write", "credentials-write"] as const) {
      const beforeFailure = controller.getSnapshot();
      const beforeText = fake.settingsText();
      const beforeFacts = await fake.port.vault.credentialFacts(["openai"]);
      fake.failNextCommit(fault);
      const failed = await controller.save(
        settingsWith(BUILTIN, { ...OPENAI, base_url: "https://failed.example/v1" }),
        [{ prefix: "openai", action: "replace", key: "sk-failed-secret" }],
      );
      expect(failed).toContain("保存设置失败");
      expect(controller.getSnapshot()).toBe(beforeFailure);
      expect(fake.settingsText()).toBe(beforeText);
      expect(await fake.port.vault.credentialFacts(["openai"])).toEqual(beforeFacts);
      expect(JSON.stringify(controller.getSnapshot())).not.toContain("sk-failed-secret");
    }

    const cleared = await controller.clearApiKey("openai");
    expect(cleared).toBeNull();
    const afterClear = controller.currentState();
    expect(afterClear.sources.find((state) => state.source.prefix === "openai")).toMatchObject({
      keyConfigured: false, credentialRevision: "",
    });
    expect(afterClear.runTarget.sourceKeys.openai).toBe(false);
    expect(afterClear.runTarget.sourceCredentials.openai).toBe("");
    expect(JSON.stringify(afterClear)).not.toContain("sk-openai-secret");
  });

  it("主题与并发上限只落设置，不触发探测、不清缓存也不触碰凭据修订", async () => {
    const fake = createFakeModelSourcesPort({ settingsText: serializeSettings(DEFAULT_SETTINGS), now: NOW });
    await grant(fake, "lzxsvn", "sk-team");
    const controller = new ModelSourcesController(fake.port);
    await controller.start();
    await vi.waitFor(() => expect(controller.getSnapshot().sources[0].discovery.source).toBe("live"));
    await tick();
    const probesBefore = fake.probeLog().length;
    const cacheBefore = fake.cacheText();
    const factsBefore = await fake.port.vault.credentialFacts(["lzxsvn"]);
    await controller.setTheme("light");
    expect(controller.getSnapshot().settings.theme).toBe("light");
    expect(JSON.parse(fake.settingsText()!).theme).toBe("light");
    expect(fake.probeLog().length).toBe(probesBefore);
    expect(fake.cacheText()).toBe(cacheBefore);
    expect(await fake.port.vault.credentialFacts(["lzxsvn"])).toEqual(factsBefore);
    const saved = await controller.save({ ...controller.getSnapshot().settings, concurrency: 7 }, []);
    expect(saved).toBeNull();
    expect(controller.getSnapshot().settings.concurrency).toBe(7);
    expect(JSON.parse(fake.settingsText()!).concurrency).toBe(7);
    expect(fake.probeLog().length).toBe(probesBefore);
    expect(fake.cacheText()).toBe(cacheBefore);
  });

  it("正式刷新成功更新同源缓存，失败只回落同源同址缓存且不跨来源地址", async () => {
    const source = { ...OPENAI, enabled: false };
    const fake = createFakeModelSourcesPort({ settingsText: serializeSettings(settingsWith(BUILTIN, source)), now: NOW });
    await grant(fake, "openai", "sk-openai");
    fake.seedCache(serializeModelsCaches({
      version: 2,
      sources: { openai: { prefix: "openai", base_url: source.base_url, fetched_at: "old", model_ids: ["cached-model"] } },
    }));
    const controller = new ModelSourcesController(fake.port);
    await controller.start();
    fake.queueProbe({ ok: false, category: "network", status: null, message: "离线" });
    const failed = await controller.refreshSource(source);
    expect(failed).toMatchObject({ ok: false, message: expect.stringContaining("离线") });
    expect(controller.getSnapshot().sources.find((state) => state.source.prefix === "openai")?.discovery).toEqual({
      source: "cached", ids: ["cached-model"], fetchedAt: "old",
    });
    expect(JSON.parse(fake.cacheText()!).sources.openai.model_ids).toEqual(["cached-model"]);

    fake.queueProbe({ ok: true, ids: ["fresh-model"] });
    const refreshed = await controller.refreshSource(source);
    expect(refreshed).toEqual({ ok: true, count: 1 });
    const refreshedSnapshot = controller.getSnapshot();
    expect(refreshedSnapshot.sources.find((state) => state.source.prefix === "openai")?.discovery).toMatchObject({
      source: "live", ids: ["fresh-model"],
    });
    expect(refreshedSnapshot.sourcesByPrefix.openai.discovery).toMatchObject({ source: "live", ids: ["fresh-model"] });
    expect(refreshedSnapshot.runTarget.sourceStates.openai.discovery).toMatchObject({ source: "live", ids: ["fresh-model"] });
    expect(JSON.parse(fake.cacheText()!).sources.openai.model_ids).toEqual(["fresh-model"]);
    expect(fake.probeLog().at(-1)).toMatchObject({ prefix: "openai", baseUrl: source.base_url, credential: "stored" });

    const mismatch = createFakeModelSourcesPort({ settingsText: serializeSettings(settingsWith(BUILTIN, source)), now: NOW });
    await grant(mismatch, "openai", "sk-openai");
    mismatch.seedCache(serializeModelsCaches({
      version: 2,
      sources: {
        lzxsvn: { prefix: "lzxsvn", base_url: BUILTIN.base_url, fetched_at: "team-at", model_ids: ["team-model"] },
        openai: { prefix: "openai", base_url: "https://old-address.example/v1", fetched_at: "old-at", model_ids: ["old-model"] },
      },
    }));
    const other = new ModelSourcesController(mismatch.port);
    await other.start();
    mismatch.queueProbe({ ok: false, category: "network", status: null, message: "离线" });
    await other.refreshSource(source);
    expect(other.getSnapshot().sources.find((state) => state.source.prefix === "openai")?.discovery).toEqual({
      source: "none", failed: true,
    });
    expect(JSON.parse(mismatch.cacheText()!).sources.openai.base_url).toBe("https://old-address.example/v1");
  });

  it("保存使旧刷新纪元失效：慢探测不发布旧发现，也不回写旧缓存", async () => {
    const base = createFakeModelSourcesPort({ settingsText: serializeSettings(settingsWith(BUILTIN, { ...OPENAI, enabled: false })), now: NOW });
    await grant(base, "openai", "sk-openai");
    let signalFirst!: () => void;
    let releaseFirst!: () => void;
    const firstStarted = new Promise<void>((resolve) => { signalFirst = resolve; });
    const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
    let openaiProbes = 0;
    const port = {
      ...base.port,
      discoveryProbe: {
        probeModels: async (input: Parameters<typeof base.port.discoveryProbe.probeModels>[0]) => {
          const result = await base.port.discoveryProbe.probeModels(input);
          if (input.kind === "stored-credential" && input.prefix === "openai") {
            openaiProbes += 1;
            if (openaiProbes === 1) { signalFirst(); await firstGate; }
          }
          return result;
        },
      },
    };
    const controller = new ModelSourcesController(port);
    await controller.start();
    base.queueProbe({ ok: true, ids: ["old-model"] });
    base.queueProbe({ ok: true, ids: ["new-model"] });
    const enabling = settingsWith(BUILTIN, OPENAI);
    await controller.save(enabling, []);
    await firstStarted;

    const moved = settingsWith(BUILTIN, { ...OPENAI, base_url: "https://new-address.example/v1" });
    expect(await controller.save(moved, [])).toBeNull();
    await vi.waitFor(() => {
      expect(controller.getSnapshot().sources.find((state) => state.source.prefix === "openai")?.discovery).toMatchObject({
        source: "live", ids: ["new-model"],
      });
    });
    releaseFirst();
    await tick();
    const snapshot = controller.getSnapshot();
    expect(snapshot.sources.find((state) => state.source.prefix === "openai")?.discovery).toMatchObject({
      source: "live", ids: ["new-model"],
    });
    const cache = JSON.parse(base.cacheText()!).sources.openai;
    expect(cache.base_url).toBe("https://new-address.example/v1");
    expect(cache.model_ids).toEqual(["new-model"]);
  });

  it("并发发现刷新按同一队列串行写盘，最终缓存合并两个来源", async () => {
    const fake = createFakeModelSourcesPort({
      settingsText: serializeSettings(settingsWith(BUILTIN, { ...OPENAI, enabled: false }, { ...RELAY, enabled: false })),
      now: NOW,
    });
    await grant(fake, "openai", "sk-openai");
    await grant(fake, "relay", "sk-relay");
    let activeWrites = 0;
    let maxActiveWrites = 0;
    let writeCalls = 0;
    let signalFirstWrite!: () => void;
    let releaseFirstWrite!: () => void;
    const firstWriteStarted = new Promise<void>((resolve) => { signalFirstWrite = resolve; });
    const firstWriteGate = new Promise<void>((resolve) => { releaseFirstWrite = resolve; });
    const port = {
      ...fake.port,
      cacheStore: {
        readModelsCache: () => fake.port.cacheStore.readModelsCache(),
        writeModelsCache: async (text: string) => {
          writeCalls += 1;
          activeWrites += 1;
          maxActiveWrites = Math.max(maxActiveWrites, activeWrites);
          try {
            if (writeCalls === 1) { signalFirstWrite(); await firstWriteGate; }
            await fake.port.cacheStore.writeModelsCache(text);
          } finally {
            activeWrites -= 1;
          }
        },
      },
    };
    const controller = new ModelSourcesController(port);
    await controller.start();
    fake.queueProbe({ ok: true, ids: ["model-a"] });
    fake.queueProbe({ ok: true, ids: ["model-b"] });
    const first = controller.refreshSource({ ...OPENAI, enabled: false });
    const second = controller.refreshSource({ ...RELAY, enabled: false });
    await firstWriteStarted;
    expect(writeCalls).toBe(1);
    expect(maxActiveWrites).toBe(1);
    releaseFirstWrite();
    await Promise.all([first, second]);
    await vi.waitFor(() => expect(activeWrites).toBe(0));
    expect(maxActiveWrites).toBe(1);
    expect(writeCalls).toBeGreaterThanOrEqual(2);
    const cache = JSON.parse(fake.cacheText()!).sources;
    expect(cache.openai.model_ids).toEqual(["model-a"]);
    expect(cache.relay.model_ids).toEqual(["model-b"]);
  });

  it("同址草稿测连不污染正式发现与缓存；改地址无草稿拒绝探测，改地址带草稿只做预览", async () => {
    const fake = createFakeModelSourcesPort({ settingsText: serializeSettings(settingsWith(BUILTIN, OPENAI)), now: NOW });
    await grant(fake, "lzxsvn", "sk-team");
    await grant(fake, "openai", "sk-openai");
    const controller = new ModelSourcesController(fake.port);
    await controller.start();
    await vi.waitFor(() => {
      expect(controller.getSnapshot().sources.every((state) => state.discovery.source === "live")).toBe(true);
    });
    await tick();
    const discoveryBefore = controller.getSnapshot().sources.find((state) => state.source.prefix === "openai")?.discovery;
    const cacheBefore = fake.cacheText();

    fake.queueProbe({ ok: true, ids: ["draft-model"] });
    const draft = await controller.testSource(OPENAI, "sk-draft-secret");
    expect(draft).toEqual({ ok: true, count: 1, discoveredIds: ["draft-model"] });
    expect(fake.probeLog().at(-1)).toMatchObject({ prefix: "openai", baseUrl: OPENAI.base_url, credential: "draft" });
    expect(controller.getSnapshot().sources.find((state) => state.source.prefix === "openai")?.discovery).toEqual(discoveryBefore);
    expect(fake.cacheText()).toBe(cacheBefore);

    fake.queueProbe({ ok: true, ids: ["preview-model"] });
    const protocolPreview = await controller.testSource({ ...OPENAI, protocol: "openai-standard" });
    expect(protocolPreview).toEqual({ ok: true, count: 1, discoveredIds: ["preview-model"] });
    expect(fake.probeLog().at(-1)).toMatchObject({ prefix: "openai", baseUrl: OPENAI.base_url, credential: "stored" });
    expect(controller.getSnapshot().sources.find((state) => state.source.prefix === "openai")?.discovery).toEqual(discoveryBefore);
    expect(fake.cacheText()).toBe(cacheBefore);

    fake.queueProbe({ ok: true, ids: ["disabled-preview-model"] });
    const disabledPreview = await controller.testSource({ ...OPENAI, enabled: false });
    expect(disabledPreview).toEqual({ ok: true, count: 1, discoveredIds: ["disabled-preview-model"] });
    expect(fake.probeLog().at(-1)).toMatchObject({ credential: "stored" });
    expect(controller.getSnapshot().sources.find((state) => state.source.prefix === "openai")?.discovery).toEqual(discoveryBefore);
    expect(fake.cacheText()).toBe(cacheBefore);

    const probesBefore = fake.probeLog().length;
    const changed = { ...OPENAI, base_url: "https://relay.example/v1" };
    const blocked = await controller.testSource(changed);
    expect(blocked).toMatchObject({ ok: false, message: expect.stringContaining("基础地址") });
    expect(fake.probeLog().length).toBe(probesBefore);
    fake.queueProbe({ ok: true, ids: ["new-address-model"] });
    const withDraft = await controller.testSource(changed, "sk-new-draft");
    expect(withDraft).toEqual({ ok: true, count: 1, discoveredIds: ["new-address-model"] });
    expect(fake.probeLog().at(-1)).toMatchObject({ prefix: "openai", baseUrl: changed.base_url, credential: "draft" });
    expect(controller.getSnapshot().sources.find((state) => state.source.prefix === "openai")?.discovery).toEqual(discoveryBefore);
    expect(fake.cacheText()).toBe(cacheBefore);

    fake.queueProbe({ ok: true, ids: ["formal-model"] });
    expect(await controller.testSource(OPENAI)).toEqual({ ok: true, count: 1 });
    expect(fake.probeLog().at(-1)).toMatchObject({ prefix: "openai", baseUrl: OPENAI.base_url, credential: "stored" });
    expect(controller.getSnapshot().sources.find((state) => state.source.prefix === "openai")?.discovery).toMatchObject({
      source: "live", ids: ["formal-model"],
    });
    expect(JSON.parse(fake.cacheText()!).sources.openai.model_ids).toEqual(["formal-model"]);
  });

  it("停用保留密钥修订、发现与缓存且不刷新；既有异步视频续查仍按同址已存密钥豁免", async () => {
    const fake = createFakeModelSourcesPort({ settingsText: serializeSettings(settingsWith(BUILTIN, OPENAI)), now: NOW });
    await grant(fake, "openai", "sk-openai");
    fake.queueProbe({ ok: true, ids: ["gpt-image-2.6-sunburst", "qwen-image-3.0-pro"] });
    const controller = new ModelSourcesController(fake.port);
    await controller.start();
    await vi.waitFor(() => {
      expect(controller.getSnapshot().sources.find((state) => state.source.prefix === "openai")?.discovery).toMatchObject({
        source: "live", ids: ["gpt-image-2.6-sunburst", "qwen-image-3.0-pro"],
      });
    });
    await tick();
    const before = controller.getSnapshot();
    const openaiBefore = before.sources.find((state) => state.source.prefix === "openai")!;
    const probesBefore = fake.probeLog().length;
    const disabled = settingsWith(BUILTIN, { ...OPENAI, enabled: false });
    expect(await controller.save(disabled, [])).toBeNull();
    await tick();
    const openaiAfter = controller.getSnapshot().sources.find((state) => state.source.prefix === "openai")!;
    expect(openaiAfter.source.enabled).toBe(false);
    expect(openaiAfter.keyConfigured).toBe(true);
    expect(openaiAfter.credentialRevision).toBe(openaiBefore.credentialRevision);
    expect(openaiAfter.discovery).toEqual(openaiBefore.discovery);
    expect(controller.getSnapshot().cache.sources.openai.model_ids).toEqual(["gpt-image-2.6-sunburst", "qwen-image-3.0-pro"]);
    expect(fake.probeLog().length).toBe(probesBefore);
    expect(availableSourceModels(BUILTIN_TABLE, controller.getSnapshot().sources).some((item) => item.sourcePrefix === "openai")).toBe(false);
    expect(controller.needsSourceKeyForResume("openai/gpt-image-2.6-sunburst", {
      source_prefix: "openai", base_url: OPENAI.base_url,
    })).toBe(false);

    expect(await controller.clearApiKey("openai")).toBeNull();
    expect(controller.needsSourceKeyForResume("openai/gpt-image-2.6-sunburst", {
      source_prefix: "openai", base_url: OPENAI.base_url,
    })).toBe(true);
  });

  it("凭据接口仍未恢复时重读缺失修订不抛错也不发布，恢复后补齐停用来源修订", async () => {
    const disabled = { ...OPENAI, enabled: false };
    const fake = createFakeModelSourcesPort({ settingsText: serializeSettings(settingsWith(BUILTIN, disabled)), now: NOW });
    await grant(fake, "openai", "sk-openai");
    let calls = 0;
    const basePort = fake.port;
    const port = {
      ...basePort,
      vault: {
        ...basePort.vault,
        credentialFacts: async (prefixes: readonly string[]) => {
          calls += 1;
          if (calls === 1) {
            return { ...(await basePort.vault.credentialFacts(prefixes)), openai: { configured: true, revision: "" } };
          }
          if (calls === 2) throw new Error("凭据接口尚未恢复");
          return basePort.vault.credentialFacts(prefixes);
        },
      },
    };
    const controller = new ModelSourcesController(port);
    await controller.start();
    const before = controller.getSnapshot();
    expect(before.sources.find((state) => state.source.prefix === "openai")).toMatchObject({ keyConfigured: true, credentialRevision: "" });

    await expect(controller.reloadMissingCredentialRevisions()).resolves.toBeUndefined();
    expect(controller.getSnapshot()).toBe(before);

    await controller.reloadMissingCredentialRevisions();
    const recovered = controller.getSnapshot();
    expect(recovered).not.toBe(before);
    expect(recovered.sources.find((state) => state.source.prefix === "openai")?.credentialRevision).toBeTruthy();
    expect(recovered.runTarget.sourceCredentials.openai).toBeTruthy();
  });
});

const FAV_GPT_TEAM = "lzxsvn/gpt-image-2.6-sunburst";
const FAV_GPT_BYOK = "openai/gpt-image-2.6-sunburst";
const FAV_QWEN = "lzxsvn/qwen-image-3.0-pro";
const FAV_FLASH = "lzxsvn/doubao-seedream-5-0-flash-260915";

describe("ModelSourcesController 模型收藏纵切契约", () => {
  const settingsText = serializeSettings(DEFAULT_SETTINGS);

  it("收藏经窄端口持久化、重启恢复并保留界面状态未知字段", async () => {
    const fake = createFakeModelSourcesPort({
      settingsText,
      uiStateText: JSON.stringify({
        open_boards: ["/boards/a.ugcboard.json"],
        active_board: "/boards/a.ugcboard.json",
        last_seen_version: "1.9.13",
        window: { width: 1280, height: 720 },
        favorite_models: [FAV_QWEN],
        future_toggle: true,
        nested_pref: { density: "compact", columns: [1, 2] },
      }),
      now: NOW,
    });
    const controller = new ModelSourcesController(fake.port);
    await controller.start();
    expect(controller.getSnapshot().favorites).toEqual([FAV_QWEN]);
    expect(controller.getSnapshot().favoritesReadFailed).toBe(false);

    await expect(controller.toggleFavorite(FAV_GPT_BYOK)).resolves.toEqual({ ok: true });
    expect(controller.getSnapshot().favorites).toEqual([FAV_QWEN, FAV_GPT_BYOK]);
    const persisted = JSON.parse(fake.uiStateText() ?? "{}");
    expect(persisted).not.toHaveProperty("window");
    expect(persisted).toMatchObject({
      open_boards: ["/boards/a.ugcboard.json"],
      active_board: "/boards/a.ugcboard.json",
      last_seen_version: "1.9.13",
      favorite_models: [FAV_QWEN, FAV_GPT_BYOK],
      future_toggle: true,
      nested_pref: { density: "compact", columns: [1, 2] },
    });

    const restarted = createFakeModelSourcesPort({ settingsText, uiStateText: fake.uiStateText(), now: NOW });
    const relaunched = new ModelSourcesController(restarted.port);
    await relaunched.start();
    expect(relaunched.getSnapshot().favorites).toEqual([FAV_QWEN, FAV_GPT_BYOK]);
    await expect(relaunched.toggleFavorite(FAV_QWEN)).resolves.toEqual({ ok: true });
    expect(relaunched.getSnapshot().favorites).toEqual([FAV_GPT_BYOK]);
  });

  it("读入收藏时规范化并去重，切换只增删目标项且保留其他项顺序", async () => {
    const fake = createFakeModelSourcesPort({
      settingsText,
      uiStateText: JSON.stringify({
        open_boards: ["/b.json"],
        active_board: "/b.json",
        favorite_models: [FAV_GPT_BYOK, " qwen-image-3.0-pro ", FAV_GPT_BYOK, FAV_GPT_TEAM, "", 42, null, "Bad Prefix/model", "missing-upstream/"],
        future_flag: "keep",
      }),
      now: NOW,
    });
    const controller = new ModelSourcesController(fake.port);
    await controller.start();
    expect(controller.getSnapshot().favorites).toEqual([FAV_GPT_BYOK, FAV_QWEN, FAV_GPT_TEAM]);
    await expect(controller.toggleFavorite(FAV_GPT_BYOK)).resolves.toEqual({ ok: true });
    expect(controller.getSnapshot().favorites).toEqual([FAV_QWEN, FAV_GPT_TEAM]);
    const persisted = JSON.parse(fake.uiStateText() ?? "{}");
    expect(persisted.favorite_models).toEqual([FAV_QWEN, FAV_GPT_TEAM]);
    expect(persisted.future_flag).toBe("keep");
  });

  it("收藏字段损坏只回退为空收藏且不连累画板恢复，整份损坏回退安全默认", async () => {
    const brokenField = createFakeModelSourcesPort({
      settingsText,
      uiStateText: JSON.stringify({ open_boards: ["/a.json"], active_board: "/a.json", favorite_models: "not-an-array", future_flag: "keep" }),
      now: NOW,
    });
    const controller = new ModelSourcesController(brokenField.port);
    await controller.start();
    expect(controller.getSnapshot().favorites).toEqual([]);
    expect(controller.getSnapshot().favoritesReadFailed).toBe(false);
    await controller.toggleFavorite(FAV_GPT_TEAM);
    expect(JSON.parse(brokenField.uiStateText() ?? "{}")).toMatchObject({
      open_boards: ["/a.json"], active_board: "/a.json", favorite_models: [FAV_GPT_TEAM], future_flag: "keep",
    });

    const brokenFile = createFakeModelSourcesPort({ settingsText, uiStateText: "{bad", now: NOW });
    const second = new ModelSourcesController(brokenFile.port);
    await second.start();
    expect(second.getSnapshot().favorites).toEqual([]);
    await second.toggleFavorite(FAV_GPT_TEAM);
    expect(JSON.parse(brokenFile.uiStateText() ?? "{}")).toMatchObject({
      open_boards: [], active_board: null, favorite_models: [FAV_GPT_TEAM],
    });
  });

  it("初读失败期间不覆写磁盘，排队切换恢复后折叠到磁盘收藏之上并保留既有字段", async () => {
    const seed = JSON.stringify({
      open_boards: ["/old/a.ugcboard.json"],
      active_board: "/old/a.ugcboard.json",
      last_seen_version: "1.9.13",
      favorite_models: [FAV_QWEN],
      future_toggle: true,
      nested_pref: { density: "compact" },
    });
    const fake = createFakeModelSourcesPort({ settingsText, uiStateText: seed, now: NOW });
    fake.failNextUiRead();
    const controller = new ModelSourcesController(fake.port);
    await controller.start();
    expect(controller.getSnapshot().favorites).toEqual([]);
    expect(controller.getSnapshot().favoritesReadFailed).toBe(true);

    fake.failNextUiRead();
    await expect(controller.toggleFavorite(FAV_GPT_BYOK)).resolves.toMatchObject({ ok: false, reason: "read" });
    expect(controller.getSnapshot().favorites).toEqual([FAV_GPT_BYOK]);
    expect(fake.uiStateText()).toBe(seed);

    await expect(controller.toggleFavorite(FAV_FLASH)).resolves.toEqual({ ok: true });
    expect(controller.getSnapshot().favorites).toEqual([FAV_QWEN, FAV_GPT_BYOK, FAV_FLASH]);
    expect(controller.getSnapshot().favoritesReadFailed).toBe(false);
    expect(JSON.parse(fake.uiStateText() ?? "{}")).toMatchObject({
      open_boards: ["/old/a.ugcboard.json"],
      active_board: "/old/a.ugcboard.json",
      last_seen_version: "1.9.13",
      favorite_models: [FAV_QWEN, FAV_GPT_BYOK, FAV_FLASH],
      future_toggle: true,
      nested_pref: { density: "compact" },
    });
  });

  it("共享协调器恢复后重读收藏：已确认快照跟随磁盘，排队切换保留并折叠落盘", async () => {
    const seed = JSON.stringify({
      open_boards: ["/old/a.ugcboard.json"],
      active_board: "/old/a.ugcboard.json",
      favorite_models: [FAV_QWEN],
      future_toggle: true,
    });
    const fake = createFakeModelSourcesPort({ settingsText, uiStateText: seed, now: NOW });
    fake.failNextUiRead();
    const controller = new ModelSourcesController(fake.port);
    await controller.start();
    expect(controller.getSnapshot().favorites).toEqual([]);
    expect(controller.getSnapshot().favoritesReadFailed).toBe(true);

    fake.failNextUiRead();
    await expect(controller.toggleFavorite(FAV_GPT_BYOK)).resolves.toMatchObject({ ok: false, reason: "read" });
    expect(controller.getSnapshot().favorites).toEqual([FAV_GPT_BYOK]);
    expect(fake.uiStateText()).toBe(seed);

    await controller.reloadFavorites();
    expect(controller.getSnapshot().favoritesReadFailed).toBe(false);
    expect(controller.getSnapshot().favorites).toEqual([FAV_QWEN, FAV_GPT_BYOK]);
    expect(JSON.parse(fake.uiStateText() ?? "{}")).toMatchObject({
      open_boards: ["/old/a.ugcboard.json"],
      active_board: "/old/a.ugcboard.json",
      favorite_models: [FAV_QWEN, FAV_GPT_BYOK],
      future_toggle: true,
    });
  });

  it("普通写盘失败保留乐观收藏，恢复写入完整列表且不重复翻转", async () => {
    const seed = JSON.stringify({
      open_boards: ["/w/a.ugcboard.json"],
      active_board: "/w/a.ugcboard.json",
      last_seen_version: "1.9.13",
      favorite_models: [FAV_QWEN],
      future_toggle: true,
    });
    const fake = createFakeModelSourcesPort({ settingsText, uiStateText: seed, now: NOW });
    const controller = new ModelSourcesController(fake.port);
    await controller.start();
    expect(controller.getSnapshot().favorites).toEqual([FAV_QWEN]);

    fake.failNextUiWrite();
    await expect(controller.toggleFavorite(FAV_GPT_BYOK)).resolves.toMatchObject({ ok: false, reason: "write" });
    expect(controller.getSnapshot().favorites).toEqual([FAV_QWEN, FAV_GPT_BYOK]);
    expect(fake.uiStateText()).toBe(seed);

    await expect(controller.toggleFavorite(FAV_FLASH)).resolves.toEqual({ ok: true });
    expect(controller.getSnapshot().favorites).toEqual([FAV_QWEN, FAV_GPT_BYOK, FAV_FLASH]);
    expect(JSON.parse(fake.uiStateText() ?? "{}")).toMatchObject({
      open_boards: ["/w/a.ugcboard.json"],
      active_board: "/w/a.ugcboard.json",
      last_seen_version: "1.9.13",
      favorite_models: [FAV_QWEN, FAV_GPT_BYOK, FAV_FLASH],
      future_toggle: true,
    });
  });

  it("收藏内容未变时重发快照保持数组身份，避免选择器因无关重发重排滚动", async () => {
    const seed = JSON.stringify({ open_boards: [], active_board: null, favorite_models: [FAV_QWEN] });
    const fake = createFakeModelSourcesPort({ settingsText, uiStateText: seed, now: NOW });
    const controller = new ModelSourcesController(fake.port);
    await controller.start();
    expect(controller.getSnapshot().favorites).toEqual([FAV_QWEN]);

    const pending = controller.toggleFavorite(FAV_GPT_BYOK);
    const optimisticFavorites = controller.getSnapshot().favorites;
    expect(optimisticFavorites).toEqual([FAV_QWEN, FAV_GPT_BYOK]);
    await expect(pending).resolves.toEqual({ ok: true });
    expect(controller.getSnapshot().favorites).toBe(optimisticFavorites);

    await controller.setTheme("light");
    expect(controller.getSnapshot().favorites).toBe(optimisticFavorites);
  });

  it("界面状态文件缺失仍正常初始化并通过切片持久化收藏", async () => {
    const fake = createFakeModelSourcesPort({ settingsText, uiStateText: null, now: NOW });
    const controller = new ModelSourcesController(fake.port);
    await controller.start();
    expect(controller.getSnapshot().favorites).toEqual([]);
    expect(controller.getSnapshot().favoritesReadFailed).toBe(false);
    await expect(controller.toggleFavorite(FAV_GPT_TEAM)).resolves.toEqual({ ok: true });
    expect(JSON.parse(fake.uiStateText() ?? "{}")).toEqual({
      open_boards: [], active_board: null, favorite_models: [FAV_GPT_TEAM],
    });
  });
});
