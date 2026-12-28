// 生成任务节点的发送设置与调试详情：
// 主面板只保留美术看得懂的白话项（保存格式、AI 水印、提示词润色，以及仅在实际生效时出现的提示词补充开关与纯文本预览）；
// 底层协议与工程细节（url/b64_json、background: opaque、英文 Image N 转写、原始请求 JSON 与复制）统一收进默认折叠的「调试详情」。
import { useEffect, useId, useState } from "react";
import type { TaskNode } from "../core/board";
import { isVideoModel, type ModelCapability } from "../core/capabilities";
import type { BoardChange } from "../core/edit";
import {
  defaultOptimizePromptMode,
  effectiveOutputOptions,
  GPT_IMAGE_COMPLEXITIES,
  GPT_IMAGE_QUALITIES,
  isFlashShape,
  isGptImageShape,
  isSeedreamShape,
  supportedOptimizePromptModes,
  supportsWatermarkParam,
  type OptimizePromptMode,
} from "../core/gateway";
import {
  DEFAULT_PROMPT_OPTIONS,
  resolvePromptOptions,
  type PromptOptions,
  type SendPlan,
} from "../core/sendPlan";
import {
  activePromptToggles,
  areActivePromptTogglesOff,
  GPT_IMAGE_COMPLEXITY_LABELS,
  GPT_IMAGE_QUALITY_LABELS,
  hasCustomDebugOptions,
  optimizePromptOptionLabel,
  rawPromptOptionsFor,
} from "../core/sendSummary";
import type { RequestPreview } from "../core/taskView";
import { ChevronDownIcon, ChevronRightIcon } from "./icons";

interface RequestParamsProps {
  node: TaskNode;
  model: ModelCapability | undefined;
  locked: boolean;
  apply: (change: BoardChange) => void;
}

type ResolvedOutputOptions = ReturnType<typeof effectiveOutputOptions>;
type ApplyBoardChange = (change: BoardChange) => void;

function showsRequestParams(model: ModelCapability | undefined): model is ModelCapability {
  return Boolean(model) && !isVideoModel(model) && (isGptImageShape(model) || supportsWatermarkParam(model));
}

function chosenOptimizeMode(node: TaskNode, modes: readonly OptimizePromptMode[], defaultMode: OptimizePromptMode): OptimizePromptMode {
  const selected = node.optimize_prompt_mode;
  if (selected && modes.includes(selected)) return selected;
  return defaultMode;
}

interface OptimizeField { modes: readonly OptimizePromptMode[]; defaultMode: OptimizePromptMode; value: OptimizePromptMode }

function optimizeFieldOf(node: TaskNode, model: ModelCapability): OptimizeField | null {
  const modes = supportedOptimizePromptModes(model);
  const defaultMode = defaultOptimizePromptMode(model);
  if (modes.length <= 1 || !defaultMode) return null;
  return { modes, defaultMode, value: chosenOptimizeMode(node, modes, defaultMode) };
}

