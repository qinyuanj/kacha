import { describe, expect, it } from "vitest";
import { newBoard, type Board, type ResultNode, type TaskNode } from "./board";
import { BUILTIN_TABLE, RETIRED_LITE_MODEL, findModel } from "./capabilities";
import { newTask } from "./dragCreate";
import { continueEditing } from "./iterate";
import {
  DEFAULT_SOURCE_PREFIX,
  parseSourceModel,
  registerCompatibleRequestShape,
  resolveSourceRoute,
  resumeNeedsCredentialRevision,
  resumeNeedsSourceKey,
  sourceDisabledReason,
  type ModelSource,
} from "./modelSources";
import {
  DEFAULT_SETTINGS,
  PREFERRED_TASK_MODEL,
  availableSourceModels,
  defaultSourceTaskModel,
  parseSettings,
  projectSourceModels,
  serializeSettings,
  sourceSupportsModel,
  validateModelSources,
  type SourceState,
} from "./settings";
import { sourceStateReasons, taskView } from "./taskView";

const TEAM: ModelSource = { prefix: DEFAULT_SOURCE_PREFIX, base_url: "http://lzxsvn:3001", protocol: "openai-compatible", enabled: true };
const OPENAI: ModelSource = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible", enabled: true };
const QWEN = "qwen-image-3.0-pro";
const FLARE = "gpt-image-2.6-flare";

function enabledState(source: ModelSource, ids: string[] = [QWEN], keyConfigured = true): SourceState {
  return { source, keyConfigured, discovery: { source: "live", ids, fetchedAt: "2026-12-27T00:00:00Z" } };
}

