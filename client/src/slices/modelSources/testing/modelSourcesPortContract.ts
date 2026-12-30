// 模型来源切片外部端口 ModelSourcesPort 的唯一主契约：同一套断言同时驱动桌面生产适配器与内存同形适配器。
// 覆盖设置/凭据事务、分桶缓存、收藏双故障恢复与探测凭据分支；测试替身与连接细节都不在这里断言。
import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, modelsCacheFor, parseModelsCaches, parseSettings, serializeModelsCaches, serializeSettings, type Settings } from "../../../core/settings";
import type { DiscoveryProbeInput, ModelSourcesPort } from "..";
import type { ModelSourcesTestHarness } from "./fakeModelSourcesPort";

// ---- 编译期契约：四个必选窄端口、无历史明文读取方法、探测输入不提供以旧存凭据探测新地址的形态 ----
type AggregateKey = "vault" | "cacheStore" | "favoritesStore" | "discoveryProbe" | "now" | "logConnection";
type ExactAggregate = keyof ModelSourcesPort extends AggregateKey
  ? AggregateKey extends keyof ModelSourcesPort ? true : never
  : never;
const exactAggregate: ExactAggregate = true;
void exactAggregate;
type RequiredChildren = { [K in "vault" | "cacheStore" | "favoritesStore" | "discoveryProbe"]: undefined extends ModelSourcesPort[K] ? never : true };
const requiredChildren: RequiredChildren = { vault: true, cacheStore: true, favoritesStore: true, discoveryProbe: true };
void requiredChildren;
const vaultHasNoPlaintextReader: Extract<keyof ModelSourcesPort["vault"], "readApiKey" | "readSourceKey" | "getApiKey" | "apiKey"> extends never ? true : false = true;
void vaultHasNoPlaintextReader;
type StoredProbeVariant = Extract<DiscoveryProbeInput, { kind: "stored-credential" }>;
type DraftProbeVariant = Extract<DiscoveryProbeInput, { kind: "draft-key" }>;
const storedProbeHasNoAddress: "baseUrl" extends keyof StoredProbeVariant ? true : false = false;
void storedProbeHasNoAddress;
const draftProbeHasAddress: "baseUrl" extends keyof DraftProbeVariant ? true : false = true;
void draftProbeHasAddress;
const draftProbeHasKey: "draftApiKey" extends keyof DraftProbeVariant ? true : false = true;
void draftProbeHasKey;
// @ts-expect-error 已存凭据分支不提供地址字段，禁止用旧存凭据探测新地址
const storedProbeWithAddress: StoredProbeVariant = { kind: "stored-credential", prefix: "lzxsvn", baseUrl: "https://new.example" };
void storedProbeWithAddress;
// @ts-expect-error 草稿密钥分支必须同时给出一次性草稿密钥
const draftProbeWithoutKey: DraftProbeVariant = { kind: "draft-key", prefix: "openai", baseUrl: "https://api.openai.com" };
void draftProbeWithoutKey;

function settingsWithSources(concurrency = 4): string {
  const settings: Settings = {
    ...DEFAULT_SETTINGS,
    model_sources: [
      { prefix: "lzxsvn", base_url: "http://lzxsvn:3001", protocol: "openai-compatible", enabled: true },
      { prefix: "openai", base_url: "https://api.openai.com", protocol: "openai-standard", enabled: true },
    ],
    concurrency,
  };
  return serializeSettings(settings);
}

