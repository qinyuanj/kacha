import { isPlainHttp, parseConcurrency, validateSourceBaseUrlForPrefix } from "../core/settings";
import {
  DEFAULT_SOURCE_PREFIX,
  isModelSourceProtocol,
  normalizeSourceBaseUrl,
  ownRecordValue,
  validateSourcePrefix,
  type ModelSource,
  type ModelSourceProtocol,
} from "../core/modelSources";

export const SOURCE_PROTOCOL_OPTIONS: readonly { value: ModelSourceProtocol; label: string }[] = Object.freeze([
  { value: "openai-compatible", label: "OpenAI 兼容（中转 / 聚合网关）" },
  { value: "openai-standard", label: "OpenAI 官方标准（仅官方图片协议）" },
]);

export function settingsFileProblem(kind: "ok" | "newer" | "corrupt" | "unreadable", _version?: number, reason?: string): string | null {
  if (kind === "ok") return null;
  if (kind === "newer") return "设置文件由更新版本创建，当前版本无法读取，本次使用默认设置且不会覆盖原文件";
  if (kind === "corrupt") return `设置文件无法解析（${reason ?? "未知原因"}），已保留原文件且不会覆盖；本次暂用默认设置，请修复或备份原文件后重启`;
  return "无法读取设置文件，已保留原文件且不会覆盖；本次暂用默认设置，请检查文件权限后重启重试";
}

export const concurrencyOnBlur = (draft: string, savedConcurrency: number): string => String(parseConcurrency(draft, savedConcurrency));
export const sourceEnabledText = (enabled: boolean, pending = false): string =>
  `${enabled ? "已启用" : "已停用"}${pending ? "（待保存）" : ""}`;
/** 总览与详情共用的启停动作文案。 */
export const sourceToggleActionText = (enabled: boolean): string => (enabled ? "停用" : "启用");
/** 总览与详情共用的停用不可选状态文案。 */
export const SOURCE_DISABLED_UNAVAILABLE_TEXT = "已停用，不可选";
export const connectionText = (result: { ok: true; count: number } | { ok: false; message: string }): string =>
  result.ok ? `连接成功，上游返回 ${result.count} 个模型` : result.message;
export const discoveryText = (discovery: { source: "live" | "cached" | "none"; fetchedAt?: string }): string => {
  const at = discovery.fetchedAt ? new Date(discovery.fetchedAt).toLocaleString() : "";
  if (discovery.source === "live") return `模型列表：已从网关获取（${at}）`;
  if (discovery.source === "cached") return `模型列表：离线，使用缓存（${at}）`;
  return "模型列表：尚未从网关获取，模型不可选；请配置密钥并测试连接";
};

/** 面板里一条来源的草稿；apiKeyDraft 永远从空开始，不是已保存密钥的回读。 */
export interface SourceDraft {
  /** 本地行 id（新增但未保存的来源用）。 */
  key: string;
  prefix: string;
  base_url: string;
  protocol: ModelSourceProtocol;
  /** 用户是否手动改动过协议族；新建草稿未手动改动时随基础地址自动识别建议协议。 */
  protocolTouched?: boolean;
  apiKeyDraft: string;
  originalPrefix: string | null;
  /** 是否参与自动选模、刷新与新付费提交；缺失按启用处理。 */
  enabled?: boolean;
}

export interface SourceDraftView {
  prefixError: string | null;
  urlError: string | null;
  protocolError: string | null;
  plainHttp: boolean;
  prefixLocked: boolean;
  protocolLocked: boolean;
  canDelete: boolean;
  canTest: boolean;
  canClearKey: boolean;
  testHint: string | null;
  changedSavedUrl: boolean;
}

interface DraftCheckInput {
  draft: SourceDraft;
  sources: readonly ModelSource[];
  keyConfigured: boolean;
  testing: boolean;
  saving: boolean;
  otherNewPrefixes?: readonly string[];
}

function existingSourceOf(draft: SourceDraft, sources: readonly ModelSource[]): ModelSource | undefined {
  return draft.originalPrefix ? sources.find((source) => source.prefix === draft.originalPrefix) : undefined;
}

function prefixAlreadyUsed(prefix: string, input: DraftCheckInput): boolean {
  const lower = prefix.toLowerCase();
  const saved = input.sources.some((source) => source.prefix.toLowerCase() === lower);
  const drafts = (input.otherNewPrefixes ?? []).some((other) => other.toLowerCase() === lower);
  return saved || drafts;
}

