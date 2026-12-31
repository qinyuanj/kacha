// 模型来源切片的高级设置弹窗：来源总览/详情、预设目录、校验、测连、保存与并发上限由切片自包含；
// 数据根迁移、排障诊断与存储用量等非模型来源分区只通过具名插槽注入，切片不反向依赖界面层。
import { useEffect, useMemo, useRef, useState, type Dispatch, type MouseEvent as ReactMouseEvent, type ReactNode, type RefObject, type SetStateAction } from "react";
import { BUILTIN_TABLE, type CapabilityTable } from "../../core/capabilities";
import {
  DEFAULT_SETTINGS,
  MAX_CONCURRENCY,
  MIN_CONCURRENCY,
  inferSourceProtocol,
  isSourceEnabled,
  mayOverwriteSettings,
  normalizeSourceBaseUrl,
  parseConcurrency,
  projectSourceModels,
  validateModelSources,
  type ModelSource,
  type ModelSourceProtocol,
  type Settings,
  type SourceKeyChange,
  type SourceModelsProjection,
  type SourceState,
} from "../../core/settings";
import { DEFAULT_SOURCE_PREFIX, ownRecordValue } from "../../core/modelSources";
import { OPENAI_OFFICIAL_BASE_URL, filterSourcePresets, sourceDisplayName, sourcePresetAdded, type SourcePreset } from "./modelSourcePresets";
import {
  SOURCE_PROTOCOL_OPTIONS,
  concurrencyOnBlur,
  SOURCE_DISABLED_UNAVAILABLE_TEXT,
  connectionText,
  discoveryText,
  sourceEnabledText,
  sourceToggleActionText,
  sourceDraftView,
  sourcesDraftValid,
  type SourceDraft,
} from "./settingsPanelView";
import { useModelSourcesView } from "./context";
import type { ConnectionResult, ModelSourcesController, ModelSourcesSnapshot } from "./controller";

/** 非模型来源分区（数据根迁移、排障诊断、存储用量）的具名插槽。 */
export interface SettingsPanelSlots {
  readonly dataRoot?: ReactNode;
  readonly diagnostics?: ReactNode;
  readonly usage?: ReactNode;
}

export interface SettingsPanelProps {
  onClose: () => void;
  /** 标题栏展示的客户端版本；省略时不显示版本。 */
  version?: string | null;
  /** 非模型来源分区由工作台按名称注入。 */
  slots?: SettingsPanelSlots;
  table?: CapabilityTable;
}

interface PanelSettings extends ModelSourcesSnapshot {
  save: ModelSourcesController["save"];
  testSource: ModelSourcesController["testSource"];
  clearApiKey: ModelSourcesController["clearApiKey"];
}

function usePanelSettings(): PanelSettings {
  const { controller, snapshot } = useModelSourcesView();
  return useMemo(() => ({
    ...snapshot,
    save: controller.save,
    testSource: controller.testSource,
    clearApiKey: controller.clearApiKey,
  }), [controller, snapshot]);
}

function PanelCloseIcon() {
  return (
    <svg className="ui-icon" width={16} height={16} viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth={1.6} strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      <path d="M4 4l8 8M12 4l-8 8" />
    </svg>
  );
}

interface PanelModalProps {
  ref: RefObject<HTMLDivElement | null>;
  role: "dialog";
  "aria-modal": true;
  tabIndex: -1;
}

/** 模态焦点约束：挂载移入、关闭归还，Esc 在可关闭时触发关闭（保存中屏蔽）。 */
function usePanelModalFocus(input: { onClose?: () => void; initialFocusRef?: RefObject<HTMLElement | null> }): PanelModalProps {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const { onClose, initialFocusRef } = input;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  useEffect(() => {
    const previous = document.activeElement;
    (initialFocusRef?.current ?? dialogRef.current)?.focus();
    return () => { if (previous instanceof HTMLElement) previous.focus(); };
  }, [initialFocusRef]);
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || !onCloseRef.current) return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current?.();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);
  return { ref: dialogRef, role: "dialog", "aria-modal": true, tabIndex: -1 };
}

function closeOnBackdrop(event: ReactMouseEvent, onClose?: () => void): void {
  if (event.target === event.currentTarget) onClose?.();
}

let draftSeq = 0;
const nextKey = () => `source-draft-${++draftSeq}`;

function draftEnabledOf(draft: SourceDraft): boolean {
  return draft.enabled !== false;
}

function DraftFromState(state: SourceState): SourceDraft {
  return {
    key: nextKey(),
    prefix: state.source.prefix,
    base_url: state.source.base_url,
    protocol: state.source.protocol,
    protocolTouched: true,
    apiKeyDraft: "",
    originalPrefix: state.source.prefix,
    enabled: isSourceEnabled(state.source),
  };
}

function newDraft(key: string, preset?: SourcePreset): SourceDraft {
  return {
    key,
    prefix: preset?.prefix ?? "",
    base_url: preset?.baseUrl ?? "",
    protocol: preset?.protocol ?? "openai-compatible",
    protocolTouched: Boolean(preset),
    apiKeyDraft: "",
    originalPrefix: null,
    enabled: true,
  };
}

// ---- 草稿与来源的纯变换：组件/hook 只负责接线与状态 ----

function draftPrefix(draft: SourceDraft): string {
  return draft.originalPrefix ?? draft.prefix.trim();
}

