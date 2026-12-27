import { describe, expect, it } from "vitest";
import { BUILTIN_TABLE } from "./capabilities";
import {
  DEFAULT_SOURCE_PREFIX,
  resolveSourceRoute,
  resumeNeedsSourceKey,
  type ModelSource,
} from "./modelSources";
import {
  DEFAULT_SETTINGS,
  availableSourceModels,
  defaultSourceTaskModel,
  parseSettings,
  projectSourceModels,
  serializeSettings,
  validateModelSources,
  type SourceState,
} from "./settings";
import { sourceStateReasons } from "./taskView";

const TEAM: ModelSource = { prefix: DEFAULT_SOURCE_PREFIX, base_url: "http://lzxsvn:3001", protocol: "openai-compatible", enabled: true };
const OPENAI: ModelSource = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible", enabled: true };
const QWEN = "qwen-image-3.0-pro";
const FLARE = "gpt-image-2.6-flare";

function enabledState(source: ModelSource, ids: string[] = [QWEN], keyConfigured = true): SourceState {
  return { source, keyConfigured, discovery: { source: "live", ids, fetchedAt: "2026-12-27T00:00:00Z" } };
}

describe("模型来源启停持久化", () => {
  it("旧设置缺失启停字段按启用读取；显式停用往返保存不丢，且不改其它字段", () => {
    const legacy = parseSettings(JSON.stringify({ format_version: 1, model_sources: [TEAM, OPENAI] }));
    expect(legacy.kind).toBe("ok");
    if (legacy.kind !== "ok") return;
    expect(legacy.settings.model_sources).toEqual([
      { ...TEAM, enabled: true },
      { ...OPENAI, enabled: true },
    ]);

    const disabled: ModelSource = { ...OPENAI, enabled: false };
    const next = { ...DEFAULT_SETTINGS, model_sources: [TEAM, disabled] };
    const raw = JSON.parse(serializeSettings(next));
    expect(raw.model_sources).toEqual([TEAM, disabled]);
    const reloaded = parseSettings(JSON.stringify(raw));
    expect(reloaded.kind).toBe("ok");
    if (reloaded.kind === "ok") expect(reloaded.settings.model_sources).toEqual([TEAM, disabled]);
    expect(DEFAULT_SETTINGS.model_sources[0]).toMatchObject({ prefix: "lzxsvn", enabled: true });
  });

  it("启停字段必须是布尔值，非法值不能伪装成启用或停用", () => {
    expect(validateModelSources([TEAM, { ...OPENAI, enabled: "false" as never }])).toContain("启停");
    expect(parseSettings(JSON.stringify({ format_version: 1, model_sources: [TEAM, { ...OPENAI, enabled: 0 }] })).kind).toBe("corrupt");
  });
});

describe("单一资格投影", () => {
  it("匹配计数保留能力∩发现∩实现∩协议事实，停用或缺少密钥只关闭可选资格", () => {
    const disabled = { ...OPENAI, prefix: "off", enabled: false };
    const projection = projectSourceModels(BUILTIN_TABLE, enabledState(disabled, [QWEN, FLARE, "not-shelved"]));
    expect(projection).toMatchObject({ sourcePrefix: "off", enabled: false, upstreamCount: 3, matchedCount: 2, availableCount: 0 });
    expect(projection.models.find((item) => item.model.model_id === QWEN)).toMatchObject({ matched: true, available: false });
    expect(projection.availableSourceModels).toEqual([]);

    const noKey = projectSourceModels(BUILTIN_TABLE, enabledState({ ...OPENAI, prefix: "nokey" }, [QWEN], false));
    expect(noKey).toMatchObject({ enabled: true, matchedCount: 1, availableCount: 0 });
    expect(noKey.models.find((item) => item.model.model_id === QWEN)?.available).toBe(false);
  });

  it("协议不兼容、未实现请求形态和未发现都不算匹配，严格协议只挑官方支持的形态", () => {
    const strict = projectSourceModels(BUILTIN_TABLE, enabledState({ ...OPENAI, prefix: "strict", protocol: "openai-standard" }, [QWEN, FLARE]));
    expect(strict).toMatchObject({ upstreamCount: 2, matchedCount: 1, availableCount: 1 });
    expect(strict.models.find((item) => item.model.model_id === QWEN)).toMatchObject({ protocolCompatible: false, matched: false, available: false });
    expect(strict.availableSourceModels.map((item) => item.id)).toEqual([`strict/${FLARE}`]);

    const unsupported = {
      ...BUILTIN_TABLE,
      models: BUILTIN_TABLE.models.map((model) => model.model_id === QWEN ? { ...model, request_shape: "missing-shape" } : model),
    };
    const unavailable = projectSourceModels(unsupported, enabledState({ ...OPENAI, prefix: "relay" }, [QWEN, "not-shelved"]));
    expect(unavailable).toMatchObject({ upstreamCount: 2, matchedCount: 0, availableCount: 0 });
    expect(unavailable.models.find((item) => item.model.model_id === QWEN)).toMatchObject({ discovered: true, implemented: false, matched: false });

    const none = projectSourceModels(BUILTIN_TABLE, { source: OPENAI, keyConfigured: true, discovery: { source: "none", failed: true } });
    expect(none).toMatchObject({ upstreamCount: 0, matchedCount: 0, availableCount: 0 });
  });
});