export function modelSourcesPortContract(name: string, createHarness: () => ModelSourcesTestHarness | Promise<ModelSourcesTestHarness>): void {
  describe(`${name} 的 ModelSourcesPort 共享契约`, () => {
    it("设置读取保留缺失、零字节、损坏与高版本原文；读取故障拒绝而不是伪造空内容", async () => {
      const h = await createHarness();
      const { port } = h;
      expect(await port.vault.readSettings()).toBeNull();
      h.seedSettings("");
      expect(await port.vault.readSettings()).toBe("");
      h.seedSettings("{broken");
      expect(await port.vault.readSettings()).toBe("{broken");
      const newer = JSON.stringify({ format_version: 99, base_url: "http://old", model_sources: [] });
      h.seedSettings(newer);
      expect(await port.vault.readSettings()).toBe(newer);
      h.failNextSettingsRead();
      await expect(port.vault.readSettings()).rejects.toThrow();
      expect(await port.vault.readSettings()).toBe(newer);
      expect(await port.vault.defaultTeamGatewayBaseUrl()).toMatch(/^http/);
    });

    it("凭据只有配置态与不透明修订：替换变更修订、清空归零，明文不进入任何落盘文本", async () => {
      const h = await createHarness();
      const { port } = h;
      expect((await port.vault.credentialFacts(["lzxsvn", "openai"])).lzxsvn).toEqual({ configured: false, revision: "" });
      const firstKey = "sk-secret-first-123";
      const committed = await port.vault.commit({
        writeSettings: false, settingsText: "",
        changes: [{ prefix: "lzxsvn", action: "replace", key: firstKey }],
        prefixes: ["lzxsvn", "openai"],
      });
      expect(committed.settingsWritten).toBe(false);
      expect(committed.configured).toEqual({ lzxsvn: true, openai: false });
      expect(committed.revisions.lzxsvn).toBeTruthy();
      expect(committed.revisions.lzxsvn).not.toContain(firstKey);
      expect(committed.revisions.openai).toBe("");
      expect((await port.vault.credentialFacts(["lzxsvn"])).lzxsvn).toEqual({ configured: true, revision: committed.revisions.lzxsvn });
      for (const text of [h.settingsText(), h.cacheText(), h.uiStateText()]) expect(text ?? "").not.toContain(firstKey);
      const secondKey = "sk-secret-second-456";
      const replaced = await port.vault.commit({
        writeSettings: false, settingsText: "",
        changes: [{ prefix: "lzxsvn", action: "replace", key: secondKey }],
        prefixes: ["lzxsvn"],
      });
      expect(replaced.revisions.lzxsvn).toBeTruthy();
      expect(replaced.revisions.lzxsvn).not.toBe(committed.revisions.lzxsvn);
      expect(replaced.revisions.lzxsvn).not.toContain(secondKey);
      const blank = await port.vault.commit({
        writeSettings: false, settingsText: "",
        changes: [{ prefix: "lzxsvn", action: "replace", key: "   " }],
        prefixes: ["lzxsvn"],
      });
      expect(blank.revisions.lzxsvn).toBe(replaced.revisions.lzxsvn);
      const deleted = await port.vault.commit({
        writeSettings: false, settingsText: "",
        changes: [{ prefix: "lzxsvn", action: "delete" }],
        prefixes: ["lzxsvn"],
      });
      expect(deleted.configured.lzxsvn).toBe(false);
      expect(deleted.revisions.lzxsvn).toBe("");
    });

    it("联合提交成功写盘；凭据写或设置写失败全量回滚；坏、高版本与零字节设置拒绝覆写", async () => {
      const h = await createHarness();
      const { port } = h;
      const baseline = settingsWithSources(4);
      const committed = await port.vault.commit({
        writeSettings: true, settingsText: baseline,
        changes: [{ prefix: "openai", action: "replace", key: "sk-openai-1" }],
        prefixes: ["lzxsvn", "openai"],
      });
      expect(committed.settingsWritten).toBe(true);
      expect(committed.configured).toEqual({ lzxsvn: false, openai: true });
      expect(h.settingsText()).toBe(baseline);
      const baselineFacts = await port.vault.credentialFacts(["lzxsvn", "openai"]);
      const next = settingsWithSources(7);
      h.failNextCommit("settings-write");
      await expect(port.vault.commit({
        writeSettings: true, settingsText: next,
        changes: [{ prefix: "openai", action: "delete" }, { prefix: "lzxsvn", action: "replace", key: "sk-lzxsvn-2" }],
        prefixes: ["lzxsvn", "openai"],
      })).rejects.toThrow();
      expect(h.settingsText()).toBe(baseline);
      expect(await port.vault.credentialFacts(["lzxsvn", "openai"])).toEqual(baselineFacts);
      h.failNextCommit("credentials-write");
      await expect(port.vault.commit({
        writeSettings: true, settingsText: next,
        changes: [{ prefix: "openai", action: "replace", key: "sk-openai-3" }],
        prefixes: ["openai"],
      })).rejects.toThrow();
      expect(h.settingsText()).toBe(baseline);
      expect(await port.vault.credentialFacts(["lzxsvn", "openai"])).toEqual(baselineFacts);
      for (const bad of ["", "{broken", JSON.stringify({ format_version: 2, model_sources: [] })]) {
        h.seedSettings(bad);
        await expect(port.vault.commit({
          writeSettings: true, settingsText: next,
          changes: [{ prefix: "openai", action: "replace", key: "sk-openai-4" }],
          prefixes: ["openai"],
        })).rejects.toThrow();
        expect(h.settingsText()).toBe(bad);
        expect((await port.vault.credentialFacts(["openai"])).openai).toEqual(baselineFacts.openai);
      }
    });

    it("旧格式设置允许读取迁移，但原样作为新写入被拒绝", async () => {
      const h = await createHarness();
      const { port } = h;
      const legacy = JSON.stringify({ format_version: 1, base_url: "http://lzxsvn:3001" });
      h.seedSettings(legacy);
      expect(await port.vault.readSettings()).toBe(legacy);
      expect(parseSettings(legacy).kind).toBe("ok");
      await expect(port.vault.commit({
        writeSettings: true, settingsText: legacy,
        changes: [{ prefix: "lzxsvn", action: "replace", key: "sk-legacy" }],
        prefixes: ["lzxsvn"],
      })).rejects.toThrow();
      expect(h.settingsText()).toBe(legacy);
      expect((await port.vault.credentialFacts(["lzxsvn"])).lzxsvn.configured).toBe(false);
    });

    it("联合提交串行执行：A 在设置写入阶段失败不会覆盖随后 B 已提交的设置", async () => {
      const h = await createHarness();
      const { port } = h;
      const baseline = settingsWithSources(4);
      await port.vault.commit({ writeSettings: true, settingsText: baseline, changes: [], prefixes: ["lzxsvn", "openai"] });
      const settingsB = settingsWithSources(9);
      h.failNextCommit("settings-write");
      const a = port.vault.commit({
        writeSettings: true, settingsText: settingsWithSources(7),
        changes: [{ prefix: "openai", action: "replace", key: "sk-race-a" }],
        prefixes: ["openai"],
      });
      const b = port.vault.commit({
        writeSettings: true, settingsText: settingsB,
        changes: [], prefixes: ["lzxsvn", "openai"],
      });
      await expect(a).rejects.toThrow();
      const bResult = await b;
      expect(bResult.settingsWritten).toBe(true);
      expect(h.settingsText()).toBe(settingsB);
      expect((await port.vault.credentialFacts(["lzxsvn", "openai"])).openai.configured).toBe(false);
    });

    it("发现缓存只搬运原文，并保留按来源前缀与规范化地址隔离的分桶", async () => {
      const h = await createHarness();
      const { port } = h;
      expect(await port.cacheStore.readModelsCache()).toBeNull();
      h.seedCache("");
      expect(await port.cacheStore.readModelsCache()).toBe("");
      const book = {
        version: 2 as const,
        sources: {
          lzxsvn: { prefix: "lzxsvn", base_url: "http://lzxsvn:3001/", fetched_at: "2026-12-30T00:00:00.000Z", model_ids: ["a"] },
          openai: { prefix: "openai", base_url: "https://api.openai.com/", fetched_at: "2026-12-30T00:00:00.000Z", model_ids: ["b"] },
        },
      };
      const text = serializeModelsCaches(book);
      await port.cacheStore.writeModelsCache(text);
      expect(await port.cacheStore.readModelsCache()).toBe(text);
      const read = parseModelsCaches(await port.cacheStore.readModelsCache());
      expect(modelsCacheFor(read, { prefix: "lzxsvn", base_url: "http://lzxsvn:3001" })?.model_ids).toEqual(["a"]);
      expect(modelsCacheFor(read, { prefix: "openai", base_url: "https://api.openai.com" })?.model_ids).toEqual(["b"]);
      expect(modelsCacheFor(read, { prefix: "openai", base_url: "https://api.openai.com/v2" })).toBeNull();
      expect(modelsCacheFor(read, { prefix: "lzxsvn", base_url: "https://api.openai.com" })).toBeNull();
      expect(modelsCacheFor(read, { prefix: "other", base_url: "https://api.openai.com" })).toBeNull();
      h.failNextCacheRead();
      await expect(port.cacheStore.readModelsCache()).rejects.toThrow();
      expect(await port.cacheStore.readModelsCache()).toBe(text);
      h.failNextCacheWrite();
      await expect(port.cacheStore.writeModelsCache("changed")).rejects.toThrow();
      expect(await port.cacheStore.readModelsCache()).toBe(text);
    });

    it("收藏用完整列表写回并保留界面状态里的未知字段", async () => {
      const h = await createHarness();
      const { port } = h;
      h.seedUiState(JSON.stringify({
        open_boards: ["a.ugcboard.json"], active_board: "a.ugcboard.json", last_seen_version: "1.9.15",
        favorite_models: ["lzxsvn/m1"], custom_pref: { pinned: true },
      }));
      expect(await port.favoritesStore.readFavorites()).toEqual({ favorites: ["lzxsvn/m1"], readFailed: false });
      const result = await port.favoritesStore.commitFavorites({ kind: "write-list", favorites: ["lzxsvn/m2", "openai/m3"] });
      expect(result).toEqual({ ok: true, favorites: ["lzxsvn/m2", "openai/m3"] });
      const persisted = JSON.parse(h.uiStateText() ?? "{}");
      expect(persisted.open_boards).toEqual(["a.ugcboard.json"]);
      expect(persisted.active_board).toBe("a.ugcboard.json");
      expect(persisted.last_seen_version).toBe("1.9.15");
      expect(persisted.custom_pref).toEqual({ pinned: true });
      expect(persisted.favorite_models).toEqual(["lzxsvn/m2", "openai/m3"]);
      expect(await port.favoritesStore.readFavorites()).toEqual({ favorites: ["lzxsvn/m2", "openai/m3"], readFailed: false });
    });

    it("收藏初读失败期间不覆写磁盘；恢复后用增量切换重读合并", async () => {
      const h = await createHarness();
      const { port } = h;
      const seed = JSON.stringify({ open_boards: ["a.ugcboard.json"], active_board: "a.ugcboard.json", favorite_models: ["lzxsvn/m1"], keep_me: 7 });
      h.seedUiState(seed);
      h.failNextUiRead();
      expect(await port.favoritesStore.readFavorites()).toEqual({ favorites: [], readFailed: true });
      h.failNextUiRead();
      const blocked = await port.favoritesStore.commitFavorites({ kind: "toggle-merge", modelIds: ["lzxsvn/m2"] });
      expect(blocked).toMatchObject({ ok: false, reason: "read" });
      expect(h.uiStateText()).toBe(seed);
      const merged = await port.favoritesStore.commitFavorites({ kind: "toggle-merge", modelIds: ["lzxsvn/m2"] });
      expect(merged).toEqual({ ok: true, favorites: ["lzxsvn/m1", "lzxsvn/m2"] });
      const persisted = JSON.parse(h.uiStateText() ?? "{}");
      expect(persisted.favorite_models).toEqual(["lzxsvn/m1", "lzxsvn/m2"]);
      expect(persisted.keep_me).toBe(7);
      expect(persisted.open_boards).toEqual(["a.ugcboard.json"]);
    });

    it("收藏普通写盘失败保留乐观列表，重试完整列表写回不会重复翻转", async () => {
      const h = await createHarness();
      const { port } = h;
      const seed = JSON.stringify({ open_boards: [], active_board: null, favorite_models: ["lzxsvn/m1"] });
      h.seedUiState(seed);
      expect((await port.favoritesStore.readFavorites()).favorites).toEqual(["lzxsvn/m1"]);
      h.failNextUiWrite();
      const failed = await port.favoritesStore.commitFavorites({ kind: "write-list", favorites: ["lzxsvn/m1", "lzxsvn/m2"] });
      expect(failed).toMatchObject({ ok: false, reason: "write", favorites: ["lzxsvn/m1", "lzxsvn/m2"] });
      expect(h.uiStateText()).toBe(seed);
      const retried = await port.favoritesStore.commitFavorites({ kind: "write-list", favorites: failed.favorites });
      expect(retried).toEqual({ ok: true, favorites: ["lzxsvn/m1", "lzxsvn/m2"] });
      expect(JSON.parse(h.uiStateText() ?? "{}").favorite_models).toEqual(["lzxsvn/m1", "lzxsvn/m2"]);
    });

    it("发现探测区分已存凭据与一次性草稿密钥：草稿不落盘，已存凭据只探测已提交地址", async () => {
      const h = await createHarness();
      const { port } = h;
      const draftKey = "sk-draft-once-999";
      h.queueProbe({ ok: true, ids: ["gpt-image-2.6-flare"] });
      const draft = await port.discoveryProbe.probeModels({ kind: "draft-key", prefix: "openai", baseUrl: "https://api.openai.com/", draftApiKey: `  ${draftKey}  ` });
      expect(draft).toEqual({ ok: true, ids: ["gpt-image-2.6-flare"], fetchedAt: port.now().toISOString() });
      expect(h.probeLog().at(-1)).toEqual({ prefix: "openai", baseUrl: "https://api.openai.com", credential: "draft" });
      for (const text of [h.settingsText(), h.cacheText(), h.uiStateText()]) expect(text ?? "").not.toContain(draftKey);
      expect((await port.vault.credentialFacts(["openai"])).openai.configured).toBe(false);
      const logCount = h.probeLog().length;
      const empty = await port.discoveryProbe.probeModels({ kind: "draft-key", prefix: "openai", baseUrl: "https://api.openai.com", draftApiKey: "   " });
      expect(empty).toMatchObject({ ok: false, category: "config" });
      expect(h.probeLog().length).toBe(logCount);
      const insecure = await port.discoveryProbe.probeModels({ kind: "draft-key", prefix: "openai", baseUrl: "http://api.openai.com", draftApiKey: "sk-x" });
      expect(insecure).toMatchObject({ ok: false, category: "config" });
      expect(h.probeLog().length).toBe(logCount);
      h.seedSettings(settingsWithSources(4));
      await port.vault.commit({ writeSettings: false, settingsText: "", changes: [{ prefix: "openai", action: "replace", key: "sk-openai-stored" }], prefixes: ["openai"] });
      h.queueProbe({ ok: true, ids: ["stored-model"] });
      const stored = await port.discoveryProbe.probeModels({ kind: "stored-credential", prefix: "openai" });
      expect(stored).toEqual({ ok: true, ids: ["stored-model"], fetchedAt: port.now().toISOString() });
      expect(h.probeLog().at(-1)).toEqual({ prefix: "openai", baseUrl: "https://api.openai.com", credential: "stored" });
      const beforeMissing = h.probeLog().length;
      const unknown = await port.discoveryProbe.probeModels({ kind: "stored-credential", prefix: "ghost" });
      expect(unknown).toMatchObject({ ok: false, category: "config" });
      expect(h.probeLog().length).toBe(beforeMissing);
      await port.vault.commit({ writeSettings: false, settingsText: "", changes: [{ prefix: "openai", action: "delete" }], prefixes: ["openai"] });
      const noKey = await port.discoveryProbe.probeModels({ kind: "stored-credential", prefix: "openai" });
      expect(noKey).toMatchObject({ ok: false, category: "auth" });
      expect(h.probeLog().length).toBe(beforeMissing);
      expect(h.logEntries().some((entry) => entry.stage === "list_models" && entry.ok === true)).toBe(true);
    });

    it("已提交来源地址带 /v1 时，模型发现请求按该来源的模型列表端点校验", async () => {
      const h = await createHarness();
      const { port } = h;
      const settings: Settings = {
        ...DEFAULT_SETTINGS,
        model_sources: [
          { prefix: "lzxsvn", base_url: "http://lzxsvn:3001", protocol: "openai-compatible", enabled: true },
          { prefix: "openai", base_url: "https://api.example/v1", protocol: "openai-compatible", enabled: true },
        ],
      };
      h.seedSettings(serializeSettings(settings));
      await port.vault.commit({ writeSettings: false, settingsText: "", changes: [{ prefix: "openai", action: "replace", key: "sk-v1" }], prefixes: ["openai"] });
      h.queueProbe({ ok: true, ids: ["v1-model"] });
      const stored = await port.discoveryProbe.probeModels({ kind: "stored-credential", prefix: "openai" });
      expect(stored).toEqual({ ok: true, ids: ["v1-model"], fetchedAt: port.now().toISOString() });
      expect(h.probeLog().at(-1)).toEqual({ prefix: "openai", baseUrl: "https://api.example/v1", credential: "stored" });
      h.queueProbe({ ok: true, ids: ["draft-v1-model"] });
      const draft = await port.discoveryProbe.probeModels({ kind: "draft-key", prefix: "openai", baseUrl: "https://api.example/v1", draftApiKey: "sk-draft-v1" });
      expect(draft).toEqual({ ok: true, ids: ["draft-v1-model"], fetchedAt: port.now().toISOString() });
    });

    it("探测失败返回脱敏后的结构化结果；设置不可用时已存凭据探测明确失败", async () => {
      const h = await createHarness();
      const { port } = h;
      h.seedSettings("{broken");
      const broken = await port.discoveryProbe.probeModels({ kind: "stored-credential", prefix: "lzxsvn" });
      expect(broken).toMatchObject({ ok: false, category: "config" });
      h.seedSettings(settingsWithSources(4));
      h.failNextSettingsRead();
      const unreadable = await port.discoveryProbe.probeModels({ kind: "stored-credential", prefix: "lzxsvn" });
      expect(unreadable).toMatchObject({ ok: false, category: "config" });
      await port.vault.commit({ writeSettings: false, settingsText: "", changes: [{ prefix: "openai", action: "replace", key: "sk-openai-redact" }], prefixes: ["openai"] });
      h.queueProbe({ ok: false, category: "network", status: null, message: "无法连接网关：https://api.openai.com/v1/models 失败" });
      const failed = await port.discoveryProbe.probeModels({ kind: "stored-credential", prefix: "openai" });
      expect(failed.ok).toBe(false);
      if (!failed.ok) {
        expect(failed.message).not.toContain("api.openai.com");
        expect(failed.message).toContain("[来源地址已脱敏]");
      }
    });
  });
}
