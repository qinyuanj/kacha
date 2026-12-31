import { describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS } from "../../core/settings";
import { concurrencyOnBlur, connectionText, discoveryText, sourceDraftView, sourcesDraftValid } from "./settingsPanelView";

describe("来源草稿校验与视图文案", () => {
  it("草稿校验、明文 HTTP 例外、constructor 前缀与合并文案", () => {
    const builtinDraft = { key: "d1", prefix: "lzxsvn", base_url: "http://127.0.0.1:8080", protocol: "openai-compatible" as const, apiKeyDraft: "k", originalPrefix: "lzxsvn" };
    expect(sourceDraftView({ draft: builtinDraft, sources: DEFAULT_SETTINGS.model_sources, keyConfigured: true, testing: false, saving: false })).toMatchObject({ plainHttp: true, canTest: true, canDelete: false });
    // 内置 lzxsvn 的旧团队网关主机名允许明文 HTTP；BYOK 使用同样地址仍报公网 HTTPS 错误。
    const legacyTeam = { ...builtinDraft, base_url: "http://team-gateway.example:3001" };
    expect(sourceDraftView({ draft: legacyTeam, sources: DEFAULT_SETTINGS.model_sources, keyConfigured: true, testing: false, saving: false })).toMatchObject({ urlError: null, plainHttp: true });
    const byokDraft = { key: "d2", prefix: "openai", base_url: "http://team-gateway.example:3001", protocol: "openai-compatible" as const, apiKeyDraft: "k", originalPrefix: null };
    expect(sourceDraftView({ draft: byokDraft, sources: DEFAULT_SETTINGS.model_sources, keyConfigured: false, testing: false, saving: false }).urlError).toContain("HTTPS");
    expect(sourcesDraftValid({ drafts: [builtinDraft], sources: DEFAULT_SETTINGS.model_sources, keyConfigured: { lzxsvn: true }, testing: false, saving: false })).toBe(true);
    // constructor 是合法新前缀；keyConfigured 只读自有键，原型上的同名属性不能被当成“已配置”。
    const ctorSource = { prefix: "constructor", base_url: "https://constructor.example/v1", protocol: "openai-compatible" as const };
    const ctorDraft = { key: "d3", prefix: "constructor", base_url: ctorSource.base_url, protocol: "openai-compatible" as const, apiKeyDraft: "", originalPrefix: "constructor" };
    expect(sourceDraftView({ draft: { ...byokDraft, prefix: "constructor", base_url: ctorSource.base_url }, sources: DEFAULT_SETTINGS.model_sources, keyConfigured: false, testing: false, saving: false }).prefixError).toBeNull();
    expect(sourceDraftView({ draft: ctorDraft, sources: [...DEFAULT_SETTINGS.model_sources, ctorSource], keyConfigured: false, testing: false, saving: false })).toMatchObject({ canClearKey: false, canTest: false, prefixLocked: true });
    expect(sourcesDraftValid({ drafts: [ctorDraft], sources: [...DEFAULT_SETTINGS.model_sources, ctorSource], keyConfigured: {}, testing: false, saving: false })).toBe(true);
    expect(concurrencyOnBlur("99", 3)).toBe("10");
    expect(connectionText({ ok: true, count: 2 })).toContain("2");
    expect(connectionText({ ok: false, message: "err" })).toBe("err");
    expect(discoveryText({ source: "live", fetchedAt: "2026-01-01T00:00:00Z" })).toContain("已从网关获取");
    expect(discoveryText({ source: "cached" })).toContain("使用缓存");
    expect(discoveryText({ source: "none" })).toContain("尚未从网关获取");
  });
});