function findSourceState(states: readonly SourceState[], prefix: string): SourceState | undefined {
  return states.find((state) => state.source.prefix === prefix);
}

function sourceFromDraft(draft: SourceDraft): ModelSource {
  const prefix = draftPrefix(draft);
  return { prefix, base_url: normalizeSourceBaseUrl(draft.base_url), protocol: draft.protocol, enabled: draftEnabledOf(draft) };
}

function buildSavedSources(drafts: readonly SourceDraft[]): ModelSource[] {
  return drafts.map((draft) => sourceFromDraft(draft));
}

function replacementChanges(drafts: readonly SourceDraft[]): SourceKeyChange[] {
  return drafts
    .filter((draft) => draft.apiKeyDraft.trim().length > 0)
    .map((draft) => ({ prefix: draftPrefix(draft), action: "replace" as const, key: draft.apiKeyDraft }));
}

function deletionChanges(states: readonly SourceState[], nextSources: readonly ModelSource[]): SourceKeyChange[] {
  const present = new Set(nextSources.map((source) => source.prefix));
  return states
    .filter((state) => !present.has(state.source.prefix))
    .map((state) => ({ prefix: state.source.prefix, action: "delete" as const }));
}

function keyChanges(drafts: readonly SourceDraft[], states: readonly SourceState[], nextSources: readonly ModelSource[]): SourceKeyChange[] {
  return [...replacementChanges(drafts), ...deletionChanges(states, nextSources)];
}

function settingsWithSources(saved: Settings, nextSources: readonly ModelSource[], concurrencyDraft: string): Settings {
  return {
    ...saved,
    concurrency: parseConcurrency(concurrencyDraft, saved.concurrency),
    model_sources: [...nextSources],
    base_url: nextSources[0]?.base_url ?? saved.base_url,
  };
}

function patchDraft(drafts: readonly SourceDraft[], key: string, patch: Partial<SourceDraft>): SourceDraft[] {
  return drafts.map((draft) => {
    if (draft.key !== key) return draft;
    const next: SourceDraft = { ...draft, ...patch };
    if (patch.base_url !== undefined && patch.protocol === undefined && draft.originalPrefix === null && !draft.protocolTouched) {
      next.protocol = inferSourceProtocol(patch.base_url);
    }
    return next;
  });
}

function appendDraft(drafts: readonly SourceDraft[], draft: SourceDraft): SourceDraft[] {
  return [...drafts, draft];
}

function dropDraft(drafts: readonly SourceDraft[], key: string): SourceDraft[] {
  return drafts.filter((draft) => draft.key !== key);
}

function resetDraftKeys(drafts: readonly SourceDraft[]): SourceDraft[] {
  return drafts.map((draft) => ({ ...draft, apiKeyDraft: "" }));
}

function newPrefixesOf(drafts: readonly SourceDraft[], exceptKey?: string): string[] {
  return drafts
    .filter((draft) => draft.originalPrefix === null && draft.key !== exceptKey && Boolean(draft.prefix.trim()))
    .map((draft) => draft.prefix.trim());
}

function configuredForDraft(keyConfigured: Readonly<Record<string, boolean>>, draft: SourceDraft): boolean {
  return ownRecordValue(keyConfigured, draftPrefix(draft)) ?? false;
}

function nonEmptyDraftKey(draft: SourceDraft): string | undefined {
  return draft.apiKeyDraft.trim() || undefined;
}

function presetPatch(preset?: SourcePreset): Partial<SourceDraft> {
  if (!preset) return { prefix: "", base_url: "", protocol: "openai-compatible", protocolTouched: false, apiKeyDraft: "" };
  return { prefix: preset.prefix, base_url: preset.baseUrl, protocol: preset.protocol, protocolTouched: true };
}

/** 选择不同来源标识（前缀/地址/协议）的预设时清除旧草稿密钥，避免带到新来源的测连与保存。 */
function clearStaleDraftKey(draft: SourceDraft, patch: Partial<SourceDraft>): Partial<SourceDraft> {
  const nextPrefix = patch.prefix ?? draft.prefix;
  const nextBaseUrl = patch.base_url ?? draft.base_url;
  const nextProtocol = patch.protocol ?? draft.protocol;
  const identityChanged = nextPrefix !== draft.prefix
    || normalizeSourceBaseUrl(nextBaseUrl) !== normalizeSourceBaseUrl(draft.base_url)
    || nextProtocol !== draft.protocol;
  return identityChanged ? { ...patch, apiKeyDraft: "" } : patch;
}

// ---- 状态接线 hooks（每个只负责一类副作用） ----

interface DraftStore {
  drafts: SourceDraft[];
  setDrafts: Dispatch<SetStateAction<SourceDraft[]>>;
  patch: (key: string, patch: Partial<SourceDraft>) => void;
  add: () => string;
  remove: (key: string) => void;
}

function usePanelDrafts(sourceStates: readonly SourceState[], sourceModels: readonly ModelSource[]): DraftStore {
  const [drafts, setDrafts] = useState<SourceDraft[]>(() => sourceStates.map(DraftFromState));
  // 外部保存/载入完成后（来源清单变化）重置草稿；模型发现刷新不重置用户输入。
  useEffect(() => { setDrafts(sourceStates.map(DraftFromState)); }, [sourceModels]);
  const patch = (key: string, p: Partial<SourceDraft>) => setDrafts((all) => patchDraft(all, key, p));
  const add = () => {
    const key = nextKey();
    setDrafts((all) => appendDraft(all, newDraft(key)));
    return key;
  };
  const remove = (key: string) => setDrafts((all) => dropDraft(all, key));
  return { drafts, setDrafts, patch, add, remove };
}

