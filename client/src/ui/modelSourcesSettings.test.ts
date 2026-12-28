import { describe, expect, it, vi } from "vitest";
import { BUILTIN_TABLE } from "../core/capabilities";
import type { FetchLike } from "../core/gateway";
import { DEFAULT_SOURCE_PREFIX } from "../core/modelSources";
import { createFakePort } from "../shell/testing/fakePort";
import {
  DEFAULT_SETTINGS,
  availableSourceModels,
  loadSettings,
  parseModelsCaches,
  parseSettings,
  probeSourceModels,
  refreshSourceModels,
  saveSettingsForSources,
  serializeModelsCaches,
  serializeSettings,
  validateModelSources,
  type ModelSource,
  type Settings,
  type SettingsPorts,
  type SourceState,
} from "../core/settings";

const BUILTIN: ModelSource = { prefix: DEFAULT_SOURCE_PREFIX, base_url: "http://lzxsvn:3001", protocol: "openai-compatible", enabled: true };
const OPENAI: ModelSource = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible", enabled: true };
const MODEL = "qwen-image-3.0-pro";

function ports(overrides: Partial<SettingsPorts> = {}): SettingsPorts {
  const keys = new Map<string, string>([[DEFAULT_SOURCE_PREFIX, "sk-team"]]);
  return {
    readSettings: async () => null,
    defaultBaseUrl: async () => BUILTIN.base_url,
    writeSettings: async () => undefined,
    readModelsCache: async () => null,
    writeModelsCache: async () => undefined,
    hasApiKey: async (prefix) => keys.has(prefix),
    writeApiKeyForSource: async (prefix, key) => { keys.set(prefix, key); },
    deleteApiKeyForSource: async (prefix) => { keys.delete(prefix); },
    fetch: async () => ({ status: 500, headers: { get: () => null }, text: async () => "", arrayBuffer: async () => new ArrayBuffer(0) }),
    now: () => new Date("2026-12-26T00:00:00Z"),
    log: () => undefined,
    ...overrides,
  };
}