function GptParamsFields(input: {
  nodeId: string;
  output: ResolvedOutputOptions;
  locked: boolean;
  apply: ApplyBoardChange;
  updateOutput(patch: Partial<ResolvedOutputOptions>): void;
}) {
  const { nodeId, output, locked, apply, updateOutput } = input;
  const qualityHintId = useId();
  const complexityHintId = useId();
  return (
    <div className="send-params-grid">
      <div className="send-param-field">
        <label className="send-inline-field">
          <span className="field-label wide">保存格式</span>
          <select
            aria-label="保存格式"
            value={output.output_format}
            disabled={locked}
            onChange={(e) => updateOutput({ output_format: e.target.value as "png" | "jpeg" | "webp" })}
          >
            <option value="png">PNG</option>
            <option value="jpeg">JPEG</option>
            <option value="webp">WebP</option>
          </select>
        </label>
      </div>
      <div className="send-param-field">
        <label className="send-inline-field">
          <span className="field-label wide">质量</span>
          <select
            aria-label="质量"
            aria-describedby={qualityHintId}
            value={output.quality ?? "auto"}
            disabled={locked}
            onChange={(e) => apply({ kind: "setImageQuality", taskId: nodeId, quality: e.target.value as (typeof GPT_IMAGE_QUALITIES)[number] })}
          >
            {GPT_IMAGE_QUALITIES.map((quality) => <option key={quality} value={quality}>{GPT_IMAGE_QUALITY_LABELS[quality]}</option>)}
          </select>
        </label>
        <span className="send-param-hint" id={qualityHintId}>质量越高，纹理、小字等细节越丰富，费用通常也越高。</span>
      </div>
      <div className="send-param-field">
        <label className="send-inline-field">
          <span className="field-label wide">复杂度</span>
          <select
            aria-label="复杂度"
            aria-describedby={complexityHintId}
            value={output.complexity ?? "high"}
            disabled={locked}
            onChange={(e) => apply({ kind: "setImageComplexity", taskId: nodeId, complexity: e.target.value as (typeof GPT_IMAGE_COMPLEXITIES)[number] })}
          >
            {GPT_IMAGE_COMPLEXITIES.map((complexity) => <option key={complexity} value={complexity}>{GPT_IMAGE_COMPLEXITY_LABELS[complexity]}</option>)}
          </select>
        </label>
        <span className="send-param-hint" id={complexityHintId}>复杂度越高，出图前的规划越充分，画面更周全，费用通常也越高。</span>
      </div>
    </div>
  );
}

function LegacyImageParams(input: {
  seedream: boolean;
  output: ResolvedOutputOptions;
  locked: boolean;
  updateOutput(patch: Partial<ResolvedOutputOptions>): void;
}) {
  const { seedream, output, locked, updateOutput } = input;
  return (
    <>
      {seedream && (
        <label className="send-inline-field">
          <span className="field-label wide">保存格式</span>
          <select
            aria-label="保存格式"
            value={output.output_format}
            disabled={locked}
            onChange={(e) => updateOutput({ output_format: e.target.value as "png" | "jpeg" })}
          >
            <option value="png">PNG</option>
            <option value="jpeg">JPEG</option>
          </select>
        </label>
      )}
      <label className="send-checkbox-inline">
        <input
          type="checkbox"
          checked={output.watermark}
          disabled={locked}
          onChange={(e) => updateOutput({ watermark: e.target.checked })}
        />
        AI 水印
      </label>
    </>
  );
}

function OptimizePromptField(input: {
  nodeId: string;
  field: OptimizeField;
  locked: boolean;
  apply: ApplyBoardChange;
}) {
  const { nodeId, field, locked, apply } = input;
  return (
    <div className="field">
      <span className="field-label wide">提示词润色</span>
      <select
        aria-label="提示词润色"
        value={field.value}
        disabled={locked}
        onChange={(e) => apply({ kind: "setOptimizePromptMode", taskId: nodeId, mode: e.target.value as OptimizePromptMode })}
      >
        {field.modes.map((mode) => (
          <option key={mode} value={mode}>
            {optimizePromptOptionLabel(mode, field.defaultMode)}
          </option>
        ))}
      </select>
    </div>
  );
}

/** 主面板白话模型参数：GPT Image 2.6 显示保存格式（PNG/JPEG/WebP）、质量与复杂度；其它模型沿用保存格式、AI 水印与提示词润色。 */
export function TaskRequestParams({ node, model, locked, apply }: RequestParamsProps) {
  const gpt = isGptImageShape(model);
  if (!showsRequestParams(model)) return null;
  const output = effectiveOutputOptions(model, node.output_options);
  const seedream = isSeedreamShape(model);
  const optimizeField = optimizeFieldOf(node, model);
  const updateOutput = (patch: Partial<ResolvedOutputOptions>) =>
    apply({ kind: "setOutputOptions", taskId: node.id, options: { ...output, ...patch } });

  return (
    <div className="send-params nodrag">
      {gpt
        ? <GptParamsFields nodeId={node.id} output={output} locked={locked} apply={apply} updateOutput={updateOutput} />
        : <div className="field"><LegacyImageParams seedream={seedream} output={output} locked={locked} updateOutput={updateOutput} /></div>}
      {optimizeField && <OptimizePromptField nodeId={node.id} field={optimizeField} locked={locked} apply={apply} />}
    </div>
  );
}