interface TestingStore {
  testingKey: string | null;
  testResults: Record<string, ConnectionResult | null>;
  test(draft: SourceDraft): Promise<void>;
  forget(key: string): void;
}

function useSourceTesting(settings: PanelSettings): TestingStore {
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, ConnectionResult | null>>({});
  const versions = useRef<Map<string, number>>(new Map());
  const invalidate = (key: string) => {
    versions.current.set(key, (versions.current.get(key) ?? 0) + 1);
  };
  const forget = (key: string) => {
    invalidate(key);
    setTestResults((old) => {
      if (!Object.prototype.hasOwnProperty.call(old, key)) return old;
      const next = { ...old };
      delete next[key];
      return next;
    });
    setTestingKey((current) => current === key ? null : current);
  };
  const test = async (draft: SourceDraft) => {
    invalidate(draft.key);
    const version = versions.current.get(draft.key);
    const candidate = sourceFromDraft(draft);
    setTestingKey(draft.key);
    setTestResults((old) => ({ ...old, [draft.key]: null }));
    const result = await settings.testSource(candidate, nonEmptyDraftKey(draft));
    if (versions.current.get(draft.key) !== version) return;
    setTestResults((old) => ({ ...old, [draft.key]: result }));
    setTestingKey((current) => current === draft.key ? null : current);
  };
  return { testingKey, testResults, test, forget };
}

interface SavingStore {
  saving: boolean;
  error: string | null;
  clear(prefix: string): Promise<void>;
  submit(): Promise<void>;
}

function useSourceSaving(
  settings: PanelSettings,
  drafts: SourceDraft[],
  setDrafts: Dispatch<SetStateAction<SourceDraft[]>>,
  concurrencyDraft: string,
  readOnly: boolean,
  onClose: () => void,
): SavingStore {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clear = async (prefix: string) => {
    setError(null);
    const problem = await settings.clearApiKey(prefix);
    if (problem) setError(problem);
    else setDrafts((all) => all.map((draft) => draft.originalPrefix === prefix ? { ...draft, apiKeyDraft: "" } : draft));
  };
  const submit = async () => {
    if (readOnly || saving) return;
    const nextSources = buildSavedSources(drafts);
    const validation = validateModelSources(nextSources);
    if (validation) { setError(validation); return; }
    const nextSettings = settingsWithSources(settings.settings, nextSources, concurrencyDraft);
    setSaving(true); setError(null);
    const problem = await settings.save(nextSettings, keyChanges(drafts, settings.sources, nextSources));
    setSaving(false);
    if (problem) { setError(problem); return; }
    setDrafts(resetDraftKeys);
    onClose();
  };
  return { saving, error, clear, submit };
}

// ---- 纯展示组件：紧凑总览、单来源详情、静态预设与模型资格明细 ----

function sourceTitle(draft: SourceDraft): string {
  return draft.originalPrefix === null ? "新的自带来源" : sourceDisplayName(sourceFromDraft(draft));
}

function keyStatusView(keyConfigured: boolean): { className: string; label: string } {
  return keyConfigured ? { className: "ok-text", label: "已配置（受系统保护）" } : { className: "muted", label: "未配置" };
}

function keyPlaceholder(keyConfigured: boolean): string {
  return keyConfigured ? "已配置，输入新密钥可覆盖" : "粘贴 API 密钥";
}

function overviewDiscoveryText(discovery: SourceState["discovery"]): string {
  if (discovery.source === "live") return "实时已连接";
  if (discovery.source === "cached") return "离线 · 使用同址缓存";
  return discovery.source === "none" && discovery.failed ? "连接失败" : "尚未获取模型列表";
}

function SourcePresetPicker(input: { sources: readonly ModelSource[]; disabled: boolean; onPick(patch: Partial<SourceDraft>): void }) {
  const { sources, disabled, onPick } = input;
  const [query, setQuery] = useState("");
  const presets = filterSourcePresets(query);
  return (
    <div className="source-preset-picker" role="group" aria-label="来源预设目录">
      <div className="settings-section-head">
        <strong>从预设开始</strong>
        <button type="button" onClick={() => onPick(presetPatch())} disabled={disabled}>自定义（空白）</button>
      </div>
      <div className="muted small form-hint">预设只是本地静态元数据，选择只预填当前草稿，可继续修改；不会保存、联网或写入密钥。</div>
      <label className="form-row">
        <span className="form-row-label">搜索预设</span>
        <input aria-label="搜索预设" data-source-focus="preset-search" value={query} disabled={disabled} placeholder="如 OpenAI、官方、兼容、自定义" onChange={(event) => setQuery(event.target.value)} spellCheck={false} />
      </label>
      <div className="source-preset-list">
        {presets.map((preset) => {
          const added = sourcePresetAdded(preset, sources);
          return (
            <button type="button" key={preset.id} className="source-preset-item" disabled={disabled} onClick={() => onPick(presetPatch(preset))}>
              <span className="source-preset-name"><strong>{preset.name}</strong>{added && <span className="badge">已添加</span>}</span>
              <span className="muted small">{preset.prefix} · {preset.baseUrl} · {preset.protocol}</span>
              <span className="muted small">{preset.description}</span>
            </button>
          );
        })}
        {presets.length === 0 && <div className="muted small">没有匹配的预设，可使用「自定义（空白）」填写。</div>}
      </div>
    </div>
  );
}

