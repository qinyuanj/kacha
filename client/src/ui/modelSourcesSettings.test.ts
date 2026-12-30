import { describe, expect, it } from "vitest";
import { BUILTIN_TABLE } from "../core/capabilities";
import { DEFAULT_SOURCE_PREFIX } from "../core/modelSources";
import { createFakePort } from "../shell/testing/fakePort";
import {
  DEFAULT_SETTINGS,
  availableSourceModels,
  parseModelsCaches,
  parseSettings,
  serializeModelsCaches,
  serializeSettings,
  validateModelSources,
  type ModelSource,
  type SourceState,
} from "../core/settings";

const BUILTIN: ModelSource = { prefix: DEFAULT_SOURCE_PREFIX, base_url: "http://lzxsvn:3001", protocol: "openai-compatible", enabled: true };
const OPENAI: ModelSource = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible", enabled: true };
const MODEL = "qwen-image-3.0-pro";

describe("多来源设置与模型缓存", () => {
  it("旧 base_url 自动映射内置来源，序列化保留镜像与未知字段", () => {
    const loaded = parseSettings(JSON.stringify({ format_version: 1, base_url: "http://192.168.1.8:3001/", concurrency: 3, custom: { keep: true } }));
    expect(loaded.kind).toBe("ok");
    if (loaded.kind !== "ok") return;
    expect(loaded.settings.model_sources).toEqual([{ prefix: "lzxsvn", base_url: "http://192.168.1.8:3001", protocol: "openai-compatible", enabled: true }]);
    const raw = JSON.parse(serializeSettings(loaded.settings));
    expect(raw.base_url).toBe("http://192.168.1.8:3001");
    expect(raw.model_sources[0].base_url).toBe(raw.base_url);
    expect(raw.custom).toEqual({ keep: true });
    expect(parseSettings(serializeSettings(DEFAULT_SETTINGS)).kind).toBe("ok");
    const strict = { ...OPENAI, protocol: "openai-standard" as const };
    const roundTrip = parseSettings(serializeSettings({ ...DEFAULT_SETTINGS, model_sources: [BUILTIN, strict] }));
    expect(roundTrip.kind).toBe("ok");
    if (roundTrip.kind === "ok") expect(JSON.parse(serializeSettings(roundTrip.settings)).model_sources[1]).toEqual(strict);
  });

  it("校验前缀 slug、大小写无关唯一性、内置不可删除/改名、公网 HTTPS 与 LAN HTTP", () => {
    expect(validateModelSources([BUILTIN, OPENAI])).toBeNull();
    expect(validateModelSources([BUILTIN, { ...OPENAI, protocol: "openai-standard" }])).toBeNull();
    expect(validateModelSources([OPENAI])).toContain("lzxsvn");
    expect(validateModelSources([BUILTIN, { ...OPENAI, prefix: "OpenAI" }])).toContain("小写");
    expect(validateModelSources([BUILTIN, { ...OPENAI, prefix: "openai" }, { ...OPENAI, prefix: "openai" }])).toContain("重复");
    expect(validateModelSources([BUILTIN, { ...OPENAI, prefix: "lzxsvn" }])).toContain("重复");
    expect(validateModelSources([{ ...BUILTIN, prefix: "renamed" }])).toContain("lzxsvn");
    expect(validateModelSources([BUILTIN, { ...OPENAI, base_url: "http://api.openai.com/v1" }])).toContain("HTTPS");
    // 内置 lzxsvn 的旧团队网关地址允许明文 HTTP；同一主机名作为 BYOK 来源仍要求 HTTPS。
    expect(validateModelSources([{ ...BUILTIN, base_url: "http://team-gateway.example:3001" }])).toBeNull();
    expect(validateModelSources([BUILTIN, { ...OPENAI, base_url: "http://team-gateway.example:3001" }])).toContain("HTTPS");
    expect(validateModelSources([BUILTIN, { ...OPENAI, base_url: "http://192.168.1.20:8000/v1" }])).toBeNull();
    expect(validateModelSources([BUILTIN, { ...OPENAI, base_url: "https://user:pw@example.com/v1" }])).not.toBeNull();
    expect(parseSettings(JSON.stringify({ format_version: 1, model_sources: [{ ...OPENAI, prefix: "lzxsvn" }, { ...OPENAI, prefix: "openai" }, { ...OPENAI, prefix: "openai" }] })).kind).toBe("corrupt");
  });

  it("模型缓存按 prefix 分桶，旧单缓存仅回落 lzxsvn，更新一个来源不清空其它来源", () => {
    const legacy = JSON.stringify({ base_url: "http://lzxsvn:3001", fetched_at: "2026-01-01T00:00:00Z", model_ids: [MODEL] });
    const migrated = parseModelsCaches(legacy);
    expect(Object.keys(migrated.sources)).toEqual(["lzxsvn"]);
    expect(migrated.sources.lzxsvn.model_ids).toEqual([MODEL]);

    const v2 = serializeModelsCaches({ version: 2, sources: { lzxsvn: { ...migrated.sources.lzxsvn, prefix: "lzxsvn" }, openai: { prefix: "openai", base_url: OPENAI.base_url, fetched_at: "2026-02-01T00:00:00Z", model_ids: ["gpt-image-2.6-flare"] } } });
    expect(parseModelsCaches(v2).sources.openai.model_ids).toEqual(["gpt-image-2.6-flare"]);
  });

  it("可用来源模型为 发现∩上架∩已配密钥∩本地协议实现，同名上游模型按来源并存", () => {
    const states: Record<string, SourceState> = {
      lzxsvn: { source: BUILTIN, keyConfigured: true, discovery: { source: "live", ids: [MODEL], fetchedAt: "now" } },
      openai: { source: OPENAI, keyConfigured: true, discovery: { source: "cached", ids: [MODEL, "unknown-model"], fetchedAt: "now" } },
      empty: { source: { ...OPENAI, prefix: "empty" }, keyConfigured: false, discovery: { source: "live", ids: [MODEL], fetchedAt: "now" } },
    };
    const available = availableSourceModels(BUILTIN_TABLE, states);
    expect(available.map((item) => item.id)).toEqual(["lzxsvn/qwen-image-3.0-pro", "openai/qwen-image-3.0-pro"]);
    expect(available[1]).toMatchObject({ sourcePrefix: "openai", model: { model_id: MODEL } });

    const unsupported = {
      ...BUILTIN_TABLE,
      models: BUILTIN_TABLE.models.map((m) => m.model_id === MODEL ? { ...m, request_shape: "missing-shape" } : m),
    };
    expect(availableSourceModels(unsupported, { lzxsvn: states.lzxsvn })).toEqual([]);
    // openai-standard 只承载官方 GPT Image 2.6 形态；同一发现列表里的其它模型不进入可选清单。
    const strict: ModelSource = { ...OPENAI, prefix: "strict", protocol: "openai-standard" };
    const strictStates = { strict: { source: strict, keyConfigured: true, discovery: { source: "live" as const, ids: [MODEL, "gpt-image-2.6-flare"], fetchedAt: "now" } } };
    expect(availableSourceModels(BUILTIN_TABLE, strictStates).map((item) => item.id)).toEqual(["strict/gpt-image-2.6-flare"]);
  });

});