function atomicPorts(settingsText: string | null = null, overrides: Partial<SettingsPorts> = {}): SettingsPorts {
  const keys = new Map<string, string>([[DEFAULT_SOURCE_PREFIX, "sk-team"]]);
  const state = { settingsText };
  return ports({
    readSettings: async () => state.settingsText,
    writeSettings: async (text) => { state.settingsText = text; },
    hasApiKey: async (prefix) => keys.has(prefix),
    writeApiKeyForSource: async (prefix, key) => { keys.set(prefix, key); },
    deleteApiKeyForSource: async (prefix) => { keys.delete(prefix); },
    applySourceSettings: async (request) => {
      // 模拟桌面壳事务：先构造候选 keys，全部成功才一起提交，任一失败时 settings 与 keys 均不变。
      const nextKeys = new Map(keys);
      for (const change of request.changes) {
        if (change.action === "replace") nextKeys.set(change.prefix, change.key);
        else nextKeys.delete(change.prefix);
      }
      keys.clear();
      for (const [k, v] of nextKeys) keys.set(k, v);
      if (request.writeSettings) state.settingsText = request.settingsText;
      return { settingsWritten: request.writeSettings, configured: Object.fromEntries(request.prefixes.map((p) => [p, keys.has(p)])) };
    },
    ...overrides,
  });
}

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

  it("载入只查询每源是否已配置，不回读明文；草稿测连纯探测不写缓存，正式刷新才落盘并只回落同源同地址缓存", async () => {
    const calls: { prefix: string; url: string; draft?: string; persisted: boolean }[] = [];
    const fetch: FetchLike = async (url, init) => {
      const source = (init as unknown as { source?: { prefix: string; baseUrl: string; draftApiKey?: string } }).source;
      calls.push({ prefix: source?.prefix ?? "", url, draft: source?.draftApiKey, persisted: Boolean(source?.prefix) });
      return { status: 200, headers: { get: () => null }, text: async () => JSON.stringify({ data: [{ id: MODEL }] }), arrayBuffer: async () => new ArrayBuffer(0) };
    };
    const p = ports({ fetch, readSettings: async () => serializeSettings({ ...DEFAULT_SETTINGS, model_sources: [BUILTIN, OPENAI] }) });
    const initial = await loadSettings(p);
    expect(initial.sources.map((s) => [s.source.prefix, s.keyConfigured])).toEqual([["lzxsvn", true], ["openai", false]]);
    expect("apiKey" in initial).toBe(false);
    expect("readApiKey" in p).toBe(false);

    const written: string[] = [];
    const writeApiKeyForSource = vi.fn(async () => undefined);
    const p2 = ports({ fetch, writeApiKeyForSource, writeModelsCache: async (text) => { written.push(text); } });
    const cache = parseModelsCaches(null);
    const draft = await refreshSourceModels(p2, OPENAI, "sk-draft", cache);
    expect(draft.ok).toBe(true);
    if (draft.ok) expect(draft.discovery).toMatchObject({ source: "live", ids: [MODEL] });
    expect(writeApiKeyForSource).not.toHaveBeenCalled();
    expect(calls.at(-1)).toMatchObject({ prefix: "openai", draft: "sk-draft", persisted: true });
    // 草稿结果不落正式缓存，旧盘缓存与当前发现都不受污染。
    expect(written).toEqual([]);
    expect(cache).toEqual({ version: 2, sources: {} });

    // 正式刷新（无草稿）才写缓存。
    const formal = await refreshSourceModels(p2, OPENAI, undefined, cache);
    expect(formal.ok).toBe(true);
    expect(JSON.parse(written.at(-1)!).sources.openai.model_ids).toEqual([MODEL]);

    // 草稿失败不回落正式缓存；正式刷新失败只回落同来源同地址缓存。
    const offlineFetch: FetchLike = async () => { throw new Error("offline"); };
    const staleBook = { version: 2 as const, sources: { openai: { prefix: "openai", base_url: OPENAI.base_url, fetched_at: "old", model_ids: [MODEL] } } };
    const draftFailed = await refreshSourceModels(ports({ fetch: offlineFetch }), OPENAI, "sk-draft-wrong", staleBook);
    expect(draftFailed.ok).toBe(false);
    if (!draftFailed.ok) expect(draftFailed.discovery).toEqual({ source: "none", failed: true });
    const formalFailed = await refreshSourceModels(ports({ fetch: offlineFetch }), OPENAI, undefined, staleBook);
    expect(formalFailed).toMatchObject({ ok: false, discovery: { source: "cached", ids: [MODEL], fetchedAt: "old" } });
    const failedOther = await refreshSourceModels(ports({ fetch: offlineFetch }), OPENAI, undefined, { version: 2, sources: { lzxsvn: { prefix: "lzxsvn", base_url: BUILTIN.base_url, fetched_at: "old", model_ids: [MODEL] } } });
    expect(failedOther.ok).toBe(false);
    if (!failedOther.ok) expect(failedOther.discovery.source).toBe("none");
  });

  it("保存经原子端口一次提交 settings 与密钥，不触碰其它来源；失败不改地址且无事务端口拒绝半保存", async () => {
    const next: Settings = { ...DEFAULT_SETTINGS, model_sources: [BUILTIN, { ...OPENAI, protocol: "openai-standard" }] };
    const base = atomicPorts(serializeSettings(DEFAULT_SETTINGS));
    const apply = vi.fn(base.applySourceSettings!);
    const writeSettings = vi.fn(base.writeSettings);
    const p = { ...base, applySourceSettings: apply, writeSettings };
    const result = await saveSettingsForSources(p, { fileKind: "ok", configured: { lzxsvn: true, openai: true } }, next, [
      { prefix: "openai", action: "replace", key: "sk-new" },
      { prefix: "gone", action: "delete" },
    ]);
    expect(result).toEqual({ ok: true, settingsWritten: true, configured: { lzxsvn: true, openai: true } });
    expect(apply).toHaveBeenCalledOnce();
    expect(writeSettings).not.toHaveBeenCalled();
    expect(JSON.parse((await p.readSettings())!).model_sources).toEqual([BUILTIN, { ...OPENAI, protocol: "openai-standard" }]);
    expect(await p.hasApiKey!("openai")).toBe(true);
    expect(await p.hasApiKey!("gone")).toBe(false);
    expect(await p.hasApiKey!("lzxsvn")).toBe(true);

    const writeSettingsOnFailure = vi.fn(async () => undefined);
    const writeKeyOnFailure = vi.fn(async () => undefined);
    const bad = await saveSettingsForSources(ports({
      writeSettings: writeSettingsOnFailure,
      writeApiKeyForSource: writeKeyOnFailure,
      applySourceSettings: async () => { throw new Error("DPAPI down"); },
    }), { fileKind: "ok", configured: {} }, next, [{ prefix: "openai", action: "replace", key: "x" }]);
    expect(bad).toEqual({ ok: false, error: "DPAPI down" });
    expect(writeSettingsOnFailure).not.toHaveBeenCalled();
    expect(writeKeyOnFailure).not.toHaveBeenCalled();

    // 旧替身没有事务端口：拒绝同时写 settings 与密钥，不产生半保存。
    const legacyWrite = vi.fn(async () => undefined);
    const legacyKey = vi.fn(async () => undefined);
    const legacy = await saveSettingsForSources(ports({ writeSettings: legacyWrite, writeApiKeyForSource: legacyKey }), { fileKind: "ok", configured: {} }, next, [{ prefix: "openai", action: "replace", key: "x" }]);
    expect(legacy).toMatchObject({ ok: false, error: expect.stringContaining("不支持原子保存") });
    expect(legacyWrite).not.toHaveBeenCalled();
    expect(legacyKey).not.toHaveBeenCalled();
  });

  it("saveSettingsForSources 拒绝非法来源，旧端口仅改密钥或仅改可写设置时完成并保留失败结果", async () => {
    const invalidNext: Settings = { ...DEFAULT_SETTINGS, model_sources: [BUILTIN, { ...OPENAI, prefix: "BAD PREFIX" }] };
    const never = vi.fn(async () => undefined);
    const invalid = await saveSettingsForSources(ports({ writeSettings: never }), { fileKind: "ok", configured: {} }, invalidNext, []);
    expect(invalid).toMatchObject({ ok: false, error: expect.stringContaining("来源前缀") });
    expect(never).not.toHaveBeenCalled();

    // 旧端口仅改密钥：replace + delete + 空白草稿过滤，settings 不写。
    const state = new Map<string, string>([[DEFAULT_SOURCE_PREFIX, "sk-team"]]);
    let writtenSettings: string | null = null;
    const keyOnlyPort = ports({
      writeSettings: async (text) => { writtenSettings = text; },
      writeApiKeyForSource: async (prefix, key) => { state.set(prefix, key); },
      deleteApiKeyForSource: async (prefix) => { state.delete(prefix); },
    });
    const keyOnly = await saveSettingsForSources(
      keyOnlyPort,
      { fileKind: "unreadable", configured: { lzxsvn: true, old: true } },
      DEFAULT_SETTINGS,
      [
        { prefix: "openai", action: "replace", key: "sk-added" },
        { prefix: "old", action: "delete" },
        { prefix: "blank", action: "replace", key: "  " },
      ],
    );
    expect(keyOnly).toEqual({ ok: true, settingsWritten: false, configured: { lzxsvn: true, old: false, openai: true } });
    expect(state.get("openai")).toBe("sk-added");
    expect(state.has("old")).toBe(false);
    expect(writtenSettings).toBeNull();

    // 旧端口密钥替换/清除失败都返回明确错误，且不误报已保存。
    for (const [change, message] of [
      [{ prefix: "openai", action: "replace", key: "sk" } as const, "保存来源 openai 的 API 密钥失败：disk full"],
      [{ prefix: "openai", action: "delete" } as const, "保存来源 openai 的 API 密钥失败：disk full"],
    ] as const) {
      const failPort = ports({
        ...(change.action === "replace"
          ? { writeApiKeyForSource: async () => { throw new Error("disk full"); } }
          : { deleteApiKeyForSource: async () => { throw new Error("disk full"); } }),
      });
      const failed = await saveSettingsForSources(failPort, { fileKind: "unreadable", configured: {} }, DEFAULT_SETTINGS, [change]);
      expect(failed).toEqual({ ok: false, error: message });
    }

    // 旧端口仅改设置（ok 可写）：成功写入序列化文本；写盘失败返回错误。
    let text = "";
    const okWrite = vi.fn(async (value: string) => { text = value; });
    const settingsOnly = await saveSettingsForSources(
      ports({ writeSettings: okWrite }),
      { fileKind: "ok", configured: { lzxsvn: true } },
      DEFAULT_SETTINGS,
      [{ prefix: "blank", action: "replace", key: "" }],
    );
    expect(settingsOnly).toEqual({ ok: true, settingsWritten: true, configured: { lzxsvn: true } });
    expect(okWrite).toHaveBeenCalledOnce();
    expect(parseSettings(text).kind).toBe("ok");

    // corrupt 文件不可覆盖：即使本次改了设置或同时提交密钥，settings.json 写入标志也必须为 false 且不带文本。
    const corruptLegacyWrite = vi.fn(async () => undefined);
    const corruptLegacy = await saveSettingsForSources(
      ports({ writeSettings: corruptLegacyWrite }),
      { fileKind: "corrupt", configured: { lzxsvn: true } },
      { ...DEFAULT_SETTINGS, concurrency: 9 },
      [],
    );
    expect(corruptLegacy).toEqual({ ok: true, settingsWritten: false, configured: { lzxsvn: true } });
    expect(corruptLegacyWrite).not.toHaveBeenCalled();

    const corruptAtomic = vi.fn(async (request: Parameters<NonNullable<SettingsPorts["applySourceSettings"]>>[0]) => ({
      settingsWritten: request.writeSettings,
      configured: Object.fromEntries(request.prefixes.map((prefix): [string, boolean] => [prefix, prefix !== "constructor"])),
    }));
    const corruptAtomicWrite = vi.fn(async () => undefined);
    const corruptResult = await saveSettingsForSources(
      ports({ writeSettings: corruptAtomicWrite, applySourceSettings: corruptAtomic }),
      { fileKind: "corrupt", configured: { lzxsvn: true } },
      { ...DEFAULT_SETTINGS, model_sources: [BUILTIN, { ...OPENAI, prefix: "constructor", base_url: "https://constructor.example/v1" }] },
      [{ prefix: "openai", action: "replace", key: "sk-new" }],
    );
    expect(corruptResult).toMatchObject({ ok: true, settingsWritten: false });
    expect(corruptAtomic).toHaveBeenCalledOnce();
    expect(corruptAtomic.mock.calls[0][0]).toMatchObject({ writeSettings: false, settingsText: "" });
    expect(corruptAtomicWrite).not.toHaveBeenCalled();

    const failWrite = vi.fn(async () => { throw new Error("read-only"); });
    const writeFailed = await saveSettingsForSources(
      ports({ writeSettings: failWrite }),
      { fileKind: "ok", configured: { lzxsvn: true } },
      DEFAULT_SETTINGS,
      [],
    );
    expect(writeFailed).toEqual({ ok: false, error: "read-only" });
    expect(failWrite).toHaveBeenCalledOnce();

    // 不写设置（unreadable/newer）且无有效密钥变更：保留基线，不触碰任何写入。
    const untouched = vi.fn(async () => undefined);
    const noWrite = await saveSettingsForSources(
      ports({ writeSettings: untouched, writeApiKeyForSource: untouched, deleteApiKeyForSource: untouched }),
      { fileKind: "newer", configured: { lzxsvn: true } },
      DEFAULT_SETTINGS,
      [],
    );
    expect(noWrite).toEqual({ ok: true, settingsWritten: false, configured: { lzxsvn: true } });
    expect(untouched).not.toHaveBeenCalled();
  });

  it("constructor 是合法来源前缀：新增、同源清密钥与删除来源都按自有键提交并返回修订", async () => {
    const CTOR: ModelSource = { prefix: "constructor", base_url: "https://constructor.example/v1", protocol: "openai-compatible" };
    const base = atomicPorts(serializeSettings(DEFAULT_SETTINGS));
    const withRevisions: SettingsPorts = {
      ...base,
      applySourceSettings: async (request) => {
        const committed = await base.applySourceSettings!(request);
        return { ...committed, revisions: Object.fromEntries(request.prefixes.map((prefix): [string, string] => [prefix, `rev-${prefix}`])) };
      },
    };
    const nextWithCtor: Settings = { ...DEFAULT_SETTINGS, model_sources: [BUILTIN, CTOR] };
    const added = await saveSettingsForSources(withRevisions, { fileKind: "ok", configured: { lzxsvn: true } }, nextWithCtor, [
      { prefix: "constructor", action: "replace", key: "sk-ctor" },
    ]);
    expect(added.ok).toBe(true);
    if (!added.ok) return;
    expect(added.settingsWritten).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(added.configured, "constructor")).toBe(true);
    expect(added.configured["constructor"]).toBe(true);
    expect(Object.prototype.hasOwnProperty.call(added.revisions ?? {}, "constructor")).toBe(true);
    expect(added.revisions?.["constructor"]).toBe("rev-constructor");
    expect(JSON.parse((await base.readSettings())!).model_sources.map((source: ModelSource) => source.prefix)).toEqual(["lzxsvn", "constructor"]);

    const cleared = await saveSettingsForSources(withRevisions, { fileKind: "ok", configured: { lzxsvn: true, constructor: true } }, nextWithCtor, [
      { prefix: "constructor", action: "delete" },
    ]);
    expect(cleared.ok).toBe(true);
    if (!cleared.ok) return;
    expect(Object.prototype.hasOwnProperty.call(cleared.configured, "constructor")).toBe(true);
    expect(cleared.configured["constructor"]).toBe(false);

    const removed = await saveSettingsForSources(withRevisions, { fileKind: "ok", configured: { lzxsvn: true, constructor: true } }, DEFAULT_SETTINGS, [
      { prefix: "constructor", action: "delete" },
    ]);
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(Object.prototype.hasOwnProperty.call(removed.configured, "constructor")).toBe(false);
    expect(JSON.parse((await base.readSettings())!).model_sources.map((source: ModelSource) => source.prefix)).toEqual(["lzxsvn"]);
  });

  it("测连失败的诊断日志与返回文案脱敏来源地址，同时保留类别、状态码与来源标识", async () => {
    const SECRET_SOURCE: ModelSource = { prefix: "openai", base_url: "https://secret-relay.example:8443/v1", protocol: "openai-compatible" };
    const logs: Record<string, unknown>[] = [];
    const network = await probeSourceModels(ports({
      log: (_kind, fields) => { logs.push(fields); },
      fetch: async () => { throw new Error('无法连接网关：Get "https://secret-relay.example:8443/v1/models": dial tcp: connect refused'); },
    }), SECRET_SOURCE);
    expect(network.ok).toBe(false);
    if (!network.ok) {
      expect(network.message).not.toContain("secret-relay.example");
      expect(network.message).not.toContain("8443");
      expect(network.message).toContain("来源地址已脱敏");
    }
    expect(logs.at(-1)).toMatchObject({ stage: "list_models", ok: false, source: "openai", category: "network" });
    expect(String(logs.at(-1)?.message)).not.toContain("secret-relay.example");
    expect(String(logs.at(-1)?.message)).not.toContain("8443");
    expect(String(logs.at(-1)?.message)).toContain("来源地址已脱敏");

    const serverLogs: Record<string, unknown>[] = [];
    const server = await probeSourceModels(ports({
      log: (_kind, fields) => { serverLogs.push(fields); },
      fetch: async () => ({
        status: 503,
        headers: { get: () => null },
        text: async () => JSON.stringify({ error: { message: "upstream https://secret-relay.example:8443/v1/models unavailable" } }),
        arrayBuffer: async () => new ArrayBuffer(0),
      }),
    }), SECRET_SOURCE);
    expect(server.ok).toBe(false);
    if (!server.ok) {
      expect(server.message).not.toContain("secret-relay.example");
      expect(server.message).not.toContain("8443");
      expect(server.message).toContain("来源地址已脱敏");
    }
    expect(serverLogs.at(-1)).toMatchObject({ ok: false, source: "openai", category: "server", status_code: 503 });
    expect(String(serverLogs.at(-1)?.message)).not.toContain("secret-relay.example");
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