function SourcePrefixField(input: { draft: SourceDraft; view: ReturnType<typeof sourceDraftView>; disabled: boolean; onPatch(patch: Partial<SourceDraft>): void }) {
  const { draft, view, disabled, onPatch } = input;
  return (
    <>
      <label className="form-row">
        <span className="form-row-label">来源前缀</span>
        <input
          aria-label="来源前缀"
          value={draft.prefix}
          disabled={view.prefixLocked || disabled}
          placeholder="如 openai"
          onChange={(e) => onPatch({ prefix: e.target.value })}
          spellCheck={false}
        />
      </label>
      {view.prefixError && <div className="form-error">{view.prefixError}</div>}
    </>
  );
}

function SourceAddressFields(input: { draft: SourceDraft; builtin: boolean; view: ReturnType<typeof sourceDraftView>; disabled: boolean; onPatch(patch: Partial<SourceDraft>): void }) {
  const { draft, builtin, view, disabled, onPatch } = input;
  const label = builtin ? "网关基础地址" : "基础地址";
  const placeholder = builtin ? DEFAULT_SETTINGS.base_url : OPENAI_OFFICIAL_BASE_URL;
  return (
    <>
      <label className="form-row">
        <span className="form-row-label">{label}</span>
        <input
          aria-label="基础地址"
          value={draft.base_url}
          disabled={disabled}
          placeholder={placeholder}
          onChange={(e) => onPatch({ base_url: e.target.value })}
          spellCheck={false}
        />
      </label>
      {view.urlError && <div className="form-error">{view.urlError}</div>}
      {view.plainHttp && <div className="notice notice-warn">明文 HTTP：密钥与图片不加密传输，仅限可信内网使用。</div>}
    </>
  );
}

function SourceProtocolField(input: { draft: SourceDraft; view: ReturnType<typeof sourceDraftView>; disabled: boolean; onPatch(patch: Partial<SourceDraft>): void }) {
  const { draft, view, disabled, onPatch } = input;
  return (
    <>
      <label className="form-row">
        <span className="form-row-label">协议族</span>
        <select
          aria-label="协议族"
          value={draft.protocol}
          disabled={view.protocolLocked || disabled}
          onChange={(e) => onPatch({ protocol: e.target.value as ModelSourceProtocol, protocolTouched: true })}
        >
          {SOURCE_PROTOCOL_OPTIONS.map((opt) => (
            <option key={opt.value} value={opt.value}>{opt.label}</option>
          ))}
        </select>
      </label>
      {view.protocolError && <div className="form-error">{view.protocolError}</div>}
    </>
  );
}

function SourceKeyField(input: {
  draft: SourceDraft;
  keyConfigured: boolean;
  view: ReturnType<typeof sourceDraftView>;
  disabled: boolean;
  readOnly: boolean;
  onPatch(patch: Partial<SourceDraft>): void;
  onClear(): void;
}) {
  const { draft, keyConfigured, view, disabled, readOnly, onPatch, onClear } = input;
  const status = keyStatusView(keyConfigured);
  return (
    <div className="form-row">
      <span className="form-row-label">API 密钥</span>
      <span className={status.className}>{status.label}</span>
      <input
        aria-label="API 密钥"
        type="password"
        value={draft.apiKeyDraft}
        disabled={disabled}
        placeholder={keyPlaceholder(keyConfigured)}
        autoComplete="off"
        spellCheck={false}
        onChange={(e) => onPatch({ apiKeyDraft: e.target.value })}
      />
      {keyConfigured && <button type="button" onClick={onClear} disabled={!view.canClearKey || readOnly}>清除密钥</button>}
    </div>
  );
}

function SourceTestActions(input: {
  testing: boolean;
  view: ReturnType<typeof sourceDraftView>;
  testResult: ConnectionResult | null;
  onTest(): void;
}) {
  const { testing, view, testResult, onTest } = input;
  return (
    <>
      <div className="form-row">
        <button type="button" onClick={onTest} disabled={!view.canTest}>{testing ? "测试中…" : "测试连接并刷新模型"}</button>
        {testResult && <span className={testResult.ok ? "ok-text" : "form-error"}>{connectionText(testResult)}</span>}
      </div>
      {view.testHint && <div className="muted small form-hint">{view.testHint}</div>}
    </>
  );
}

function modelStatusText(item: SourceModelsProjection["models"][number], projection: SourceModelsProjection, preview: boolean): string {
  if (preview) return projection.enabled ? "仅匹配，不代表可选" : SOURCE_DISABLED_UNAVAILABLE_TEXT;
  if (item.available) return "可选";
  return !projection.enabled ? SOURCE_DISABLED_UNAVAILABLE_TEXT : "未配置密钥，不可选";
}