describe("fakePort 的现有设置事务校验与 Go 同形", () => {
  it("现有 settings.json 的 enabled 非法时拒绝覆盖并保留原文件与密钥", async () => {
    const port = createFakePort({ configuredSources: ["lzxsvn", "openai"] });
    const existing = '{"format_version":1,"base_url":"http://lzxsvn:3001","model_sources":[{"prefix":"lzxsvn","base_url":"http://lzxsvn:3001","protocol":"openai-compatible"},{"prefix":"openai","base_url":"https://api.openai.com/v1","protocol":"openai-standard","enabled":null}]}';
    let current = existing;
    const writes: string[] = [];
    port.core.settingsPorts.readSettings = async () => current;
    port.core.settingsPorts.writeSettings = async (text) => { current = text; writes.push(text); };
    const next = serializeSettings({
      ...DEFAULT_SETTINGS,
      model_sources: [...DEFAULT_SETTINGS.model_sources, { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-standard", enabled: true }],
    });
    await expect(port.core.settingsPorts.applySourceSettings!({
      writeSettings: true,
      settingsText: next,
      changes: [
        { prefix: "lzxsvn", action: "replace", key: "sk-team-should-not-commit" },
        { prefix: "openai", action: "replace", key: "sk-openai-should-not-commit" },
      ],
      prefixes: ["lzxsvn", "openai"],
    })).rejects.toMatchObject({ kind: "failed", message: expect.stringContaining("现有设置文件无效，已保留原文件") });
    expect(current).toBe(existing);
    expect(writes).toEqual([]);
    expect(port.calls.writeApiKeyForSource).toEqual([]);
    expect(port.calls.deleteApiKeyForSource).toEqual([]);
    expect(await port.core.settingsPorts.hasApiKey!("lzxsvn")).toBe(true);
    expect(await port.core.settingsPorts.hasApiKey!("openai")).toBe(true);

    // 合法的现有设置（含 enabled:false）才允许替换，证明上面的拒绝来自现有文件校验本身。
    current = serializeSettings({ ...DEFAULT_SETTINGS, model_sources: [...DEFAULT_SETTINGS.model_sources, { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-standard", enabled: false }] });
    await expect(port.core.settingsPorts.applySourceSettings!({
      writeSettings: true,
      settingsText: next,
      changes: [{ prefix: "openai", action: "replace", key: "sk-openai-new" }],
      prefixes: ["lzxsvn", "openai"],
    })).resolves.toMatchObject({ settingsWritten: true, configured: { lzxsvn: true, openai: true } });
    expect(writes).toEqual([next]);
  });

  const nextSettingsWithOpenAI = serializeSettings({
    ...DEFAULT_SETTINGS,
    model_sources: [...DEFAULT_SETTINGS.model_sources, { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-standard", enabled: true }],
  });
  const existingSources = (lzxsvnBase: string, openaiBase: string) => JSON.stringify({
    format_version: 1,
    model_sources: [
      { prefix: "lzxsvn", base_url: lzxsvnBase, protocol: "openai-compatible" },
      { prefix: "openai", base_url: openaiBase, protocol: "openai-standard" },
    ],
  });

  it("现有设置：缺 model_sources 走旧顶层地址，显式 null 或非法来源拒绝且设置、密钥与修订保持原值", async () => {
    const port = createFakePort({ configuredSources: ["lzxsvn", "openai"] });
    let current = "";
    const writes: string[] = [];
    port.core.settingsPorts.readSettings = async () => current;
    port.core.settingsPorts.writeSettings = async (text) => { current = text; writes.push(text); };
    const revisionsNow = async () => ({
      lzxsvn: await port.core.settingsPorts.credentialRevision!("lzxsvn"),
      openai: await port.core.settingsPorts.credentialRevision!("openai"),
    });
    let revisionsBefore = await revisionsNow();
    const applyText = (text: string) => port.core.settingsPorts.applySourceSettings!({
      writeSettings: true,
      settingsText: text,
      changes: [{ prefix: "openai", action: "replace", key: "sk-should-not-commit" }],
      prefixes: ["lzxsvn", "openai"],
    });
    const apply = () => applyText(nextSettingsWithOpenAI);
    const expectUnchanged = async (before: string) => {
      expect(current).toBe(before);
      expect(writes).toEqual([]);
      expect(port.calls.writeApiKeyForSource).toEqual([]);
      expect(port.calls.deleteApiKeyForSource).toEqual([]);
      expect(await port.core.settingsPorts.hasApiKey!("lzxsvn")).toBe(true);
      expect(await port.core.settingsPorts.hasApiKey!("openai")).toBe(true);
      expect(await revisionsNow()).toEqual(revisionsBefore);
    };

    // 1) 字段缺失：按旧顶层 base_url 校验并允许写入（团队网关旧 HTTP 例外）。
    const legacy = '{"format_version":1,"base_url":"http://legacy-team.example.com:3001"}';
    current = legacy;
    await expect(apply()).resolves.toMatchObject({ settingsWritten: true, configured: { lzxsvn: true, openai: true } });
    expect(writes).toEqual([nextSettingsWithOpenAI]);
    expect(await port.core.settingsPorts.hasApiKey!("openai")).toBe(true);

    // 2) 显式 null 不是“字段缺失”：Go 的 json.RawMessage 会进入来源列表校验并拒绝，不回退旧地址。
    revisionsBefore = await revisionsNow();
    port.calls.writeApiKeyForSource.length = 0;
    writes.length = 0;
    const nullSources = '{"format_version":1,"base_url":"http://legacy-team.example.com:3001","model_sources":null}';
    current = nullSources;
    await expect(apply()).rejects.toMatchObject({ kind: "failed", message: expect.stringContaining("现有设置文件无效，已保留原文件") });
    await expectUnchanged(nullSources);

    // 3) 内置 lzxsvn 的旧公网 HTTP 迁移允许；用户来源公网 HTTP 仍拒绝。
    port.calls.writeApiKeyForSource.length = 0;
    writes.length = 0;
    const builtinHttp = existingSources("http://legacy-team.example.com:3001", "https://api.openai.com/v1");
    current = builtinHttp;
    await expect(apply()).resolves.toMatchObject({ settingsWritten: true });
    expect(writes).toEqual([nextSettingsWithOpenAI]);

    revisionsBefore = await revisionsNow();
    port.calls.writeApiKeyForSource.length = 0;
    writes.length = 0;
    const userHttp = existingSources("http://legacy-team.example.com:3001", "http://api.example.com/v1");
    current = userHttp;
    await expect(apply()).rejects.toMatchObject({ kind: "failed", message: expect.stringContaining("公网来源必须使用 HTTPS") });
    await expectUnchanged(userHttp);
  });

  it("新写入请求：缺 model_sources 或显式 null 拒绝，内置旧 HTTP 允许而用户公网 HTTP 拒绝，失败不改设置、密钥与修订", async () => {
    const port = createFakePort({ configuredSources: ["lzxsvn", "openai"] });
    let current = serializeSettings({
      ...DEFAULT_SETTINGS,
      model_sources: [...DEFAULT_SETTINGS.model_sources, { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-standard", enabled: true }],
    });
    const writes: string[] = [];
    port.core.settingsPorts.readSettings = async () => current;
    port.core.settingsPorts.writeSettings = async (text) => { current = text; writes.push(text); };
    const revisionsBefore = {
      lzxsvn: await port.core.settingsPorts.credentialRevision!("lzxsvn"),
      openai: await port.core.settingsPorts.credentialRevision!("openai"),
    };
    const applyText = (text: string) => port.core.settingsPorts.applySourceSettings!({
      writeSettings: true,
      settingsText: text,
      changes: [{ prefix: "openai", action: "replace", key: "sk-should-not-commit" }],
      prefixes: ["lzxsvn", "openai"],
    });
    const expectRejected = async (text: string, message: string) => {
      const snapshot = current;
      await expect(applyText(text)).rejects.toMatchObject({ kind: "failed", message: expect.stringContaining(message) });
      expect(current).toBe(snapshot);
      expect(writes).toEqual([]);
      expect(port.calls.writeApiKeyForSource).toEqual([]);
      expect(port.calls.deleteApiKeyForSource).toEqual([]);
      expect(await port.core.settingsPorts.hasApiKey!("lzxsvn")).toBe(true);
      expect(await port.core.settingsPorts.hasApiKey!("openai")).toBe(true);
      expect(await port.core.settingsPorts.credentialRevision!("lzxsvn")).toBe(revisionsBefore.lzxsvn);
      expect(await port.core.settingsPorts.credentialRevision!("openai")).toBe(revisionsBefore.openai);
    };

    await expectRejected(JSON.stringify({ format_version: 1 }), "内置 lzxsvn 来源必须存在");
    await expectRejected(JSON.stringify({ format_version: 1, model_sources: null }), "内置 lzxsvn 来源必须存在");
    await expectRejected(existingSources("http://legacy-team.example.com:3001", "http://api.example.com/v1"), "公网来源必须使用 HTTPS");

    // 内置 lzxsvn 的旧 HTTP 公网地址可在新请求中迁移保存；用户来源仍必须 HTTPS。
    const migration = existingSources("http://legacy-team.example.com:3001", "https://api.openai.com/v1");
    await expect(applyText(migration)).resolves.toMatchObject({ settingsWritten: true, configured: { lzxsvn: true, openai: true } });
    expect(writes).toEqual([migration]);
    expect(current).toBe(migration);
  });
});