function newPrefixError(prefix: string, input: DraftCheckInput): string | null {
  if (!prefix) return "请填写来源前缀";
  const syntax = validateSourcePrefix(prefix);
  if (syntax) return syntax;
  return prefixAlreadyUsed(prefix, input) ? `来源前缀已存在：${prefix}` : null;
}

function draftPrefixError(input: DraftCheckInput, existing: ModelSource | undefined): string | null {
  return existing ? null : newPrefixError(input.draft.prefix.trim(), input);
}

function changedSavedUrlOf(existing: ModelSource | undefined, draft: SourceDraft): boolean {
  return Boolean(existing && normalizeSourceBaseUrl(existing.base_url) !== normalizeSourceBaseUrl(draft.base_url));
}

function canTestDraft(
  input: DraftCheckInput,
  prefixError: string | null,
  urlError: string | null,
  protocolError: string | null,
  changedSavedUrl: boolean,
): boolean {
  if (input.testing || input.saving || prefixError || urlError || protocolError) return false;
  if (input.draft.apiKeyDraft.trim().length > 0) return true;
  return input.keyConfigured && !changedSavedUrl;
}

function blockedWithoutDraft(
  input: DraftCheckInput,
  prefixError: string | null,
  urlError: string | null,
  protocolError: string | null,
  canTest: boolean,
): boolean {
  return !canTest && !input.testing && !input.saving && !urlError && !prefixError && !protocolError;
}

function testHintOf(
  input: DraftCheckInput,
  prefixError: string | null,
  urlError: string | null,
  protocolError: string | null,
  changedSavedUrl: boolean,
  canTest: boolean,
): string | null {
  const hasDraftKey = input.draft.apiKeyDraft.trim().length > 0;
  if (changedSavedUrl && !hasDraftKey) return "修改基础地址后请先保存，或填写密钥后再测试连接";
  if (!hasDraftKey && blockedWithoutDraft(input, prefixError, urlError, protocolError, canTest)) return "请先填写 API 密钥";
  return null;
}

function canDeleteSource(existing: ModelSource | undefined): boolean {
  return existing ? existing.prefix !== DEFAULT_SOURCE_PREFIX : true;
}

function draftProtocolError(protocol: unknown): string | null {
  return isModelSourceProtocol(protocol) ? null : "协议族不受支持";
}

/** 单来源草稿校验/可测试性。修改已保存地址但未填新密钥时，不允许拿已存密钥测旧地址。 */
export function sourceDraftView(input: DraftCheckInput): SourceDraftView {
  const { draft } = input;
  const existing = existingSourceOf(draft, input.sources);
  const prefixError = draftPrefixError(input, existing);
  const urlError = validateSourceBaseUrlForPrefix(existing?.prefix ?? draft.prefix.trim(), draft.base_url);
  const protocolError = draftProtocolError(draft.protocol);
  const changedSavedUrl = changedSavedUrlOf(existing, draft);
  const canTest = canTestDraft(input, prefixError, urlError, protocolError, changedSavedUrl);
  return {
    prefixError,
    urlError,
    protocolError,
    plainHttp: !urlError && isPlainHttp(draft.base_url),
    prefixLocked: existing !== undefined,
    protocolLocked: existing?.prefix === DEFAULT_SOURCE_PREFIX,
    canDelete: canDeleteSource(existing),
    canTest,
    canClearKey: input.keyConfigured && !input.saving,
    testHint: testHintOf(input, prefixError, urlError, protocolError, changedSavedUrl, canTest),
    changedSavedUrl,
  };
}

/** 保存前汇总：任一来源草稿有前缀/地址/协议错误（含多条新增草稿重名）时禁止提交。 */
export function sourcesDraftValid(input: {
  drafts: readonly SourceDraft[];
  sources: readonly ModelSource[];
  keyConfigured: Readonly<Record<string, boolean>>;
  testing: boolean;
  saving: boolean;
}): boolean {
  if (input.drafts.length === 0) return false;
  return input.drafts.every((draft) => {
    const otherNewPrefixes = input.drafts
      .filter((other) => other.originalPrefix === null && other.key !== draft.key && other.prefix.trim())
      .map((other) => other.prefix.trim());
    const view = sourceDraftView({
      draft,
      sources: input.sources,
      keyConfigured: ownRecordValue(input.keyConfigured, draft.originalPrefix ?? draft.prefix.trim()) ?? false,
      testing: input.testing,
      saving: input.saving,
      otherNewPrefixes,
    });
    return view.prefixError === null && view.urlError === null && view.protocolError === null;
  });
}