function sourceModelSummaryText(projection: SourceModelsProjection, preview: boolean): string {
  const base = `上游返回 ${projection.upstreamCount} 个 · 命中能力表 ${projection.matchedCount} 个`;
  return preview ? base : `${base} · 当前可选 ${projection.availableCount} 个`;
}

function SourceModelList({ matched, projection, preview }: {
  matched: SourceModelsProjection["models"];
  projection: SourceModelsProjection;
  preview: boolean;
}) {
  return (
    <ul className="source-model-list">
      {matched.map((item) => (
        <li key={item.id}>
          <span>{item.model.display_name}</span>
          <code>{item.model.model_id}</code>
          <span className={!preview && item.available ? "ok-text" : "muted"}>{modelStatusText(item, projection, preview)}</span>
        </li>
      ))}
    </ul>
  );
}

function SourceModelHint({ projection, matched }: { projection: SourceModelsProjection; matched: SourceModelsProjection["models"] }) {
  if (projection.discovery.source === "none") {
    return <div className="muted small form-hint">尚无发现或同址缓存结果；不会把上架清单当作可用模型。</div>;
  }
  if (matched.length === 0) {
    return <div className="muted small form-hint">上游返回的模型未同时命中内置能力表、本地已实现请求形态与当前协议族，不计入匹配或可选。</div>;
  }
  return null;
}

function SourceModelDetails({ projection, preview }: { projection: SourceModelsProjection; preview: boolean }) {
  const matched = projection.models.filter((item) => item.matched);
  return (
    <div className="source-model-details" aria-label="可用模型明细">
      <div className="settings-section-head">
        <strong>{preview ? "本次测试匹配（仅本次会话）" : "来源模型明细"}</strong>
      </div>
      <div className="source-model-summary">
        {sourceModelSummaryText(projection, preview)}
      </div>
      {!preview && !projection.enabled && <div className="notice notice-warn">{`${SOURCE_DISABLED_UNAVAILABLE_TEXT}。匹配情况仅展示，不计入当前可选数。`}</div>}
      {preview && (
        <>
          {!projection.enabled && <div className="notice notice-warn">草稿来源已停用，不可选；以下仅展示匹配情况。</div>}
          <div className="muted small form-hint">草稿测连结果只保留在当前详情会话，不写正式发现缓存，也不代表已保存或任务可选；保存并完成正式发现后才可使用。</div>
        </>
      )}
      <SourceModelHint projection={projection} matched={matched} />
      {projection.discovery.source !== "none" && matched.length > 0 && <SourceModelList matched={matched} projection={projection} preview={preview} />}
    </div>
  );
}

function overviewCountText(projection: SourceModelsProjection): string {
  const base = `匹配 ${projection.matchedCount} 个 · 当前可选 ${projection.availableCount} 个`;
  return projection.enabled ? base : `${base} · ${SOURCE_DISABLED_UNAVAILABLE_TEXT}`;
}

function SourceOverviewRow(input: {
  draft: SourceDraft;
  saved: SourceState;
  table: CapabilityTable;
  readOnly: boolean;
  saving: boolean;
  onEdit(): void;
  onToggle(): void;
  onRemove(): void;
}) {
  const { draft, saved, table, readOnly, saving, onEdit, onToggle, onRemove } = input;
  const enabled = draftEnabledOf(draft);
  const savedEnabled = isSourceEnabled(saved.source);
  const pending = enabled !== savedEnabled;
  const prefix = saved.source.prefix;
  const builtin = prefix === DEFAULT_SOURCE_PREFIX;
  // 当前可选数始终取自已保存状态；启停草稿只表示保存后将生效的意图，不能提前改变任务候选。
  const projection = projectSourceModels(table, saved);
  return (
    <div className="source-overview-row" data-source-prefix={prefix}>
      <div className="source-overview-main">
        <div className="source-overview-title">
          <strong>{sourceDisplayName(saved.source)}</strong>
          <span className="badge">{prefix}</span>
          {builtin && <span className="badge">内置</span>}
          <span className={enabled ? "ok-text small" : "muted small"}>{sourceEnabledText(enabled, pending)}</span>
        </div>
        <div className="muted small source-overview-status">{overviewDiscoveryText(saved.discovery)}</div>
        <div className="small source-overview-count">{overviewCountText(projection)}</div>
      </div>
      <div className="source-overview-actions">
        <button type="button" data-source-action="edit" onClick={onEdit} disabled={saving}>编辑</button>
        <button type="button" onClick={onToggle} disabled={saving || readOnly}>{sourceToggleActionText(enabled)}</button>
        {!builtin && <button type="button" onClick={onRemove} disabled={saving || readOnly}>删除来源</button>}
      </div>
    </div>
  );
}

function SourceOverview(input: {
  drafts: readonly SourceDraft[];
  states: readonly SourceState[];
  table: CapabilityTable;
  readOnly: boolean;
  saving: boolean;
  onEdit(key: string): void;
  onToggle(key: string): void;
  onRemove(key: string): void;
}) {
  const { drafts, states, table, readOnly, saving, onEdit, onToggle, onRemove } = input;
  return (
    <div className="source-overview">
      {drafts.map((draft) => {
        const saved = draft.originalPrefix ? findSourceState(states, draft.originalPrefix) : undefined;
        if (!saved) return null;
        return (
          <SourceOverviewRow
            key={draft.key}
            draft={draft}
            saved={saved}
            table={table}
            readOnly={readOnly}
            saving={saving}
            onEdit={() => onEdit(draft.key)}
            onToggle={() => onToggle(draft.key)}
            onRemove={() => onRemove(draft.key)}
          />
        );
      })}
    </div>
  );
}