interface PromptAssemblyProps {
  node: TaskNode;
  model: ModelCapability | undefined;
  locked: boolean;
  chained: boolean;
  imageCount: number;
  hasRegions: boolean;
  sendPlan: SendPlan | null;
  previewOpen: boolean;
  onTogglePreview: () => void;
  apply: (change: BoardChange) => void;
}

/** 纯文本提示词预览：不展示任何 JSON 字段或接口路径，只呈现实际发出的提示词文本。 */
function PromptPlainPreview({ sendPlan }: { sendPlan: SendPlan | null }) {
  if (!sendPlan) return <div className="prompt-preview-body muted small">模型不可用，无法预览提示词</div>;
  return (
    <div className="prompt-preview-body nowheel">
      <div>{sendPlan.text || <span className="muted">（无提示词）</span>}</div>
      {sendPlan.nativeNegativePrompt && (
        <div className="prompt-preview-negative">负向：{sendPlan.nativeNegativePrompt}</div>
      )}
    </div>
  );
}

/** 主面板提示词补充：只在有参考图 / 链式编辑 / 区域框选实际生效时出现；提供白话开关、只发原词与纯文本预览。 */
export function TaskPromptAssembly({
  node,
  model,
  locked,
  chained,
  imageCount,
  hasRegions,
  sendPlan,
  previewOpen,
  onTogglePreview,
  apply,
}: PromptAssemblyProps) {
  if (isVideoModel(model)) return null;
  const ctx = { hasImages: imageCount > 0, chained, hasRegions };
  const toggles = activePromptToggles(ctx);
  if (toggles.length === 0) return null;

  const opts = resolvePromptOptions(node.prompt_options);
  const allOff = areActivePromptTogglesOff(opts, ctx);
  const toggle = (key: keyof PromptOptions, value: boolean) =>
    apply({ kind: "setPromptOptions", taskId: node.id, options: { ...opts, [key]: value } });

  return (
    <div className="send-assembly nodrag">
      <div className="send-section-head">
        <span>提示词补充</span>
        <span className="send-section-meta">
          <button type="button" className="link small" aria-expanded={previewOpen} onClick={onTogglePreview}>
            {previewOpen ? "收起预览" : "预览文本"}
          </button>
          <button
            type="button"
            className="link small"
            disabled={locked}
            onClick={() => apply({ kind: "setPromptOptions", taskId: node.id, options: allOff ? DEFAULT_PROMPT_OPTIONS : rawPromptOptionsFor(model) })}
          >
            {allOff ? "恢复默认" : "只发原词"}
          </button>
        </span>
      </div>
      <div className="toggles">
        {toggles.map((item) => (
          <label key={item.key}>
            <input
              type="checkbox"
              checked={opts[item.key]}
              disabled={locked}
              onChange={(e) => toggle(item.key, e.target.checked)}
            />
            <span>{item.label}</span>
          </label>
        ))}
      </div>
      {previewOpen && <PromptPlainPreview sendPlan={sendPlan} />}
    </div>
  );
}

/** 实时展示实际发给网关的请求体 JSON（与 buildGenerationRequest 同源），仅在「调试详情」展开后显示。 */
export function RequestPayloadPreview({
  preview,
  onCopy,
}: {
  preview: RequestPreview | null | undefined;
  onCopy?: (json: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const json = preview?.body ? JSON.stringify(preview.body, null, 2) : null;
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1500);
    return () => clearTimeout(timer);
  }, [copied]);
  if (!preview) return null;
  const copy = () => {
    if (!json || !onCopy) return;
    onCopy(json);
    setCopied(true);
  };
  return (
    <div className="request-preview nodrag">
      <div className="send-section-head">
        <span className="mono muted small">POST {preview.path}</span>
        {json && onCopy && (
          <button type="button" className="link small" onClick={copy}>
            {copied ? "已复制" : "复制 JSON"}
          </button>
        )}
      </div>
      {json ? (
        <pre className="request-preview-body nowheel">{json}</pre>
      ) : (
        <div className="muted small">{preview.error ?? "无法构造请求体"}</div>
      )}
    </div>
  );
}

