import { useEffect, useMemo, useRef, useState, type Dispatch, type SetStateAction } from "react";
import {
  DEFAULT_SETTINGS,
  MAX_CONCURRENCY,
  MIN_CONCURRENCY,
  inferSourceProtocol,
  mayOverwriteSettings,
  normalizeSourceBaseUrl,
  parseConcurrency,
  validateModelSources,
  type ModelSource,
  type ModelSourceProtocol,
  type Settings,
  type SourceKeyChange,
  type SourceState,
} from "../core/settings";
import { ownRecordValue } from "../core/modelSources";
import { DataRootSection } from "./DataRootSection";
import type { DataRootActions } from "./dataRootMove";
import { DiagnosticsSection } from "./DiagnosticsSection";
import { CloseIcon } from "./icons";
import {
  SOURCE_PROTOCOL_OPTIONS,
  concurrencyOnBlur,
  connectionText,
  discoveryText,
  sourceDraftView,
  sourcesDraftValid,
  type SourceDraft,
} from "./settingsPanelView";
import { useShell } from "./shell";
import { UsageSection } from "./UsageSection";
import { closeOnBackdrop, useModalFocus } from "./useModalFocus";
import type { ConnectionResult, useSettings } from "./useSettings";

interface Props { settings: ReturnType<typeof useSettings>; onClose: () => void; dataRoot?: DataRootActions }

let draftSeq = 0;
const nextKey = () => `source-draft-${++draftSeq}`;