function detailPreviewOf(
  table: CapabilityTable,
  draft: SourceDraft,
  testResult: ConnectionResult | null,
): SourceModelsProjection | null {
  if (!(testResult?.ok && testResult.discoveredIds)) return null;
  return projectSourceModels(table, {
    source: sourceFromDraft(draft),
    keyConfigured: true,
    discovery: { source: "live", ids: testResult.discoveredIds, fetchedAt: "" },
  });
}

function SourceDetailHeader(input: {
  draft: SourceDraft;
  builtin: boolean;
  enabled: boolean;
  pending: boolean;
  canDelete: boolean;
  saving: boolean;
  disabled: boolean;
  onBack(): void;
  onRemove(): void;
}) {
  const { draft, builtin, enabled, pending, canDelete, saving, disabled, onBack, onRemove } = input;
  return (
    <div className="settings-section-head source-detail-head">
      <span className="muted small">模型来源</span>
      <strong>{sourceTitle(draft)}</strong>
      {builtin && <span className="badge">{DEFAULT_SOURCE_PREFIX} · 内置</span>}
      <span className={enabled ? "ok-text small" : "muted small"}>{sourceEnabledText(enabled, pending)}</span>
      <button type="button" data-source-action="back" onClick={onBack} disabled={saving}>返回列表</button>
      {!builtin && <button type="button" onClick={onRemove} disabled={disabled || !canDelete}>删除来源</button>}
    </div>
  );
}

function SourceEnableToggle(input: { enabled: boolean; pending: boolean; disabled: boolean; onToggle(): void }) {
  const { enabled, pending, disabled, onToggle } = input;
  return (
    <div className="form-row">
      <span className="form-row-label">来源状态</span>
      <div className="source-enable-row">
        <span className={enabled ? "ok-text" : "muted"}>{sourceEnabledText(enabled, pending)}</span>
        <button type="button" onClick={onToggle} disabled={disabled}>{sourceToggleActionText(enabled)}</button>
      </div>
      <span className="muted small form-hint">停用只停止模型可选、自动选模与自动刷新；保留前缀、地址、协议、密钥、凭据修订和同址缓存，重新启用无需重输密钥。</span>
    </div>
  );
}

function SourceDetail(input: {
  draft: SourceDraft;
  state?: SourceState;
  sources: readonly ModelSource[];
  table: CapabilityTable;
  keyConfigured: boolean;
  testing: boolean;
  saving: boolean;
  readOnly: boolean;
  testResult: ConnectionResult | null;
  otherNewPrefixes: readonly string[];
  onPatch(patch: Partial<SourceDraft>): void;
  onTest(): void;
  onClear(): void;
  onRemove(): void;
  onBack(): void;
}) {
  const { draft, state, sources, table, keyConfigured, testing, saving, readOnly, testResult, otherNewPrefixes, onPatch, onTest, onClear, onRemove, onBack } = input;
  const disabled = saving || readOnly;
  const view = sourceDraftView({ draft, sources, keyConfigured, testing, saving: disabled, otherNewPrefixes });
  const builtin = draft.originalPrefix === DEFAULT_SOURCE_PREFIX;
  const enabled = draftEnabledOf(draft);
  const pending = state ? enabled !== isSourceEnabled(state.source) : false;
  // 已保存资格与测试/草稿预览分开：前者与任务候选共用保存态，后者永不计入当前可选。
  const current = state ? projectSourceModels(table, state) : null;
  const preview = detailPreviewOf(table, draft, testResult);
  return (
    <div className="settings-section source-detail" data-source-prefix={draft.originalPrefix ?? "new"}>
      <SourceDetailHeader draft={draft} builtin={builtin} enabled={enabled} pending={pending} canDelete={view.canDelete} saving={saving} disabled={disabled} onBack={onBack} onRemove={onRemove} />
      {draft.originalPrefix === null && <SourcePresetPicker sources={sources} disabled={disabled} onPick={(patch) => onPatch(clearStaleDraftKey(draft, patch))} />}
      <SourceEnableToggle enabled={enabled} pending={pending} disabled={disabled} onToggle={() => onPatch({ enabled: !enabled })} />
      <SourcePrefixField draft={draft} view={view} disabled={disabled} onPatch={onPatch} />
      <SourceAddressFields draft={draft} builtin={builtin} view={view} disabled={disabled} onPatch={onPatch} />
      <SourceProtocolField draft={draft} view={view} disabled={disabled} onPatch={onPatch} />
      <SourceKeyField draft={draft} keyConfigured={keyConfigured} view={view} disabled={disabled} readOnly={readOnly} onPatch={onPatch} onClear={onClear} />
      <div className="muted small form-hint">已保存密钥只显示是否配置，不会回读到输入框；输入新值后保存以覆盖。</div>
      <SourceTestActions testing={testing} view={view} testResult={testResult} onTest={onTest} />
      {state && <div className="muted small form-hint">{discoveryText(state.discovery)}</div>}
      {current && <SourceModelDetails projection={current} preview={false} />}
      {preview && <SourceModelDetails projection={preview} preview />}
    </div>
  );
}