/** 弹窗内复用：把原始请求体 JSON 收进默认折叠的「调试详情」，主视图只留纯文本发送文本。 */
export function CollapsiblePayloadPreview({
  preview,
  onCopy,
}: {
  preview: RequestPreview | null | undefined;
  onCopy?: (json: string) => void;
}) {
  const [open, setOpen] = useState(false);
  if (!preview) return null;
  return (
    <div className="debug-details">
      <button type="button" className="link small debug-toggle" aria-expanded={open} onClick={() => setOpen((v) => !v)}>
        {open ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />} 调试详情
      </button>
      {open && <RequestPayloadPreview preview={preview} onCopy={onCopy} />}
    </div>
  );
}

interface DebugDetailsProps {
  node: TaskNode;
  model: ModelCapability | undefined;
  locked: boolean;
  chained: boolean;
  preview: RequestPreview | null;
  open: boolean;
  onToggle: () => void;
  onCopy?: (json: string) => void;
  apply: (change: BoardChange) => void;
}

/** 调试详情内的底层协议与工程开关：仅按模型能力与当前生效条件露出。 */
function DebugProtocolControls({
  node,
  model,
  locked,
  chained,
  apply,
}: Pick<DebugDetailsProps, "node" | "model" | "locked" | "chained" | "apply">) {
  const flash = isFlashShape(model);
  const showOpaque = isSeedreamShape(model) && chained && !node.transparent_background && !node.layer_decomposition;
  if (!model || (!flash && !showOpaque)) return null;

  const output = effectiveOutputOptions(model, node.output_options);
  const opts = resolvePromptOptions(node.prompt_options);
  const togglePrompt = (key: keyof PromptOptions, value: boolean) =>
    apply({ kind: "setPromptOptions", taskId: node.id, options: { ...opts, [key]: value } });

  return (
    <div className="debug-controls">
      {flash && (
        <div className="field">
          <span className="field-label wide">返回格式</span>
          <select
            aria-label="返回格式"
            value={output.response_format}
            disabled={locked}
            onChange={(e) =>
              apply({
                kind: "setOutputOptions",
                taskId: node.id,
                options: { ...output, response_format: e.target.value as "url" | "b64_json" },
              })
            }
          >
            <option value="url">url</option>
            <option value="b64_json">b64_json</option>
          </select>
        </div>
      )}
      <div className="toggles">
        {showOpaque && (
          <label>
            <input
              type="checkbox"
              checked={opts.chained_opaque_background}
              disabled={locked}
              onChange={(e) => togglePrompt("chained_opaque_background", e.target.checked)}
            />
            <span>background: opaque</span>
          </label>
        )}
        {flash && (
          <label>
            <input
              type="checkbox"
              checked={opts.normalize_image_ref}
              disabled={locked}
              onChange={(e) => togglePrompt("normalize_image_ref", e.target.checked)}
            />
            <span>英文 Image N 转「图N」</span>
          </label>
        )}
      </div>
    </div>
  );
}

/** 画布任务卡片底部的默认折叠「调试详情」：收容协议参数、转写开关与实时请求 JSON。 */
export function TaskDebugDetails({
  node,
  model,
  locked,
  chained,
  preview,
  open,
  onToggle,
  onCopy,
  apply,
}: DebugDetailsProps) {
  const hasProtocol = isFlashShape(model) || (isSeedreamShape(model) && chained && !node.transparent_background && !node.layer_decomposition);
  if (!hasProtocol && !preview) return null;
  const customized = hasCustomDebugOptions(node, model, chained);
  return (
    <div className="debug-details nodrag">
      <button type="button" className="link small debug-toggle" aria-expanded={open} onClick={onToggle}>
        {open ? <ChevronDownIcon size={12} /> : <ChevronRightIcon size={12} />} 调试详情
        {customized && <span className="muted"> · 已调整</span>}
      </button>
      {open && (
        <div className="debug-details-body">
          <DebugProtocolControls node={node} model={model} locked={locked} chained={chained} apply={apply} />
          <RequestPayloadPreview preview={preview} onCopy={onCopy} />
        </div>
      )}
    </div>
  );
}