describe("启停影响选模、任务视图与付费提交守卫", () => {
  it("停用来源不进入候选项，也不被最近选择或收藏式推理重新选中；全部停用时没有离线回退", () => {
    const off = { ...OPENAI, prefix: "off", enabled: false };
    const on = { ...OPENAI, prefix: "on", enabled: true };
    const states = [enabledState(off), enabledState(on)];
    expect(availableSourceModels(BUILTIN_TABLE, states).map((item) => item.id)).toEqual([`on/${QWEN}`]);
    expect(defaultSourceTaskModel(BUILTIN_TABLE, states, `off/${QWEN}`)).toBe(`on/${QWEN}`);
    expect(defaultSourceTaskModel(BUILTIN_TABLE, [enabledState(off)], `off/${QWEN}`)).toBeNull();
  });

  it("停用来源的已引用任务保留原标识，以明确原因标为不可用，付费路由同样拒绝", () => {
    const off = { ...OPENAI, enabled: false };
    const state = enabledState(off);
    expect(sourceStateReasons("openai", BUILTIN_TABLE.models.find((model) => model.model_id === QWEN)!, state)).toContainEqual({
      kind: "sourceDisabled",
      category: "error",
      text: "模型来源 openai 已停用，不可选",
    });
    const target = { baseUrl: "https://legacy.invalid", apiKey: "", sources: [off], sourceKeys: { openai: true }, sourceStates: { openai: state } };
    expect(resolveSourceRoute(target, `openai/${QWEN}`)).toMatchObject({ ok: false, code: "source_disabled", reason: expect.stringContaining("已停用") });
  });

  it("原提交来源续查不因停用改投或失败，保留同址与凭据修订约束；缺钥续查仍按原规则等待", () => {
    const off = { ...OPENAI, enabled: false };
    const state = enabledState(off);
    const target = {
      baseUrl: "https://legacy.invalid", apiKey: "", sources: [off], sourceKeys: { openai: true },
      sourceCredentials: { openai: "rev-openai" }, sourceStates: { openai: state },
    };
    const remote = { source_prefix: "openai", base_url: "https://api.openai.com/v1/" };
    expect(resolveSourceRoute(target, `openai/${FLARE}`, remote)).toMatchObject({
      ok: true,
      route: { prefix: "openai", baseUrl: "https://api.openai.com/v1", managedCredential: true, credentialRevision: "rev-openai" },
    });
    expect(resolveSourceRoute(target, `openai/${FLARE}`, { source_prefix: "openai", base_url: "https://changed.example/v1" })).toMatchObject({ ok: false, code: "address_changed" });
    expect(resolveSourceRoute(target, `openai/${FLARE}`, { base_url_redacted: true })).toMatchObject({ ok: false, code: "redacted_base_url" });
    expect(resumeNeedsSourceKey(target, `openai/${FLARE}`, remote, true)).toBe(false);
    expect(resumeNeedsSourceKey({ ...target, sourceKeys: { openai: false } }, `openai/${FLARE}`, remote, true)).toBe(true);
  });
});