// ---- 弹窗骨架：各区块拆成小组件，主组件只编排状态 ----

function SettingsPanelHeader(input: { version: string | null; fileProblem: string | null; saving: boolean; onClose(): void; closeRef: React.RefObject<HTMLButtonElement | null> }) {
  const { version, fileProblem, saving, onClose, closeRef } = input;
  return (
    <>
      <div className="modal-head">
        <h2>高级设置</h2>
        {version && <span className="muted small">版本 {version}</span>}
        <button ref={closeRef} className="icon-button" aria-label="关闭" disabled={saving} onClick={onClose}><PanelCloseIcon /></button>
      </div>
      {fileProblem && <div className="notice notice-warn">{fileProblem}</div>}
    </>
  );
}

function ModelSourcesHeading(input: { readOnly: boolean; saving: boolean; onAdd(): void }) {
  const { readOnly, saving, onAdd } = input;
  return (
    <div className="settings-section">
      <div className="settings-section-head">
        <strong>模型来源</strong>
        {!readOnly && <button type="button" data-source-action="add-source" onClick={onAdd} disabled={saving}>＋ 添加模型来源</button>}
      </div>
      <div className="muted small form-hint">紧凑总览按来源显示连接/缓存状态、匹配数和当前可选数；进入编辑后才展开字段。团队网关固定为内置 lzxsvn，自带来源公网地址必须 HTTPS。</div>
    </div>
  );
}

function GeneralSettingsSections(input: {
  slots?: SettingsPanelSlots;
  concurrencyDraft: string;
  savedConcurrency: number;
  setConcurrencyDraft(value: string): void;
}) {
  const { slots, concurrencyDraft, savedConcurrency, setConcurrencyDraft } = input;
  return (
    <>
      <div className="settings-section">
        <label className="form-row">
          <span className="form-row-label">并发上限</span>
          <input type="number" min={MIN_CONCURRENCY} max={MAX_CONCURRENCY} value={concurrencyDraft} onChange={(e) => setConcurrencyDraft(e.target.value)} onBlur={() => setConcurrencyDraft(concurrencyOnBlur(concurrencyDraft, savedConcurrency))} />
          <span className="form-row-hint">1～{MAX_CONCURRENCY}，默认 {DEFAULT_SETTINGS.concurrency}</span>
        </label>
      </div>
      {slots?.dataRoot && <div className="settings-section">{slots.dataRoot}</div>}
      {slots?.diagnostics && <div className="settings-section">{slots.diagnostics}</div>}
      {slots?.usage && <div className="settings-section">{slots.usage}</div>}
    </>
  );
}

function SettingsPanelFooter(input: { error: string | null; saving: boolean; allValid: boolean; onClose(): void; onSubmit(): void }) {
  const { error, saving, allValid, onClose, onSubmit } = input;
  return (
    <>
      {error && <div className="form-alert form-alert-error">{error}</div>}
      <div className="modal-foot">
        <button type="button" onClick={onClose} disabled={saving}>取消</button>
        <button type="button" className="primary" onClick={onSubmit} disabled={saving || !allValid}>保存</button>
      </div>
    </>
  );
}

function restoreDraftsOnBack(
  drafts: readonly SourceDraft[],
  draft: SourceDraft,
  entry: SourceDraft,
): SourceDraft[] {
  if (draft.originalPrefix === null) return dropDraft(drafts, draft.key);
  return drafts.map((item) => item.key === draft.key ? { ...entry, key: draft.key } : item);
}

function focusDetailTarget(dialog: HTMLElement | null, originalPrefix: string | null): void {
  const selector = originalPrefix === null ? '[data-source-focus="preset-search"]' : '[data-source-action="back"]';
  (dialog?.querySelector(selector) as HTMLElement | null)?.focus();
}

function focusOverviewTarget(dialog: HTMLElement | null, prefix: string | null): void {
  const row = prefix ? dialog?.querySelector(`.source-overview-row[data-source-prefix="${prefix}"]`) : null;
  const target = row?.querySelector('[data-source-action="edit"]') ?? dialog?.querySelector('[data-source-action="add-source"]');
  (target as HTMLElement | null | undefined)?.focus();
}

/** 总览与详情互斥：进入时把焦点交给搜索框（新增）或返回键（编辑）；返回后回到刚编辑的行或添加入口。 */
function useDetailFocus(dialogRef: React.RefObject<HTMLDivElement | null>, activeKey: string | null, activeDraft: SourceDraft | undefined): void {
  const trail = useRef<{ inDetail: boolean; prefix: string | null }>({ inDetail: false, prefix: null });
  useEffect(() => {
    const dialog = dialogRef.current;
    if (activeDraft) {
      trail.current = { inDetail: true, prefix: activeDraft.originalPrefix };
      focusDetailTarget(dialog, activeDraft.originalPrefix);
      return;
    }
    if (!trail.current.inDetail) return;
    trail.current.inDetail = false;
    focusOverviewTarget(dialog, trail.current.prefix);
  }, [activeKey]);
}