function DraftFromState(state: SourceState): SourceDraft {
  return {
    key: nextKey(),
    prefix: state.source.prefix,
    base_url: state.source.base_url,
    protocol: state.source.protocol,
    protocolTouched: true,
    apiKeyDraft: "",
    originalPrefix: state.source.prefix,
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
  return { prefix, base_url: normalizeSourceBaseUrl(draft.base_url), protocol: draft.protocol };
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

function appendDraft(drafts: readonly SourceDraft[]): SourceDraft[] {
  return [...drafts, { key: nextKey(), prefix: "", base_url: "", protocol: "openai-compatible", protocolTouched: false, apiKeyDraft: "", originalPrefix: null }];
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

// ---- 状态接线 hooks（每个只负责一类副作用） ----

interface DraftStore {
  drafts: SourceDraft[];
  setDrafts: Dispatch<SetStateAction<SourceDraft[]>>;
  patch: (key: string, patch: Partial<SourceDraft>) => void;
  add: () => void;
  remove: (key: string) => void;
}

function usePanelDrafts(sourceStates: readonly SourceState[], sourceModels: readonly ModelSource[]): DraftStore {
  const [drafts, setDrafts] = useState<SourceDraft[]>(() => sourceStates.map(DraftFromState));
  // 外部保存/载入完成后（来源清单变化）重置草稿；模型发现刷新不重置用户输入。
  useEffect(() => { setDrafts(sourceStates.map(DraftFromState)); }, [sourceModels]);
  const patch = (key: string, p: Partial<SourceDraft>) => setDrafts((all) => patchDraft(all, key, p));
  const add = () => setDrafts(appendDraft);
  const remove = (key: string) => setDrafts((all) => dropDraft(all, key));
  return { drafts, setDrafts, patch, add, remove };
}

interface TestingStore {
  testingKey: string | null;
  testResults: Record<string, ConnectionResult | null>;
  test(draft: SourceDraft): Promise<void>;
}

function useSourceTesting(settings: ReturnType<typeof useSettings>): TestingStore {
  const [testingKey, setTestingKey] = useState<string | null>(null);
  const [testResults, setTestResults] = useState<Record<string, ConnectionResult | null>>({});
  const test = async (draft: SourceDraft) => {
    const candidate = sourceFromDraft(draft);
    setTestingKey(draft.key);
    setTestResults((old) => ({ ...old, [draft.key]: null }));
    const result = await settings.testSource(candidate, nonEmptyDraftKey(draft));
    setTestResults((old) => ({ ...old, [draft.key]: result }));
    setTestingKey(null);
  };
  return { testingKey, testResults, test };
}

interface SavingStore {
  saving: boolean;
  error: string | null;
  clear(prefix: string, key: string): Promise<void>;
  submit(): Promise<void>;
}

function useSourceSaving(
  settings: ReturnType<typeof useSettings>,
  drafts: SourceDraft[],
  setDrafts: Dispatch<SetStateAction<SourceDraft[]>>,
  concurrencyDraft: string,
  readOnly: boolean,
  onClose: () => void,
): SavingStore {
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const clear = async (prefix: string, key: string) => {
    setError(null);
    const problem = await settings.clearApiKey(prefix);
    if (problem) setError(problem);
    else setDrafts((all) => patchDraft(all, key, { apiKeyDraft: "" }));
  };
  const submit = async () => {
    if (readOnly) return;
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

// ---- 纯展示组件：逐块拆分来源卡片的条件，行为/文案/DOM 结构不变 ----

function sourceTitle(draft: SourceDraft): string {
  if (draft.originalPrefix === "lzxsvn") return "团队网关（内置）";
  if (draft.originalPrefix) return `自带来源 · ${draft.originalPrefix}`;
  return "新的自带来源";
}

function keyStatusView(keyConfigured: boolean): { className: string; label: string } {
  return keyConfigured ? { className: "ok-text", label: "已配置（受系统保护）" } : { className: "muted", label: "未配置" };
}

function keyPlaceholder(keyConfigured: boolean): string {
  return keyConfigured ? "已配置，输入新密钥可覆盖" : "粘贴 API 密钥";
}

function SourceCardHeading(input: { draft: SourceDraft; builtin: boolean; canDelete: boolean; disabled: boolean; onRemove(): void }) {
  const { draft, builtin, canDelete, disabled, onRemove } = input;
  return (
    <div className="settings-section-head">
      <strong>{sourceTitle(draft)}</strong>
      {builtin && <span className="badge">lzxsvn · 内置</span>}
      {!builtin && canDelete && <button onClick={onRemove} disabled={disabled}>删除来源</button>}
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
  const placeholder = builtin ? DEFAULT_SETTINGS.base_url : "https://api.openai.com/v1";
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
      {keyConfigured && <button onClick={onClear} disabled={!view.canClearKey || readOnly}>清除密钥</button>}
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
        <button onClick={onTest} disabled={!view.canTest}>{testing ? "测试中…" : "测试连接并刷新模型"}</button>
        {testResult && <span className={testResult.ok ? "ok-text" : "form-error"}>{connectionText(testResult)}</span>}
      </div>
      {view.testHint && <div className="muted small form-hint">{view.testHint}</div>}
    </>
  );
}

function SourceDiscoveryLine({ state }: { state?: SourceState }) {
  return state ? <div className="muted small form-hint">{discoveryText(state.discovery)}</div> : null;
}

function SourceCard(input: {
  draft: SourceDraft;
  state?: SourceState;
  sources: readonly ModelSource[];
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
}) {
  const { draft, state, sources, keyConfigured, testing, saving, readOnly, testResult, otherNewPrefixes, onPatch, onTest, onClear, onRemove } = input;
  const disabled = saving || readOnly;
  const view = sourceDraftView({ draft, sources, keyConfigured, testing, saving: disabled, otherNewPrefixes });
  const builtin = draft.originalPrefix === "lzxsvn";
  return (
    <div className="settings-section" data-source-prefix={draft.originalPrefix ?? "new"}>
      <SourceCardHeading draft={draft} builtin={builtin} canDelete={view.canDelete} disabled={disabled} onRemove={onRemove} />
      <SourcePrefixField draft={draft} view={view} disabled={disabled} onPatch={onPatch} />
      <SourceAddressFields draft={draft} builtin={builtin} view={view} disabled={disabled} onPatch={onPatch} />
      <SourceProtocolField draft={draft} view={view} disabled={disabled} onPatch={onPatch} />
      <SourceKeyField draft={draft} keyConfigured={keyConfigured} view={view} disabled={disabled} readOnly={readOnly} onPatch={onPatch} onClear={onClear} />
      <div className="muted small form-hint">已保存密钥只显示是否配置，不会回读到输入框；输入新值后保存以覆盖。</div>
      <SourceTestActions testing={testing} view={view} testResult={testResult} onTest={onTest} />
      <SourceDiscoveryLine state={state} />
    </div>
  );
}

// ---- 弹窗骨架：各区块拆成小组件，主组件只编排状态 ----

function SettingsPanelHeader(input: { version: string | null; fileProblem: string | null; onClose(): void; closeRef: React.RefObject<HTMLButtonElement | null> }) {
  const { version, fileProblem, onClose, closeRef } = input;
  return (
    <>
      <div className="modal-head">
        <h2>高级设置</h2>
        {version && <span className="muted small">版本 {version}</span>}
        <button ref={closeRef} className="icon-button" aria-label="关闭" onClick={onClose}><CloseIcon /></button>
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
        {!readOnly && <button onClick={onAdd} disabled={saving}>＋ 添加模型来源</button>}
      </div>
      <div className="muted small form-hint">团队网关固定为内置 lzxsvn 来源；自带来源可选择 OpenAI 兼容或 OpenAI 官方标准协议族。公网地址必须 HTTPS。</div>
    </div>
  );
}

function GeneralSettingsSections(input: {
  dataRoot?: DataRootActions;
  concurrencyDraft: string;
  savedConcurrency: number;
  setConcurrencyDraft(value: string): void;
}) {
  const { dataRoot, concurrencyDraft, savedConcurrency, setConcurrencyDraft } = input;
  return (
    <>
      <div className="settings-section">
        <label className="form-row">
          <span className="form-row-label">并发上限</span>
          <input type="number" min={MIN_CONCURRENCY} max={MAX_CONCURRENCY} value={concurrencyDraft} onChange={(e) => setConcurrencyDraft(e.target.value)} onBlur={() => setConcurrencyDraft(concurrencyOnBlur(concurrencyDraft, savedConcurrency))} />
          <span className="form-row-hint">1～{MAX_CONCURRENCY}，默认 {DEFAULT_SETTINGS.concurrency}</span>
        </label>
      </div>
      {dataRoot && <div className="settings-section"><DataRootSection actions={dataRoot} /></div>}
      <div className="settings-section"><DiagnosticsSection /></div>
      <div className="settings-section"><UsageSection /></div>
    </>
  );
}

function SettingsPanelFooter(input: { error: string | null; saving: boolean; allValid: boolean; onClose(): void; onSubmit(): void }) {
  const { error, saving, allValid, onClose, onSubmit } = input;
  return (
    <>
      {error && <div className="form-alert form-alert-error">{error}</div>}
      <div className="modal-foot">
        <button onClick={onClose}>取消</button>
        <button className="primary" onClick={onSubmit} disabled={saving || !allValid}>保存</button>
      </div>
    </>
  );
}

export function SettingsPanel({ settings, onClose, dataRoot }: Props) {
  const port = useShell();
  const { drafts, setDrafts, patch, add: addSource, remove: removeSource } = usePanelDrafts(settings.sources, settings.settings.model_sources);
  const [concurrencyDraft, setConcurrencyDraft] = useState(String(settings.settings.concurrency));
  const [version, setVersion] = useState<string | null>(null);
  const closeRef = useRef<HTMLButtonElement>(null);
  const readOnly = !mayOverwriteSettings(settings.file);
  const saveStore = useSourceSaving(settings, drafts, setDrafts, concurrencyDraft, readOnly, onClose);
  const testingStore = useSourceTesting(settings);
  const modalProps = useModalFocus({ onClose: saveStore.saving ? undefined : onClose, initialFocusRef: closeRef });
  useEffect(() => { void port.ui.version().then(setVersion, () => undefined); }, []);

  const sources = useMemo(() => settings.sources.map((state) => state.source), [settings.sources]);
  const keyConfigured = useMemo(() => Object.fromEntries(settings.sources.map((state) => [state.source.prefix, state.keyConfigured])), [settings.sources]);
  const allValid = readOnly ? false : sourcesDraftValid({ drafts, sources, keyConfigured, testing: testingStore.testingKey !== null, saving: saveStore.saving });
  const backdropClose = saveStore.saving ? undefined : onClose;

  return (
    <div className="modal-backdrop" onMouseDown={(e) => closeOnBackdrop(e, backdropClose)}>
      <div {...modalProps} className="modal settings-dialog" aria-label="高级设置">
        <SettingsPanelHeader version={version} fileProblem={settings.fileProblem} onClose={onClose} closeRef={closeRef} />
        <ModelSourcesHeading readOnly={readOnly} saving={saveStore.saving} onAdd={addSource} />
        {drafts.map((draft) => {
          const prefix = draftPrefix(draft);
          return (
            <SourceCard
              key={draft.key}
              draft={draft}
              state={findSourceState(settings.sources, prefix)}
              sources={sources}
              keyConfigured={configuredForDraft(keyConfigured, draft)}
              testing={testingStore.testingKey === draft.key}
              saving={saveStore.saving}
              readOnly={readOnly}
              testResult={testingStore.testResults[draft.key] ?? null}
              otherNewPrefixes={newPrefixesOf(drafts, draft.key)}
              onPatch={(p) => patch(draft.key, p)}
              onTest={() => void testingStore.test(draft)}
              onClear={() => void saveStore.clear(prefix, draft.key)}
              onRemove={() => removeSource(draft.key)}
            />
          );
        })}
        <GeneralSettingsSections dataRoot={dataRoot} concurrencyDraft={concurrencyDraft} savedConcurrency={settings.settings.concurrency} setConcurrencyDraft={setConcurrencyDraft} />
        <SettingsPanelFooter error={saveStore.error} saving={saveStore.saving} allValid={allValid} onClose={onClose} onSubmit={() => void saveStore.submit()} />
      </div>
    </div>
  );
}