describe("模型来源启停持久化", () => {
  it("旧设置缺失启停字段按启用读取；显式停用往返保存不丢，且不改其它字段", () => {
    const legacyTeam = { prefix: TEAM.prefix, base_url: TEAM.base_url, protocol: TEAM.protocol };
    const legacyOpenai = { prefix: OPENAI.prefix, base_url: OPENAI.base_url, protocol: OPENAI.protocol };
    const legacyText = JSON.stringify({ format_version: 1, model_sources: [legacyTeam, legacyOpenai] });
    expect(legacyText).not.toContain('"enabled"');
    const legacy = parseSettings(legacyText);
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

  it("投影保留协议不兼容、未实现请求形态和未发现的匹配事实，但不把它们计为匹配或可选", () => {
    const strict = projectSourceModels(BUILTIN_TABLE, enabledState({ ...OPENAI, prefix: "strict", protocol: "openai-standard" }, [QWEN, FLARE]));
    expect(strict).toMatchObject({ upstreamCount: 2, matchedCount: 1, availableCount: 1 });
    expect(strict.models.find((item) => item.model.model_id === QWEN)).toMatchObject({ protocolCompatible: false, matched: false, available: false });

    const unsupported = {
      ...BUILTIN_TABLE,
      models: BUILTIN_TABLE.models.map((model) => model.model_id === QWEN ? { ...model, request_shape: "missing-shape" } : model),
    };
    // 单独放开协议兼容守卫，让这条断言只由“本地未实现请求形态”守卫决定成败。
    const unregister = registerCompatibleRequestShape("missing-shape");
    try {
      const unavailable = projectSourceModels(unsupported, enabledState({ ...OPENAI, prefix: "relay" }, [QWEN, "not-shelved"]));
      expect(unavailable).toMatchObject({ upstreamCount: 2, matchedCount: 0, availableCount: 0 });
      expect(unavailable.models.find((item) => item.model.model_id === QWEN)).toMatchObject({ discovered: true, implemented: false, protocolCompatible: true, matched: false });
    } finally {
      unregister();
    }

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

  it("离线起草回退到 BYOK 时核对本地实现与协议资格，真实新建任务不保存不可运行的团队 Flash", () => {
    const offTeam = { ...TEAM, enabled: false };
    const standard: ModelSource = { ...OPENAI, prefix: "openai", protocol: "openai-standard", enabled: true };
    const unconfigured: SourceState[] = [
      { source: offTeam, keyConfigured: false, discovery: { source: "none" } },
      { source: standard, keyConfigured: false, discovery: { source: "none" } },
    ];
    const fallback = defaultSourceTaskModel(BUILTIN_TABLE, unconfigured, null);
    expect(fallback).toBe("openai/gpt-image-2.6-sunburst");
    const model = findModel(BUILTIN_TABLE, fallback!)!;
    expect(parseSourceModel(fallback!)).toEqual({ prefix: "openai", upstreamId: model.model_id });
    expect(sourceSupportsModel(model)).toBe(true);
    expect(resolveSourceRoute({
      baseUrl: standard.base_url, apiKey: "", sources: [offTeam, standard], sourceKeys: { openai: false },
    }, fallback!, undefined, { requireKey: false, requestShape: model.request_shape })).toMatchObject({ ok: true, route: { prefix: "openai" } });

    const created = newTask(newBoard(), BUILTIN_TABLE, { source: "none" }, "t-offline-byok", [0, 0], undefined, unconfigured);
    expect(created.ok).toBe(true);
    if (created.ok) expect(created.board.nodes[0]).toMatchObject({ id: "t-offline-byok", type: "task", model: fallback });

    // 全部模型都改成“本地已实现但 openai-standard 不兼容”的请求形态，让回退结果只由协议资格守卫决定。
    const protocolIncompatibleTable = {
      ...BUILTIN_TABLE,
      models: BUILTIN_TABLE.models.map((item) => ({ ...item, request_shape: "seedream_images_generations" })),
    };
    expect(sourceSupportsModel(findModel(protocolIncompatibleTable, "gpt-image-2.6-sunburst")!)).toBe(true);
    expect(defaultSourceTaskModel(protocolIncompatibleTable, unconfigured, null)).toBeNull();
  });

  it("离线默认：现存停用或协议不兼容的来源不再沿用最近选择", () => {
    const missing = (source: ModelSource): SourceState => ({ source, keyConfigured: false, discovery: { source: "none" } });
    const fallback = `lzxsvn/${PREFERRED_TASK_MODEL}`;
    const disabled: SourceState[] = [missing(TEAM), missing({ ...OPENAI, enabled: false })];
    const protocolIncompatible: SourceState[] = [missing(TEAM), missing({ ...OPENAI, protocol: "openai-standard" })];
    expect(defaultSourceTaskModel(BUILTIN_TABLE, disabled, "openai/gpt-image-2.6-flare")).toBe(fallback);
    expect(defaultSourceTaskModel(BUILTIN_TABLE, protocolIncompatible, "openai/qwen-image-3.0-pro")).toBe(fallback);
  });

  it("停用来源的已引用任务保留原标识，以明确原因标为不可用，付费路由同样拒绝", () => {
    const off = { ...OPENAI, enabled: false };
    const state: SourceState = {
      source: off,
      keyConfigured: true,
      discovery: { source: "cached", ids: [QWEN], fetchedAt: "2026-12-27T00:00:00Z" },
    };
    const model = BUILTIN_TABLE.models.find((item) => item.model_id === QWEN)!;
    expect(sourceStateReasons("openai", model, state)).toContainEqual({
      kind: "sourceDisabled",
      category: "error",
      text: "模型来源 openai 已停用，不可选",
    });
    const board: Board = {
      ...newBoard("停用任务"),
      nodes: [{
        id: "t1", type: "task", pos: [0, 0], size: [260, 200], extra: {}, model: `openai/${QWEN}`,
        size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: 0,
        layer_decomposition: false, transparent_background: false, last_submitted: null,
      }],
    };
    const view = taskView(board, BUILTIN_TABLE, "t1", {
      missingNodes: new Set(), alphaByNode: new Map(), discovery: { source: "none" }, sources: { openai: state }, concurrency: 2,
    })!;
    expect(view.model).toEqual({ state: "notFromGateway", label: `${model.display_name} · openai（来源已停用）` });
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
    expect(resumeNeedsCredentialRevision(target, `openai/${FLARE}`, remote)).toBe(false);
    expect(resumeNeedsCredentialRevision({ ...target, sourceCredentials: { openai: "" } }, `openai/${FLARE}`, remote)).toBe(true);
    expect(resumeNeedsCredentialRevision({ ...target, sourceCredentials: { openai: "" } }, `openai/${FLARE}`, {
      source_prefix: "openai", base_url: "https://changed.example/v1",
    })).toBe(false);
  });

  it("停用的已知来源：退役或未知模型的历史任务仍优先标明来源已停用，继续编辑明确拒绝且不自动换源", () => {
    const offTeam: ModelSource = { ...TEAM, enabled: false };
    const offState: SourceState = { ...enabledState(offTeam, [RETIRED_LITE_MODEL]), credentialRevision: "rev-team" };
    const task = (id: string, model: string): TaskNode => ({
      id, type: "task", pos: [0, 0], size: [260, 200], extra: {}, model,
      size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: 0,
      layer_decomposition: false, transparent_background: false, last_submitted: null,
    });
    const facts = { missingNodes: new Set<string>(), alphaByNode: new Map<string, boolean>(), discovery: { source: "none" as const }, sources: { lzxsvn: offState }, concurrency: 2 };
    const board: Board = {
      ...newBoard("停用历史"),
      nodes: [task("retired", `lzxsvn/${RETIRED_LITE_MODEL}`), task("unknown", "lzxsvn/unknown-removed-model")],
    };
    const retiredView = taskView(board, BUILTIN_TABLE, "retired", facts)!;
    const unknownView = taskView(board, BUILTIN_TABLE, "unknown", facts)!;
    expect(retiredView.model).toMatchObject({ state: "unknown", label: expect.stringContaining("来源已停用") });
    expect(retiredView.model.label).toContain("Lite");
    expect(unknownView.model).toMatchObject({ state: "unknown", label: expect.stringContaining("来源已停用") });
    expect(unknownView.model.label).toContain("unknown-removed-model");

    const liteResult: ResultNode = {
      id: "res1", type: "result", pos: [300, 0], size: [200, 200], extra: {},
      task_id: "old", file: "result.png", path: "2026-12-26/old/result.png", layer_count: 0,
      record: { model: `lzxsvn/${RETIRED_LITE_MODEL}`, prompt: "猫", negative_prompt: "", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, submitted_at: "2026-12-26T00:00:00Z" },
    };
    const history: Board = { ...newBoard("历史结果"), nodes: [liteResult] };
    expect(continueEditing(history, BUILTIN_TABLE, { source: "none" }, ["res1"], "res1", { taskId: "t-none", promptId: "p-none" }, null, null, false, [offState])).toEqual({
      ok: false,
      reason: sourceDisabledReason("lzxsvn"),
    });

    const onOpenai: SourceState = enabledState({ ...OPENAI, prefix: "openai", enabled: true }, [QWEN]);
    // 即使还有另一个可用来源，也必须拒绝继续编辑，绝不把原来源的任务自动改投到 openai。
    expect(continueEditing(history, BUILTIN_TABLE, { source: "none" }, ["res1"], "res1", { taskId: "t-next", promptId: "p-next" }, null, null, false, [offState, onOpenai])).toEqual({
      ok: false,
      reason: sourceDisabledReason("lzxsvn"),
    });
  });
});