function useSourcePanelActions(input: {
  draftStore: DraftStore;
  testingStore: TestingStore;
  saveStore: SavingStore;
  activeDraft: SourceDraft | undefined;
  setActiveKey: Dispatch<SetStateAction<string | null>>;
  readOnly: boolean;
}) {
  const { draftStore, testingStore, saveStore, activeDraft, setActiveKey, readOnly } = input;
  const detailEntryDraftRef = useRef<SourceDraft | null>(null);
  const patch = (key: string, p: Partial<SourceDraft>) => {
    testingStore.forget(key);
    draftStore.patch(key, p);
  };
  const add = () => {
    if (!readOnly && !saveStore.saving) {
      detailEntryDraftRef.current = null;
      setActiveKey(draftStore.add());
    }
  };
  const edit = (key: string) => {
    const draft = draftStore.drafts.find((item) => item.key === key);
    detailEntryDraftRef.current = draft ? { ...draft } : null;
    setActiveKey(key);
  };
  const remove = (key: string) => {
    testingStore.forget(key);
    draftStore.remove(key);
    if (activeDraft?.key === key) detailEntryDraftRef.current = null;
    setActiveKey((current) => current === key ? null : current);
  };
  const toggle = (key: string) => {
    const draft = draftStore.drafts.find((item) => item.key === key);
    if (draft && !readOnly && !saveStore.saving) patch(key, { enabled: !draftEnabledOf(draft) });
  };
  const backToList = () => {
    if (activeDraft) {
      testingStore.forget(activeDraft.key);
      const entry = detailEntryDraftRef.current ?? activeDraft;
      draftStore.setDrafts((all) => restoreDraftsOnBack(all, activeDraft, entry));
    }
    detailEntryDraftRef.current = null;
    setActiveKey(null);
  };
  const clear = async (prefix: string, key: string) => {
    await saveStore.clear(prefix);
    testingStore.forget(key);
  };
  return { patch, add, edit, remove, toggle, backToList, clear };
}

export function SettingsPanel({ onClose, version = null, slots, table = BUILTIN_TABLE }: SettingsPanelProps) {
  const settings = usePanelSettings();
  const draftStore = usePanelDrafts(settings.sources, settings.settings.model_sources);
  const { drafts, setDrafts } = draftStore;
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [concurrencyDraft, setConcurrencyDraft] = useState(String(settings.settings.concurrency));
  const closeRef = useRef<HTMLButtonElement>(null);
  const readOnly = !mayOverwriteSettings(settings.file);
  const saveStore = useSourceSaving(settings, drafts, setDrafts, concurrencyDraft, readOnly, onClose);
  const testingStore = useSourceTesting(settings);
  const modalProps = usePanelModalFocus({ onClose: saveStore.saving ? undefined : onClose, initialFocusRef: closeRef });

  const sources = useMemo(() => settings.sources.map((state) => state.source), [settings.sources]);
  const keyConfigured = useMemo(() => Object.fromEntries(settings.sources.map((state) => [state.source.prefix, state.keyConfigured])), [settings.sources]);
  const allValid = readOnly ? false : sourcesDraftValid({ drafts, sources, keyConfigured, testing: testingStore.testingKey !== null, saving: saveStore.saving });
  const backdropClose = saveStore.saving ? undefined : onClose;
  const activeDraft = activeKey ? drafts.find((draft) => draft.key === activeKey) : undefined;
  useDetailFocus(modalProps.ref, activeKey, activeDraft);
  const actions = useSourcePanelActions({ draftStore, testingStore, saveStore, activeDraft, setActiveKey, readOnly });

  return (
    <div className="modal-backdrop" onMouseDown={(e) => closeOnBackdrop(e, backdropClose)}>
      <div {...modalProps} className="modal settings-dialog" aria-label="高级设置">
        <SettingsPanelHeader version={version} fileProblem={settings.fileProblem} saving={saveStore.saving} onClose={onClose} closeRef={closeRef} />
        {activeDraft ? (
          <SourceDetail
            draft={activeDraft}
            state={activeDraft.originalPrefix ? findSourceState(settings.sources, activeDraft.originalPrefix) : undefined}
            sources={sources}
            table={table}
            keyConfigured={configuredForDraft(keyConfigured, activeDraft)}
            testing={testingStore.testingKey === activeDraft.key}
            saving={saveStore.saving}
            readOnly={readOnly}
            testResult={testingStore.testResults[activeDraft.key] ?? null}
            otherNewPrefixes={newPrefixesOf(drafts, activeDraft.key)}
            onPatch={(p) => actions.patch(activeDraft.key, p)}
            onTest={() => void testingStore.test(activeDraft)}
            onClear={() => void actions.clear(draftPrefix(activeDraft), activeDraft.key)}
            onRemove={() => actions.remove(activeDraft.key)}
            onBack={actions.backToList}
          />
        ) : (
          <>
            <ModelSourcesHeading readOnly={readOnly} saving={saveStore.saving} onAdd={actions.add} />
            <SourceOverview drafts={drafts} states={settings.sources} table={table} readOnly={readOnly} saving={saveStore.saving} onEdit={actions.edit} onToggle={actions.toggle} onRemove={actions.remove} />
          </>
        )}
        <GeneralSettingsSections slots={slots} concurrencyDraft={concurrencyDraft} savedConcurrency={settings.settings.concurrency} setConcurrencyDraft={setConcurrencyDraft} />
        <SettingsPanelFooter error={saveStore.error} saving={saveStore.saving} allValid={allValid} onClose={onClose} onSubmit={() => void saveStore.submit()} />
      </div>
    </div>
  );
}
