import { NodeResizer, Position, useUpdateNodeInternals, type Node, type NodeProps } from "@xyflow/react";
import { memo, useEffect, useRef, useState, type ReactNode } from "react";
import type {
  PromptNode as PromptModel,
  PortRef,
  ReferenceNode as ReferenceModel,
  ResultNode as ResultModel,
  RegionRender,
  TaskNode as TaskModel,
} from "../core/board";
import { isVideoResult, taskCount } from "../core/board";
import {
  findModel,
  isVideoModel,
  layerMaxImagesRuleOf,
  MEDIA_TYPE_LABELS,
  mediaTypeOf,
  modelsByMediaAndTier,
  speedVariantPair,
  textRecognitionSupported,
  TIER_LABELS,
  untestedCapabilities,
  type CapabilityTable,
  type InputImageRule,
  type ModelCapability,
  type SizeRule,
  type WorkflowName,
} from "../core/capabilities";
import type { MenuItem } from "../core/contextMenu";
import {
  estimateTaskCost,
  modelPricingLines,
  videoSpeedCostCompare,
  type EstimateTaskCostInput,
  type TaskCostEstimate,
} from "../core/cost";
import type { PortKind } from "../core/ports";
import { actionHoverInfo, CANCELLED_HINT, portThumbHoverInfo, referenceHoverInfo, resultHoverInfo, taskHoverInfo, textHoverInfo } from "../core/hoverInfo";
import type { TaskStatus } from "../core/run";
import type { SummaryTone } from "../core/runner";
import { inputImageAdviceAll } from "../core/fitImage";
import { isFlashShape, isGptImageShape, isLayerSize, LAYER_SIZES } from "../core/gateway";
import type { AvailableSourceModel } from "../core/settings";
import { DEFAULT_SOURCE_PREFIX, canonicalSourceModel, parseSourceModel } from "../core/modelSources";
import { FIRST_FRAME_PORT, IMAGE_PORT_PREFIX, LAST_FRAME_PORT, type KeyframePort, type TaskPorts } from "../core/graph";
import { videoModeLabel } from "../core/video";
import { imageMinSize } from "../core/nodeSize";
import { regionCss } from "../core/overlay";
import { resolveFromRoot } from "../core/paths";
import { autoRatioLabel, isAutoRatio, ratiosForSizeTier, ratioText, sizeTiersOf, type SizeSpec } from "../core/size";
import { AUTO_RATIO, commitRatioDraft, ratioComboClass, ratioComboText, ratioFocusText, ratioPickChanges, ratioPresetLabel, ratioPresetSelected } from "./ratioCombo";
import type { SendPlan } from "../core/sendPlan";
import { taskParamsSummary } from "../core/sendSummary";
import type { RequestPreview, TaskView } from "../core/taskView";
import { videoDurationLabel } from "../core/video";
import { TaskDebugDetails, TaskPromptAssembly, TaskRequestParams } from "./TaskSendDetails";
import { VideoParamsFields, type VideoSpeedControl } from "./VideoParamsFields";
import { ARCHIVE_TEXT } from "./boardText";
import { useBoardActions, useImageInfo } from "./context";
import { useShell } from "./shell";
import { HoverButton, HoverSpan, useHover } from "./hoverInfo";
import { ChevronDownIcon, ChevronRightIcon, GripIcon, InfoIcon, PlayIcon, RegionIcon, VideoIcon } from "./icons";
import { Port } from "./ports";
import type { Rect01 } from "./previewLogic";
import { usePopoverDismiss } from "./useModalFocus";

export interface PromptReferenceGuideItem {
  port: number;
  label: string;
  absPath: string | null;
  rects: Rect01[];
  firstRegion?: number;
}
export interface PromptReferenceGuideTask {
  taskId: string;
  label: string;
  images: PromptReferenceGuideItem[];
  regionActive?: boolean;
}
export type PromptFlowNode = Node<{ node: PromptModel; recorded: boolean; autoFocus: boolean; draft: string | null; portKind: PortKind; guides: PromptReferenceGuideTask[]; pulseTaskId?: string | null }, "prompt">;
export type ReferenceFlowNode = Node<{ node: ReferenceModel; rules: InputImageRule[]; missing: boolean; singleSelected?: boolean; readOnly?: boolean; regionMarks?: number[] }, "reference">;
export type ResultFlowNode = Node<{ node: ResultModel; rules: InputImageRule[]; missing: boolean; singleSelected?: boolean; readOnly?: boolean; regionMarks?: number[] }, "result">;
export interface ImagePortInfo {
  label: string;
  absPath: string | null;
}
export interface ImageSlotInfo {
  kind: "image" | "overlay";
  port: number;
  userPort: number;
  label: string;
  absPath: string | null;
  handleIndex: number | null;
  rects: Rect01[];
  firstRegion: number;
  edgeRef: { from: PortRef; to: PortRef } | null;
}
export interface KeyframeSlotInfo {
  port: KeyframePort;
  label: string;
  filled: ImagePortInfo | null;
  edgeRef: { from: PortRef; to: PortRef } | null;
}
export type TaskFlowNode = Node<
  {
    node: TaskModel;
    ports: TaskPorts;
    view: TaskView;
    locked: boolean;
    readOnly?: boolean;
    workflow: WorkflowName;
    chained: boolean;
    sendPlan: SendPlan | null;
    requestPreview: RequestPreview | null;
    slots: ImageSlotInfo[];
    keyframeSlots?: KeyframeSlotInfo[];
    regionRender: RegionRender | null;
    hasPositive: boolean;
    status: TaskStatus | null;
    summary: { text: string; detail: string | null; tone: SummaryTone } | null;
    expanded: boolean;
    run: MenuItem;
  },
  "task"
>;

const KEYFRAME_EMPTY_HINT: Record<KeyframePort, string> = {
  [FIRST_FRAME_PORT]: "拖首帧进来",
  [LAST_FRAME_PORT]: "拖尾帧进来",
};

const RATIO_HINT_MS = 4000;

function Shell({ kind, title, className = "", children }: { kind: string; title: ReactNode; className?: string; children: ReactNode }) {
  return (
    <div className={`node node-${kind} ${className}`}>
      <div className="node-title">{title}</div>
      {children}
    </div>
  );
}

const LAZY_IMAGE = { loading: "lazy", decoding: "async" } as const;

function Thumb({ absPath, alt, onOpen }: { absPath: string; alt: string; onOpen?: () => void }) {
  const port = useShell();
  const [missing, setMissing] = useState(false);
  useEffect(() => setMissing(false), [absPath]);
  return missing ? (
    <div className="thumb thumb-missing">图片缺失</div>
  ) : (
    <img className="thumb" {...LAZY_IMAGE} src={port.media.thumbUrl(absPath)} alt={alt} draggable={false} onError={() => setMissing(true)} onDoubleClick={onOpen} />
  );
}

function MissingAsset({
  nodeId,
  name,
  title,
  searchHint,
  pickHint,
}: {
  nodeId: string;
  name: string;
  title: string;
  searchHint: string;
  pickHint?: string;
}) {
  const { relocate } = useBoardActions();
  return (
    <div className="thumb thumb-missing nodrag" onClick={(e) => e.stopPropagation()}>
      <div>{title}</div>
      <div className="mono small">{name}</div>
      <div className="relocate">
        <HoverButton onClick={() => relocate(nodeId, "search")} info={textHoverInfo(searchHint)}>
          重新定位
        </HoverButton>
        {pickHint ? (
          <HoverButton onClick={() => relocate(nodeId, "pick")} info={textHoverInfo(pickHint)}>
            选文件…
          </HoverButton>
        ) : (
          <button onClick={() => relocate(nodeId, "pick")}>选文件…</button>
        )}
      </div>
    </div>
  );
}

function MissingImage({ nodeId, name }: { nodeId: string; name: string }) {
  return <MissingAsset nodeId={nodeId} name={name} title="图片缺失" searchHint="在数据根中快速查找对应原图" />;
}

function imageAspect(width: number | undefined, height: number | undefined): number | null {
  return width && height ? height / width : null;
}

function showImageToolbar(singleSelected: boolean, missing: boolean, readOnly: boolean): boolean {
  return singleSelected && !missing && !readOnly;
}

function showRegionMarks(selected: boolean, missing: boolean, marks: number[]): boolean {
  return !selected && !missing && marks.length > 0;
}

function ImageNodeToolbar({ id, visible }: { id: string; visible: boolean }) {
  const { previewNode, startRegionEdit, continueEditing } = useBoardActions();
  if (!visible) return null;
  return (
    <div className="image-node-toolbar nodrag nopan" role="toolbar" aria-label="图片快捷操作" onPointerDown={(e) => e.stopPropagation()}>
      <button type="button" className="image-node-action" onClick={() => startRegionEdit(id)}>
        <RegionIcon size={12} />
        <span>框选修改区域</span>
      </button>
      <button type="button" className="image-node-action" onClick={() => previewNode(id)}>
        放大预览
      </button>
      <button type="button" className="image-node-action" onClick={() => continueEditing(id)}>
        以此继续编辑
      </button>
    </div>
  );
}

function ImageNodeBody({
  id,
  absPath,
  name,
  missing,
  selected,
  aspect,
}: {
  id: string;
  absPath: string;
  name: string;
  missing: boolean;
  selected: boolean;
  aspect: number | null;
}) {
  const { previewNode } = useBoardActions();
  if (missing) return <MissingImage nodeId={id} name={name} />;
  return (
    <>
      {aspect !== null && <NodeResizer isVisible={selected} keepAspectRatio {...imageMinSize(aspect)} />}
      <Thumb absPath={absPath} alt={name} onOpen={() => previewNode(id)} />
    </>
  );
}

function ImageBadges({ badges }: { badges: string[] }) {
  if (badges.length === 0) return null;
  return (
    <div className="image-badges">
      {badges.map((b) => (
        <span key={b} className="badge">
          {b}
        </span>
      ))}
    </div>
  );
}

function ImageRegionMarks({ marks }: { marks: number[] }) {
  if (marks.length === 0) return null;
  return (
    <div className="image-region-marks" aria-label={`已框选 ${marks.length} 个区域`}>
      {marks.slice(0, 3).map((idx, k) => (
        <span key={`${idx}-${k}`} className="image-region-dot" style={{ background: regionCss(idx, 0.95) }} />
      ))}
      <span className="image-region-count">{marks.length}</span>
    </div>
  );
}

export function ImageNode({
  id,
  absPath,
  name,
  missing,
  selected,
  singleSelected = false,
  readOnly = false,
  regionMarks = [],
  width,
  height,
  className = "",
  badges,
  hover,
  children,
}: {
  id: string;
  absPath: string;
  name: string;
  missing: boolean;
  selected: boolean;
  singleSelected?: boolean;
  readOnly?: boolean;
  regionMarks?: number[];
  width: number | undefined;
  height: number | undefined;
  className?: string;
  badges: string[];
  hover: ReturnType<typeof useHover>;
  children: ReactNode;
}) {
  const aspect = imageAspect(width, height);
  return (
    <div className={`node node-image ${className}`} {...hover}>
      <ImageNodeToolbar id={id} visible={showImageToolbar(singleSelected, missing, readOnly)} />
      <ImageNodeBody id={id} absPath={absPath} name={name} missing={missing} selected={selected} aspect={aspect} />
      <ImageBadges badges={badges} />
      <ImageRegionMarks marks={showRegionMarks(selected, missing, regionMarks) ? regionMarks : []} />
      {children}
    </div>
  );
}

export const PromptNodeView = memo(function PromptNodeView({ data, width, height }: NodeProps<PromptFlowNode>) {
  const port = useShell();
  const { apply, setPromptDraft, takePromptFocus } = useBoardActions();
  const { node, recorded, autoFocus, draft: pending, portKind, guides, pulseTaskId = null } = data;
  const textarea = useRef<HTMLTextAreaElement>(null);
  const shown = !!width && !!height;
  useEffect(() => {
    if (autoFocus && shown && takePromptFocus(node.id)) textarea.current?.focus({ preventScroll: true });
  }, [autoFocus, shown, node.id, takePromptFocus]);
  const setPending = (text: string | null) => setPromptDraft(node.id, text);
  const [keep, setKeep] = useState(false);
  const [hoveredRegion, setHoveredRegion] = useState<string | null>(null);
  const source = pending ?? node.text;
  const [typedText, setTypedText] = useState<string | null>(null);
  useEffect(() => {
    if (typedText === source) setTypedText(null);
  }, [typedText, source]);
  const composing = useRef(false);
  const fork = () => {
    if (pending !== null) apply({ kind: "forkPrompt", promptId: node.id, text: pending });
    setPending(null);
    setTypedText(null);
  };
  const noFork = () => {
    if (pending !== null) apply({ kind: "editPrompt", promptId: node.id, text: pending });
    setPending(null);
    setTypedText(null);
    setKeep(true);
  };
  const cancelEdit = () => {
    setPending(null);
    setTypedText(null);
  };
  const holdFocus = (e: React.MouseEvent) => e.preventDefault();
  const change = (text: string, cursor: number | null = null) => {
    setTypedText(text);
    if (pending !== null || (recorded && !keep)) setPending(text);
    else apply({ kind: "editPrompt", promptId: node.id, text });
    if (cursor !== null) requestAnimationFrame(() => {
      const el = textarea.current;
      if (el) {
        el.focus();
        el.setSelectionRange(cursor, cursor);
      }
    });
  };
  const typed = (text: string) => {
    if (text !== source) change(text);
    else setTypedText(null);
  };
  const insertText = (tag: string) => {
    const el = textarea.current;
    const current = typedText ?? source;
    const start = el?.selectionStart ?? current.length;
    const end = el?.selectionEnd ?? start;
    change(current.slice(0, start) + tag + current.slice(end), start + tag.length);
  };
  const insertReference = (port: number) => insertText(`@图${port}`);
  const currentPrompt = typedText ?? source;
  const mentionsAnyRegion = /区域\s*\d+|region\s*\d+/i.test(currentPrompt);
  return (
    <Shell kind="prompt" title={portKind === "negative" ? "负向提示词" : "提示词"}>
      <textarea
        ref={textarea}
        className="nodrag nowheel prompt-text"
        value={typedText ?? source}
        placeholder="输入提示词…"
        onBlur={() => {
          setKeep(false);
          setTypedText(null);
        }}
        onCompositionStart={() => {
          composing.current = true;
        }}
        onCompositionEnd={(e) => {
          composing.current = false;
          typed(e.currentTarget.value);
        }}
        onKeyDown={(e) => {
          if (pending === null || composing.current) return;
          if (e.key === "Enter" && !e.shiftKey) {
            e.preventDefault();
            fork();
          } else if (e.key === "Escape") {
            cancelEdit();
          }
        }}
        onChange={(e) => {
          if (composing.current) setTypedText(e.target.value);
          else typed(e.target.value);
        }}
      />
      {guides.length > 0 && (
        <div className="reference-guide nodrag">
          {guides.length > 1 && <div className="muted small">此提示词供多个任务使用，图片编号按各任务的连接分别解释。</div>}
          {guides.map((guide) => {
            const activeRegions = guide.regionActive !== false
              ? guide.images.flatMap((image) =>
                  image.rects.map((_, k) => ({
                    key: `${guide.taskId}:${image.port}:${k}`,
                    index: (image.firstRegion ?? 0) + k,
                    label: `区域${(image.firstRegion ?? 0) + k + 1}`,
                  })),
                )
              : [];
            const isPulsing = pulseTaskId !== null && pulseTaskId === guide.taskId;
            return (
              <div key={guide.taskId} className="reference-guide-task">
                {guides.length > 1 && <div className="reference-guide-task-label">{guide.label}</div>}
                <div className="reference-guide-help">点击参考图或区域芯片，将引用插入提示词。</div>
                <div className="reference-guide-thumbs">
                  {guide.images.map((image) => (
                    <button key={`${guide.taskId}:${image.port}`} type="button" className="reference-guide-thumb" title={image.label} onMouseDown={holdFocus} onClick={() => insertReference(image.port)}>
                      {image.absPath && (
                        <span className="reference-guide-thumb-box">
                          <span className="reference-guide-thumb-stage">
                            <img {...LAZY_IMAGE} src={port.media.thumbUrl(image.absPath)} alt="" draggable={false} />
                            {image.rects.map((r, k) => {
                              const regionIdx = (image.firstRegion ?? 0) + k;
                              const rKey = `${guide.taskId}:${image.port}:${k}`;
                              const highlighted = hoveredRegion === rKey;
                              return (
                                <span
                                  key={k}
                                  className={`reference-guide-rect ${highlighted ? "reference-guide-rect-active" : ""}`}
                                  style={{
                                    left: `${r[0] * 100}%`,
                                    top: `${r[1] * 100}%`,
                                    width: `${(r[2] - r[0]) * 100}%`,
                                    height: `${(r[3] - r[1]) * 100}%`,
                                    borderColor: regionCss(regionIdx, 0.95),
                                    background: regionCss(regionIdx, highlighted ? 0.55 : 0.3),
                                  }}
                                />
                              );
                            })}
                          </span>
                        </span>
                      )}
                      <span className="reference-guide-port">图{image.port}</span>
                    </button>
                  ))}
                </div>
                {activeRegions.length > 0 && (
                  <div className={`reference-guide-chips ${isPulsing ? "reference-guide-chips-pulse" : ""}`}>
                    {activeRegions.map((chip) => (
                      <button
                        key={chip.key}
                        type="button"
                        className="reference-guide-chip"
                        onMouseDown={holdFocus}
                        onMouseEnter={() => setHoveredRegion(chip.key)}
                        onMouseLeave={() => setHoveredRegion((cur) => (cur === chip.key ? null : cur))}
                        onClick={() => insertText(chip.label)}
                      >
                        <span className="reference-guide-chip-dot" style={{ background: regionCss(chip.index, 0.95) }} />
                        <span>{chip.label}</span>
                      </button>
                    ))}
                  </div>
                )}
                {activeRegions.length > 0 && !mentionsAnyRegion && (
                  <div className="reference-guide-unmentioned" role="note">
                    尚未提及{activeRegions.map((r) => r.label).join(" / ")}，点击上方芯片即可插入
                  </div>
                )}
              </div>
            );
          })}
        </div>
      )}
      {pending !== null && (
        <div className="popover nodrag fork-choice" onMouseDown={holdFocus}>
          <div>下游任务已执行过，这次修改：</div>
          <HoverButton className="primary" onClick={fork} info={textHoverInfo("旧文本留在新提示词节点并连着已执行的任务；新文本留在这里（Enter）")}>
            断开并分叉
          </HoverButton>
          <HoverButton onClick={noFork} info={textHoverInfo("保持连线，下游任务需重新运行")}>
            不断开
          </HoverButton>
          <HoverButton onClick={cancelEdit} info={textHoverInfo("放弃这次修改（Esc）")}>
            取消编辑
          </HoverButton>
        </div>
      )}
      <Port kind={portKind} type="source" position={Position.Right} id="out" />
    </Shell>
  );
});

export const ReferenceNodeView = memo(function ReferenceNodeView({ data, selected, width, height }: NodeProps<ReferenceFlowNode>) {
  const { userRoot } = useBoardActions();
  const { node, rules, missing, singleSelected, readOnly, regionMarks } = data;
  const abs = resolveFromRoot(userRoot, node.path);
  const info = useImageInfo(abs);
  const { warnings, notes } = inputImageAdviceAll(info, rules);
  const hover = useHover(referenceHoverInfo({ node, image: info, missing, warnings, notes }));
  return (
    <ImageNode
      id={node.id}
      absPath={abs}
      name={node.display_name}
      missing={missing}
      selected={selected}
      singleSelected={singleSelected}
      readOnly={readOnly}
      regionMarks={regionMarks}
      width={width}
      height={height}
      className={warnings.length ? "node-warn" : ""}
      badges={info?.has_alpha ? ["透明"] : []}
      hover={hover}
    >
      <Port kind="image" type="source" position={Position.Right} id="out" />
    </ImageNode>
  );
});

function MissingVideo({ nodeId, name }: { nodeId: string; name: string }) {
  return (
    <MissingAsset
      nodeId={nodeId}
      name={name}
      title="视频缺失"
      searchHint="在数据根中快速查找对应视频"
      pickHint="手动选择本机视频文件导入并替换"
    />
  );
}

function VideoThumb({ nodeId, posterAbs, name }: { nodeId: string; posterAbs: string | null; name: string }) {
  const port = useShell();
  const { previewNode } = useBoardActions();
  const [posterBroken, setPosterBroken] = useState(false);
  useEffect(() => {
    setPosterBroken(false);
  }, [posterAbs]);
  const showPoster = posterAbs !== null && !posterBroken;
  return (
    <div className="thumb video-thumb" onDoubleClick={() => previewNode(nodeId)}>
      {showPoster ? (
        <img
          className="video-poster"
          src={port.media.thumbUrl(posterAbs)}
          alt={name}
          draggable={false}
          onError={() => setPosterBroken(true)}
        />
      ) : (
        <div className="video-poster-placeholder">
          <VideoIcon size={28} />
          <span className="small muted">{name}</span>
        </div>
      )}
      <button
        type="button"
        className="video-play-overlay nodrag"
        aria-label="播放预览"
        onClick={(e) => {
          e.stopPropagation();
          previewNode(nodeId);
        }}
      >
        <PlayIcon size={18} />
      </button>
    </div>
  );
}

function VideoResultNode({
  node,
  posterAbs,
  missing,
  selected,
  width,
  height,
  hover,
}: {
  node: ResultModel;
  posterAbs: string | null;
  missing: boolean;
  selected: boolean;
  width: number | undefined;
  height: number | undefined;
  hover: ReturnType<typeof useHover>;
}) {
  const aspect = width && height ? height / width : null;
  const duration = node.video?.duration_sec;
  const badges = ["视频", ...(duration != null ? [videoDurationLabel(duration)] : [])];
  return (
    <div className="node node-image node-video" {...hover}>
      {aspect !== null && !missing && <NodeResizer isVisible={selected} keepAspectRatio {...imageMinSize(aspect)} />}
      {missing ? <MissingVideo nodeId={node.id} name={node.file} /> : <VideoThumb nodeId={node.id} posterAbs={posterAbs} name={node.file} />}
      <div className="image-badges">
        {badges.map((b) => (
          <span key={b} className="badge">
            {b}
          </span>
        ))}
      </div>
      <Port kind="image" type="target" position={Position.Left} id="in" isConnectable={false} />
    </div>
  );
}

export const ResultNodeView = memo(function ResultNodeView({ data, selected, width, height }: NodeProps<ResultFlowNode>) {
  const { userRoot, table } = useBoardActions();
  const { node, rules, missing, singleSelected, readOnly, regionMarks } = data;
  const video = isVideoResult(node);
  const abs = resolveFromRoot(userRoot, node.path);
  const info = useImageInfo(video ? null : abs);
  const modelName = findModel(table, node.record.model)?.display_name ?? node.record.model;
  const { warnings, notes } = video ? { warnings: [], notes: [] } : inputImageAdviceAll(info, rules);
  const hover = useHover(resultHoverInfo({ node, modelName, image: info, missing, warnings, notes }));
  if (video) {
    const posterAbs = node.poster ? resolveFromRoot(userRoot, node.poster) : null;
    return <VideoResultNode node={node} posterAbs={posterAbs} missing={missing} selected={selected} width={width} height={height} hover={hover} />;
  }
  const badges = [
    ...(info?.has_alpha ? ["透明"] : []),
    ...(node.layer_count > 0 ? [`${node.layer_count} 图层`] : []),
  ];
  return (
    <ImageNode
      id={node.id}
      absPath={abs}
      name={node.file}
      missing={missing}
      selected={selected}
      singleSelected={singleSelected}
      readOnly={readOnly}
      regionMarks={regionMarks}
      width={width}
      height={height}
      className={warnings.length ? "node-warn" : ""}
      badges={badges}
      hover={hover}
    >
      <Port kind="image" type="target" position={Position.Left} id="in" isConnectable={false} />
      <Port kind="image" type="source" position={Position.Right} id="out" />
    </ImageNode>
  );
});

export function ModelOptions({ table, available, sourceModels }: { table: CapabilityTable; available: ModelCapability[]; sourceModels?: readonly AvailableSourceModel[] }) {
  if (sourceModels) {
    // 多来源：保持按「图片 · 旗舰 / 图片 · 经济 / 视频」分组，同上游模型在不同来源下并存并标出来源前缀；
    // 极速变体只在同来源的标准版也提供时折叠到速度开关。
    const visible = sourceModels.filter((entry) => !entry.model.speed_variant_of || !sourceModels.some((base) => base.sourcePrefix === entry.sourcePrefix && base.model.model_id === entry.model.speed_variant_of));
    return (
      <>
        {modelsByMediaAndTier(table).map((g) => {
          const entries = g.models.flatMap((m) => visible.filter((entry) => entry.model === m));
          return entries.length > 0 ? (
            <optgroup key={g.label} label={g.label}>
              {entries.map((entry) => (
                <option key={entry.id} value={entry.id}>
                  {entry.model.display_name} · {entry.sourcePrefix}
                </option>
              ))}
            </optgroup>
          ) : null;
        })}
      </>
    );
  }
  const ids = new Set(available.map((m) => m.model_id));
  return (
    <>
      {modelsByMediaAndTier(table).map((g) => {
        const models = g.models.filter((m) => ids.has(m.model_id) && (!m.speed_variant_of || !ids.has(m.speed_variant_of)));
        return (
          models.length > 0 && (
            <optgroup key={g.label} label={g.label}>
              {models.map((m) => (
                <option key={m.model_id} value={m.model_id}>
                  {m.display_name}
                </option>
              ))}
            </optgroup>
          )
        );
      })}
    </>
  );
}

function videoSpeedControlFor(
  table: CapabilityTable,
  availableIds: readonly string[],
  modelId: string,
  listed: boolean,
  onSelectModel: (nextModelId: string) => void,
  resolution?: string,
  qualified = false,
): { control: VideoSpeedControl | null; selectValue: string } {
  const pair = speedVariantPair(table, modelId);
  if (!pair) return { control: null, selectValue: modelId };
  const ids = new Set(availableIds);
  const baseId = qualified ? pair.baseId : pair.base.model_id;
  const fastId = qualified ? pair.fastId : pair.fast.model_id;
  const baseAvailable = ids.has(baseId);
  const fastAvailable = ids.has(fastId);
  const selectValue = listed && pair.isFast && baseAvailable ? baseId : modelId;
  const costCompare = videoSpeedCostCompare(pair.base, pair.fast, resolution);
  return {
    selectValue,
    control: {
      baseId,
      baseName: pair.base.display_name,
      baseAvailable,
      fastId,
      fastName: pair.fast.display_name,
      fastAvailable,
      isFast: pair.isFast,
      multiplierLabel: costCompare.multiplierLabel,
      baseRateLabel: costCompare.baseRateLabel,
      fastRateLabel: costCompare.fastRateLabel,
      onSelectModel,
    },
  };
}

function ModelPricingBlock({ model }: { model: ModelCapability }) {
  const lines = modelPricingLines(model);
  if (lines.length === 0) return null;
  return (
    <div className="model-pricing-info">
      <div>计费规则（参考）：</div>
      <ul>
        {lines.map((line) => (
          <li key={line}>{line}</li>
        ))}
      </ul>
    </div>
  );
}

function ModelTierRow({ model }: { model: ModelCapability }) {
  if (isVideoModel(model)) return null;
  return <div>模型档位：{model.tier ? TIER_LABELS[model.tier] : "未上架"}</div>;
}

function displaySourcePrefix(prefix: string): string {
  return prefix === DEFAULT_SOURCE_PREFIX ? `${DEFAULT_SOURCE_PREFIX}（内置团队网关）` : prefix;
}

function sourceLabelOf(modelId: string): string {
  try {
    return displaySourcePrefix(parseSourceModel(modelId).prefix);
  } catch {
    // 未知格式回落默认展示；与旧版只读裸 ID 时一致。
    return displaySourcePrefix(DEFAULT_SOURCE_PREFIX);
  }
}

function videoOf(model: ModelCapability) {
  return isVideoModel(model) ? model.video : null;
}

type ModelVideo = ReturnType<typeof videoOf>;

function maxReferencesOf(model: ModelCapability, video: ModelVideo): number {
  return video ? video.max_references : model.workflows.image_edit.max_references;
}

function ModelInfoCore(input: { model: ModelCapability; video: ModelVideo; sourceLabel: string; onClose(): void }) {
  const { model, video, sourceLabel, onClose } = input;
  return (
    <>
      <div className="popover-head">
        <strong>{model.display_name}</strong>
        <button className="link" onClick={onClose}>
          关闭
        </button>
      </div>
      <div className="mono muted">{model.model_id}</div>
      <div>模型来源：{sourceLabel}</div>
      <div>媒体类型：{MEDIA_TYPE_LABELS[mediaTypeOf(model)]}</div>
      <ModelTierRow model={model} />
      <div>参考图上限：{maxReferencesOf(model, video)}</div>
    </>
  );
}

function ModelInfoVideoDetails({ video }: { video: NonNullable<ModelVideo> }) {
  return (
    <>
      <div>分辨率档：{video.resolutions.join(" / ")}</div>
      <div>
        时长范围：{video.duration.min}–{video.duration.max} 秒{video.duration.supports_auto ? "（支持自动）" : ""}
      </div>
    </>
  );
}

function ModelInfoUntested({ items }: { items: readonly string[] }) {
  return (
    <>
      <div>暂不支持：</div>
      <ul>
        {items.map((u) => (
          <li key={u}>{u}</li>
        ))}
      </ul>
    </>
  );
}

function ModelInfoHelp({ url, openExternal }: { url: string; openExternal(url: string): void }) {
  return (
    <button className="link" onClick={() => openExternal(url)}>
      查看官方文档
    </button>
  );
}

export function ModelInfo({ modelId, onClose, triggerRef }: { modelId: string; onClose: () => void; triggerRef?: React.RefObject<HTMLElement | null> }) {
  const port = useShell();
  const { table } = useBoardActions();
  const popoverRef = useRef<HTMLDivElement>(null);
  const model = findModel(table, modelId);
  usePopoverDismiss(model !== undefined, onClose, popoverRef, triggerRef);
  if (!model) return null;
  const untested = untestedCapabilities(model);
  const video = videoOf(model);
  return (
    <div ref={popoverRef} className="popover nodrag">
      <ModelInfoCore model={model} video={video} sourceLabel={sourceLabelOf(modelId)} onClose={onClose} />
      {video && <ModelInfoVideoDetails video={video} />}
      <ModelPricingBlock model={model} />
      {untested.length > 0 && <ModelInfoUntested items={untested} />}
      {model.help_url && <ModelInfoHelp url={model.help_url} openExternal={(url) => port.ui.openExternal(url)} />}
    </div>
  );
}

function statusTimerDeps(status: TaskStatus): [TaskStatus["kind"], number | null, number | null] {
  return [
    status.kind,
    status.kind === "running" ? status.startedAt : null,
    status.kind === "backoff" ? status.retryAt : null,
  ];
}

function useStatusNow(status: TaskStatus): number {
  const [now, setNow] = useState(() => Date.now());
  const [kind, startedAt, retryAt] = statusTimerDeps(status);
  useEffect(() => {
    if (kind !== "running" && kind !== "backoff") return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [kind, startedAt, retryAt]);
  return now;
}

export function StatusBadge({ status }: { status: TaskStatus }) {
  const now = useStatusNow(status);
  switch (status.kind) {
    case "queued":
      return <span className="status status-queued">排队中</span>;
    case "failed":
      return <span className="status status-failed">失败 · {status.label}</span>;
    case "cancelled":
      return <span className="status status-queued">已取消</span>;
    case "interrupted":
      return <span className="status status-queued">已中断</span>;
    case "awaiting_resume":
      return (
        <span className="status status-queued" title={status.detail}>
          待配置 API 密钥续查
        </span>
      );
    case "backoff":
      return <span className="status status-backoff">网关限流，{Math.max(0, Math.ceil((status.retryAt - now) / 1000))} 秒后重试</span>;
    case "running": {
      const seconds = Math.max(0, Math.floor((now - status.startedAt) / 1000));
      return (
        <span className="status status-running">
          <span className="spinner" />
          执行中 {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, "0")}
        </span>
      );
    }
  }
}

function SummaryBadge({ text, detail, tone }: { text: string; detail: string | null; tone: SummaryTone }) {
  return (
    <span className={`status status-${tone.tone}`} title={detail ?? undefined}>
      {tone.spinning && <span className="spinner" />}
      {text}
    </span>
  );
}

function PortRow({
  id,
  label,
  children,
  className = "",
  connectable = true,
  kind,
  ...drag
}: { id: string; label: ReactNode; children?: ReactNode; className?: string; connectable?: boolean; kind: PortKind } & React.HTMLAttributes<HTMLDivElement>) {
  return (
    <div className={`port-row ${className}`} {...drag}>
      <Port kind={kind} type="target" position={Position.Left} id={id} isConnectable={connectable} />
      <span className="port-label">{label}</span>
      {children}
    </div>
  );
}

interface RatioInputProps {
  spec: SizeSpec;
  shown: string;
  draft: string | null;
  unsupported: boolean;
  disabled: boolean;
  open: boolean;
  input: { current: HTMLInputElement | null };
  discard: { current: boolean };
  initial: { current: string };
  setDraft: (text: string) => void;
  setOpen: (open: boolean) => void;
  setHint: (hint: string | null) => void;
  commit: () => void;
}

function RatioInput({ spec, shown, draft, unsupported, disabled, open, input, discard, initial, setDraft, setOpen, setHint, commit }: RatioInputProps) {
  return (
    <input
      ref={input}
      role="combobox"
      aria-label="宽高比"
      aria-expanded={open}
      aria-invalid={unsupported}
      className="nowheel"
      value={draft ?? shown}
      title={draft ?? shown}
      placeholder="W:H"
      disabled={disabled}
      spellCheck={false}
      onFocus={(e) => {
        initial.current = ratioFocusText(spec);
        setDraft(initial.current);
        setHint(null);
        const el = e.currentTarget;
        requestAnimationFrame(() => el.select());
      }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        else if (e.key === "Escape") {
          discard.current = true;
          e.currentTarget.blur();
        } else if (e.key === "ArrowDown") setOpen(true);
      }}
    />
  );
}

function RatioPresets({ ratios, spec, autoText, open, disabled, onPick }: { ratios: string[]; spec: SizeSpec; autoText: string; open: boolean; disabled: boolean; onPick: (value: string) => void }) {
  if (!open || disabled) return null;
  return (
    <ul className="ratio-combo-list nowheel" role="listbox" aria-label="宽高比预设" onMouseDown={(e) => e.preventDefault()}>
      {[AUTO_RATIO, ...ratios].map((r) => {
        const selected = ratioPresetSelected(r, spec);
        return (
          <li key={r} role="option" aria-selected={selected} className={selected ? "selected" : ""} onClick={() => onPick(r)}>
            {ratioPresetLabel(r, spec, autoText)}
          </li>
        );
      })}
    </ul>
  );
}

export function RatioCombo({
  rule,
  spec,
  ratios,
  unsupported,
  disabled,
  onPick,
}: {
  rule: SizeRule;
  spec: SizeSpec;
  ratios: string[];
  unsupported: boolean;
  disabled: boolean;
  onPick: (value: string) => void;
}) {
  const [draft, setDraft] = useState<string | null>(null);
  const [open, setOpen] = useState(false);
  const [hint, setHint] = useState<string | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const discard = useRef(false);
  const initial = useRef("");
  useEffect(() => {
    if (!disabled) return;
    setDraft(null);
    setOpen(false);
  }, [disabled]);
  useEffect(() => {
    if (hint === null) return;
    const timer = setTimeout(() => setHint(null), RATIO_HINT_MS);
    return () => clearTimeout(timer);
  }, [hint]);
  const shown = ratioComboText(rule, spec, unsupported);
  const commit = () => {
    const result = commitRatioDraft(rule, spec, draft, initial.current, discard.current);
    discard.current = false;
    setDraft(null);
    setOpen(false);
    if (result === null) return;
    if (result.hint !== null) setHint(result.hint);
    if (result.ratio !== null) onPick(result.ratio);
  };
  const pick = (value: string) => {
    discard.current = document.activeElement === input.current;
    input.current?.blur();
    setOpen(false);
    setHint(null);
    if (ratioPickChanges(value, spec)) onPick(value);
  };
  return (
    <div className={ratioComboClass(unsupported)}>
      <RatioInput
        spec={spec}
        shown={shown}
        draft={draft}
        unsupported={unsupported}
        disabled={disabled}
        open={open}
        input={input}
        discard={discard}
        initial={initial}
        setDraft={setDraft}
        setOpen={setOpen}
        setHint={setHint}
        commit={commit}
      />
      <button
        className="icon ratio-combo-toggle"
        aria-label="宽高比预设"
        tabIndex={-1}
        disabled={disabled}
        onMouseDown={(e) => e.preventDefault()}
        onClick={() => {
          input.current?.focus();
          setOpen((v) => !v);
        }}
      >
        <ChevronDownIcon size={12} />
      </button>
      <RatioPresets ratios={ratios} spec={spec} autoText={shown} open={open} disabled={disabled} onPick={pick} />
      {hint !== null && (
        <div className="ratio-combo-hint" role="status">
          {hint}
        </div>
      )}
    </div>
  );
}

function commitLayerCount(draft: string | null, current: number, rule: { min: number; max: number }): number | null {
  const trimmed = draft?.trim() ?? "";
  const parsed = trimmed === "" ? NaN : Number(trimmed);
  if (!Number.isFinite(parsed)) return null;
  const next = Math.min(rule.max, Math.max(rule.min, Math.trunc(parsed)));
  return next === current ? null : next;
}

/** 自定义宽高输入 → 保存值：空 / 非数字记为 null（由 size.ts 标红阻止提交），其余原样保存以便给出具体原因。 */
function dimensionInputValue(raw: string): number | null {
  if (raw.trim() === "") return null;
  const value = Number(raw);
  return Number.isFinite(value) ? value : null;
}

export function LayerCountInput({
  value,
  rule,
  disabled,
  onCommit,
}: {
  value: number | undefined;
  rule: { min: number; max: number; default: number };
  disabled: boolean;
  onCommit: (count: number) => void;
}) {
  const current = value ?? rule.default;
  const [draft, setDraft] = useState<string | null>(null);
  const draftRef = useRef<string | null>(null);
  const updateDraft = (next: string | null) => {
    draftRef.current = next;
    setDraft(next);
  };
  useEffect(() => {
    if (disabled) updateDraft(null);
  }, [disabled]);
  const commit = () => {
    const next = commitLayerCount(draftRef.current, current, rule);
    updateDraft(null);
    if (next !== null) onCommit(next);
  };
  return (
    <input
      type="number"
      aria-label="图层数量"
      className="layer-count nowheel"
      min={rule.min}
      max={rule.max}
      value={draft ?? String(current)}
      title={`拆分出的图层张数，${rule.min}–${rule.max}，缺省 ${rule.default}`}
      disabled={disabled}
      onChange={(e) => updateDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        else if (e.key === "Escape") {
          updateDraft(null);
          e.currentTarget.blur();
        }
      }}
    />
  );
}

function CountField({ count, limit, disabled, onPick }: { count: number; limit: number; disabled: boolean; onPick: (count: number) => void }) {
  const options = Array.from({ length: Math.max(1, limit) }, (_, i) => i + 1);
  return (
    <div className="field count-field nodrag">
      <span className="field-label">份数</span>
      <select aria-label="份数" value={count} disabled={disabled} onChange={(e) => onPick(Number(e.target.value))}>
        {options.map((n) => (
          <option key={n} value={n}>{n}</option>
        ))}
        {count > options.length && <option value={count}>{count}</option>}
      </select>
    </div>
  );
}

function activeTaskCost(locked: boolean, action: string, input: EstimateTaskCostInput): TaskCostEstimate | null {
  if (locked || action !== "run") return null;
  return estimateTaskCost(input);
}

function TaskCostMetaBadge({ cost }: { cost: TaskCostEstimate | null }) {
  if (!cost?.nodeMeta) return null;
  return <span className={cost.isHighCost ? "task-cost-meta task-cost-high" : "task-cost-meta"}>{cost.nodeMeta}</span>;
}

function TaskActionsRow({ run, cost, onRun }: { run: MenuItem; cost: TaskCostEstimate | null; onRun: () => void }) {
  const cls = cost?.nodeMeta ? "task-actions task-actions-priced nodrag" : "task-actions nodrag";
  return (
    <div className={cls}>
      <TaskCostMetaBadge cost={cost} />
      <HoverButton className="primary task-run-btn" disabled={run.disabledReason !== null} info={actionHoverInfo(run)} onClick={onRun}>
        <PlayIcon /> {run.label}
        {cost && (
          <>
            {" "}
            <span className="task-run-cost">{cost.buttonText}</span>
          </>
        )}
      </HoverButton>
    </div>
  );
}

function readOnlyPillView(rectCount: number) {
  return {
    label: rectCount > 0 ? `${rectCount} 区域` : "只读",
    hint: ARCHIVE_TEXT.readOnly,
    disabled: true,
    showDots: false,
    cls: "port-region-locked",
  };
}

function unsupportedPillView(rectCount: number) {
  const hasStashed = rectCount > 0;
  return {
    label: hasStashed ? `已暂存(${rectCount})` : "不支持框选",
    hint: hasStashed ? `当前模型不支持框选修改区域；已暂存 ${rectCount} 个区域，切回支持模型即可恢复` : "当前模型不支持框选修改区域",
    disabled: false,
    showDots: false,
    cls: "port-region-unsupported",
  };
}

function editablePillView(rectCount: number) {
  const hasRects = rectCount > 0;
  return {
    label: hasRects ? `${rectCount} 区域` : "框选",
    hint: hasRects ? `已框选 ${rectCount} 个修改区域，点击修改` : "在放大预览里框出希望模型修改的位置",
    disabled: false,
    showDots: hasRects,
    cls: "",
  };
}

function portRegionPillView(unsupported: boolean, locked: boolean, readOnly: boolean, rectCount: number) {
  if (readOnly) return readOnlyPillView(rectCount);
  if (unsupported) return unsupportedPillView(rectCount);
  if (locked) return { label: "已锁定", hint: "任务排队 / 执行中，不能修改区域", disabled: true, showDots: false, cls: "port-region-locked" };
  return editablePillView(rectCount);
}

export const TaskNodeView = memo(function TaskNodeView({ data }: NodeProps<TaskFlowNode>) {
  const port = useShell();
  const { table, apply, switchModel, switchVideoMode, availableModels, availableSourceModels, concurrency, editRegion, previewNode, perform } = useBoardActions();
  const { node, ports, view, locked, readOnly = false, workflow, chained, sendPlan, requestPreview, slots, regionRender, hasPositive, status, summary, expanded, run } = data;
  const keyframeSlots = data.keyframeSlots ?? [];
  const filledImages = slots.filter((s) => s.kind === "image").length;
  const filledKeyframes = keyframeSlots.filter((s) => s.filled !== null).length;
  const hasImages = filledImages > 0 || filledKeyframes > 0;
  const hasRegions = slots.some((s) => s.kind === "overlay" || s.rects.length > 0);
  const { reasons, warnings, unreferenced, toggles } = view;
  const [infoOpen, setInfoOpen] = useState(false);
  const [promptPreviewOpen, setPromptPreviewOpen] = useState(false);
  const [debugOpen, setDebugOpen] = useState(false);
  const infoButtonRef = useRef<HTMLButtonElement>(null);
  const [dragFrom, setDragFrom] = useState<number | null>(null);
  const updateInternals = useUpdateNodeInternals();
  const model = findModel(table, node.model);
  const videoModel = isVideoModel(model);
  const layerMaxImages = !videoModel && node.layer_decomposition && model ? layerMaxImagesRuleOf(model, workflow) : null;
  const ocrSupported = !videoModel && model !== undefined && textRecognitionSupported(model, workflow);
  const rule = videoModel ? undefined : model?.workflows[workflow].size_rule;
  const modelLabel = view.model.label;
  const listed = view.model.state === "ok";
  const sourced = availableSourceModels !== undefined;
  let selectedModelId = node.model;
  if (sourced) {
    try { selectedModelId = canonicalSourceModel(node.model); } catch { selectedModelId = node.model; }
  }
  const availableIds = sourced ? availableSourceModels.map((entry) => entry.id) : availableModels.map((m) => m.model_id);
  const onPickModel = (nextModelId: string) => (switchModel ? switchModel(node.id, nextModelId) : apply({ kind: "setModel", taskId: node.id, model: nextModelId }));
  const { control: videoSpeed, selectValue: selectModelValue } = videoSpeedControlFor(
    table,
    availableIds,
    selectedModelId,
    listed,
    onPickModel,
    node.video?.resolution,
    sourced,
  );

  const [dropTo, setDropTo] = useState<number | null>(null);
  useEffect(() => {
    if (dragFrom === null) return;
    const targetAt = (e: PointerEvent) => {
      const row = document.elementFromPoint(e.clientX, e.clientY)?.closest<HTMLElement>("[data-port-index]");
      if (!row || row.closest(".react-flow__node")?.getAttribute("data-id") !== node.id) return null;
      const to = Number(row.dataset.portIndex);
      return to === dragFrom ? null : to;
    };
    const move = (e: PointerEvent) => {
      const to = targetAt(e);
      setDropTo(to);
      document.body.dataset.portDrag = to === null ? "none" : "ok";
    };
    const up = (e: PointerEvent) => {
      const to = targetAt(e);
      if (to !== null) apply({ kind: "moveImagePort", taskId: node.id, from: dragFrom, to });
      setDragFrom(null);
    };
    document.body.dataset.portDrag = "none";
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      delete document.body.dataset.portDrag;
      setDropTo(null);
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, [dragFrom, node.id, apply]);

  const previewLen = promptPreviewOpen ? (sendPlan?.text.length ?? 0) : -1;
  const kfSig = keyframeSlots.map((s) => `${s.port}:${s.filled?.label ?? ""}`).join(",");
  const portSignature = `${expanded}|${node.model}|${videoModel}|${ports.videoMode ?? ""}|${ports.keyframePorts}|${node.layer_decomposition}|${ports.layerDecomposition}|${ports.transparentBackground}|${ports.negative}|${ports.imageSlots}|${hasPositive}|${chained}|${hasRegions}|${previewLen}|${kfSig}|${slots.map((s) => `${s.kind}:${s.port}:${s.userPort}:${s.label}`).join(",")}`;
  useEffect(() => updateInternals(node.id), [portSignature, node.id, updateInternals]);

  const tiers = rule ? sizeTiersOf(rule) : [];
  const tier = node.size_spec.tier;
  const ratios = rule && tier ? ratiosForSizeTier(rule, tier) : [];
  const isAuto = isAutoRatio(node.size_spec);
  const gptCustom = !videoModel && isGptImageShape(model);
  const setTier = (next: string) => {
    if (gptCustom && next === "") {
      // 选「自定义」时以当前解析出的像素为起点，用户可继续改成任意合法宽高。
      const seed = view.size;
      apply({ kind: "setCustomSize", taskId: node.id, width: seed?.width ?? node.size_spec.width, height: seed?.height ?? node.size_spec.height });
      return;
    }
    apply({ kind: "setTier", taskId: node.id, tier: next });
  };
  const setCustomWidth = (raw: string) =>
    apply({ kind: "setCustomSize", taskId: node.id, width: dimensionInputValue(raw), height: node.size_spec.height });
  const setCustomHeight = (raw: string) =>
    apply({ kind: "setCustomSize", taskId: node.id, width: node.size_spec.width, height: dimensionInputValue(raw) });
  const pixels = view.size;
  const ratioUnsupported = view.ratioUnsupported;
  const hasError = reasons.some((r) => r.category === "error");
  const setRatio = (next: string) => apply({ kind: "setRatio", taskId: node.id, ratio: next === AUTO_RATIO ? null : next });
  const ratioNote = rule && node.size_spec.ratio !== null ? (isAuto ? autoRatioLabel(rule, node.size_spec) : ratioText(rule, node.size_spec.ratio)) : null;
  const paramsSummary = taskParamsSummary(node, model, { hasImages, chained, hasRegions });
  const hover = useHover(taskHoverInfo({ modelName: modelLabel, sizeSpec: node.size_spec, ratioNote, showSize: !videoModel, paramsSummary, reasons, warnings, status }));
  const sendSummary = expanded ? null : paramsSummary;
  const copyPayload = (json: string) => void port.media.copyText(json).catch(() => {});
  const target = { kind: "node", nodeId: node.id } as const;
  const cost = activeTaskCost(locked, run.action, {
    task: node,
    model,
    workflow,
    size: pixels,
    sentImageCount: slots.length,
    concurrency,
  });

  return (
    <div className={`node node-task ${hasError ? "node-error" : ""}`} {...hover}>
      <div className="node-title task-title">
        <HoverButton
          className="icon nodrag expand-toggle"
          aria-expanded={expanded}
          aria-label={expanded ? "收起" : "展开"}
          info={textHoverInfo(expanded ? "收起参数" : "展开参数")}
          onClick={() => perform("toggleSettings", target)}
        >
          {expanded ? <ChevronDownIcon size={14} /> : <ChevronRightIcon size={14} />}
        </HoverButton>
        <span>
          生成任务
          <span className="muted">
            {videoModel ? ` · 视频生成 · ${videoModeLabel(ports.videoMode ?? "keyframe")}` : workflow === "image_edit" ? " · 图片编辑" : " · 文生图"}
          </span>
        </span>
        {summary ? <SummaryBadge {...summary} /> : status && <StatusBadge status={status} />}
      </div>

      {expanded ? (
        <>
          <div className="field nodrag">
            <span className="field-label">模型</span>
            <select
              value={selectModelValue}
              onChange={(e) => onPickModel(e.target.value)}
              disabled={locked}
              aria-label="模型"
            >
              {!listed && <option disabled value={selectedModelId}>{modelLabel}</option>}
              <ModelOptions table={table} available={availableModels} sourceModels={availableSourceModels} />
            </select>
            <HoverButton ref={infoButtonRef} className="icon" aria-label="模型说明" info={textHoverInfo("模型说明")} onClick={() => setInfoOpen((v) => !v)} disabled={!model}>
              <InfoIcon />
            </HoverButton>
          </div>
          <TaskRequestParams node={node} model={model} locked={locked} apply={apply} />
          {infoOpen && <ModelInfo modelId={node.model} onClose={() => setInfoOpen(false)} triggerRef={infoButtonRef} />}

          {(ports.layerDecomposition || ports.transparentBackground) && (
            <div className="toggles nodrag">
              {ports.layerDecomposition && (
                <label>
                  <input
                    type="checkbox"
                    checked={node.layer_decomposition}
                    disabled={locked || (!toggles.layerDecomposition.canEnable && !node.layer_decomposition)}
                    onChange={(e) => apply({ kind: "setTaskFlag", taskId: node.id, flag: "layer_decomposition", value: e.target.checked })}
                  />
                  拆分图层
                </label>
              )}
              {ocrSupported && (
                <label className={node.layer_decomposition ? "" : "disabled"}>
                  <input
                    type="checkbox"
                    checked={node.layer_text_recognition === true}
                    disabled={locked || !node.layer_decomposition}
                    onChange={(e) => apply({ kind: "setTaskFlag", taskId: node.id, flag: "layer_text_recognition", value: e.target.checked })}
                  />
                  文字识别
                  {!node.layer_decomposition && <span className="muted">（{ports.layerDecomposition ? "需先打开拆分图层" : "暂不可用"}）</span>}
                </label>
              )}
              {ports.transparentBackground && (
                <label className={!toggles.transparentBackground.canEnable && !node.transparent_background ? "disabled" : ""}>
                  <input
                    type="checkbox"
                    checked={node.transparent_background}
                    disabled={locked || (!toggles.transparentBackground.canEnable && !node.transparent_background)}
                    onChange={(e) => apply({ kind: "setTaskFlag", taskId: node.id, flag: "transparent_background", value: e.target.checked })}
                  />
                  透明背景{toggles.transparentBackground.hint && <span className="muted">（{toggles.transparentBackground.hint}）</span>}
                </label>
              )}
            </div>
          )}
          <TaskPromptAssembly
            node={node}
            model={model}
            locked={locked}
            chained={chained}
            imageCount={filledImages}
            hasRegions={hasRegions}
            sendPlan={sendPlan}
            previewOpen={promptPreviewOpen}
            onTogglePreview={() => setPromptPreviewOpen((v) => !v)}
            apply={apply}
          />
        </>
      ) : (
        <div className="task-summary">
          <div>{modelLabel}</div>
          {sendSummary && <div className="task-summary-meta muted small">{sendSummary}</div>}
        </div>
      )}

      {videoModel ? (
        <VideoParamsFields
          node={node}
          video={model.video}
          hasImages={hasImages}
          locked={locked}
          speed={videoSpeed}
          apply={apply}
          onSwitchMode={(mode) =>
            switchVideoMode ? switchVideoMode(node.id, mode) : apply({ kind: "setVideoParams", taskId: node.id, patch: { mode } })
          }
        />
      ) : node.layer_decomposition && isFlashShape(model) ? (
        <div className="field size-field nodrag">
          <select aria-label="图层尺寸" value={node.layer_size ?? "auto"} disabled={locked} onChange={(e) => isLayerSize(e.target.value) && apply({ kind: "setLayerSize", taskId: node.id, size: e.target.value })}>
            {LAYER_SIZES.map((s) => <option key={s} value={s}>{s === "auto" ? "自动" : s}</option>)}
          </select>
          <span className="muted small" title="auto：适中尺寸保持原样，过小升至 1K，过大缩至 2K">底图跟随输入，图层跟随元素</span>
          {layerMaxImages && (
            <LayerCountInput
              value={node.layer_max_images}
              rule={layerMaxImages}
              disabled={locked}
              onCommit={(count) => apply({ kind: "setLayerMaxImages", taskId: node.id, count })}
            />
          )}
        </div>
      ) : <div className="field size-field nodrag">
        <select value={tier ?? ""} onChange={(e) => setTier(e.target.value)} aria-label="分辨率档" disabled={locked}>
          {gptCustom && <option value="">自定义</option>}
          {tier !== null && !tiers.includes(tier) && <option value={tier}>{tier}（不支持）</option>}
          {!gptCustom && tier === null && <option value="">自定义</option>}
          {tiers.map((t) => (
            <option key={t} value={t}>{t}</option>
          ))}
        </select>
        {gptCustom && tier === null ? (
          <span className="custom-size-inputs">
            <input
              type="number"
              className="nowheel"
              aria-label="宽度"
              placeholder="宽"
              min={1}
              max={rule?.custom?.max_edge ?? 3840}
              step={rule?.custom?.step ?? 16}
              title="自定义宽度（像素）"
              value={node.size_spec.width ?? ""}
              disabled={locked}
              onChange={(e) => setCustomWidth(e.target.value)}
            />
            <span className="muted" aria-hidden="true">×</span>
            <input
              type="number"
              className="nowheel"
              aria-label="高度"
              placeholder="高"
              min={1}
              max={rule?.custom?.max_edge ?? 3840}
              step={rule?.custom?.step ?? 16}
              title="自定义高度（像素）"
              value={node.size_spec.height ?? ""}
              disabled={locked}
              onChange={(e) => setCustomHeight(e.target.value)}
            />
          </span>
        ) : rule && rule.custom !== null && tier !== null ? (
          <RatioCombo rule={rule} spec={node.size_spec} ratios={ratios} unsupported={ratioUnsupported} disabled={locked} onPick={setRatio} />
        ) : (
          <select
            className={ratioUnsupported ? "ratio-unsupported" : ""}
            value={isAuto ? AUTO_RATIO : (node.size_spec.ratio ?? "")}
            onChange={(e) => setRatio(e.target.value)}
            aria-label="宽高比"
            disabled={locked || tier === null}
          >
            {rule && <option value={AUTO_RATIO}>{isAuto ? autoRatioLabel(rule, node.size_spec) : "自动"}</option>}
            {!isAuto && node.size_spec.ratio !== null && !ratios.includes(node.size_spec.ratio) && (
              <option value={node.size_spec.ratio}>{node.size_spec.ratio}（不支持）</option>
            )}
            {ratios.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        )}
        {pixels && (
          <span className="size-pixels" aria-label="发送像素">
            {pixels.width}×{pixels.height}
          </span>
        )}
      </div>}

      <CountField count={taskCount(node)} limit={concurrency} disabled={locked} onPick={(count) => apply({ kind: "setCount", taskId: node.id, count })} />

      <div className="ports">
        <PortRow id="positive" kind="positive" label={ports.negative ? "正向提示词" : "提示词"} className={hasPositive ? "" : "port-required"} connectable={!locked}>
          {!hasPositive && <span className="port-hint">拖提示词进来</span>}
        </PortRow>
        {ports.negative && <PortRow id="negative" kind="negative" label="负向提示词" connectable={!locked} />}
        {ports.keyframePorts &&
          keyframeSlots.map((kf) => (
            <PortRow
              key={kf.port}
              id={kf.port}
              kind="image"
              connectable={!locked}
              className={`nodrag ${kf.filled ? "port-filled" : "port-empty"}`}
              label={kf.label}
              title={kf.filled?.label}
            >
              {kf.filled ? (
                kf.filled.absPath && (
                  <HoverButton
                    className="port-thumb nodrag"
                    aria-label="放大预览"
                    info={portThumbHoverInfo(kf.filled.label, "放大预览")}
                    onPointerDown={(e) => e.stopPropagation()}
                    onClick={() => kf.edgeRef && previewNode(kf.edgeRef.from[0])}
                  >
                    <img {...LAZY_IMAGE} src={port.media.thumbUrl(kf.filled.absPath)} alt={kf.filled.label} draggable={false} />
                  </HoverButton>
                )
              ) : (
                <span className="port-hint">{KEYFRAME_EMPTY_HINT[kf.port]}</span>
              )}
            </PortRow>
          ))}
        {slots.map((slot) => {
          if (slot.kind === "overlay") {
            return (
              <PortRow
                key={`overlay-${slot.port}`}
                id={`overlay:${slot.port}`}
                kind="image"
                connectable={false}
                className="nodrag port-overlay"
                label={`↳ 图${slot.userPort} 的叠加图`}
              >
                <HoverSpan className="muted small" info={textHoverInfo(`叠加图由系统按图${slot.userPort} 的区域指示自动生成，发送时紧随原图；不占「图N」序号，但占 1 个参考图名额；不可重排、不可断开`)}>
                  自动生成 · 占 1 个名额
                </HoverSpan>
              </PortRow>
            );
          }
          const i = slot.handleIndex!;
          const unsupportedRegion = regionRender === null;
          const pill = portRegionPillView(unsupportedRegion, locked, readOnly, slot.rects.length);
          return (
            <PortRow
              key={`image-${i}`}
              id={`${IMAGE_PORT_PREFIX}${i}`}
              kind="image"
              connectable={!locked}
              className={`nodrag port-filled ${unreferenced.includes(slot.userPort) ? "port-unreferenced" : ""} ${dragFrom === i ? "port-dragging" : ""} ${dropTo === i ? "port-drop" : ""}`}
              label={`图${slot.userPort}`}
              title={slot.label}
              data-port-index={i}
              onPointerDown={(e) => {
                if (locked || e.button !== 0 || (e.target as HTMLElement).closest(".react-flow__handle, button")) return;
                e.preventDefault();
                setDragFrom(i);
              }}
            >
              {slot.absPath && (
                <HoverButton
                  className="port-thumb nodrag"
                  aria-label="放大预览"
                  info={portThumbHoverInfo(slot.label, "放大预览")}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => slot.edgeRef && previewNode(slot.edgeRef.from[0])}
                >
                  <img {...LAZY_IMAGE} src={port.media.thumbUrl(slot.absPath)} alt={slot.label} draggable={false} />
                  {slot.rects.map((r, k) => (
                    <span
                      key={k}
                      className="port-thumb-rect"
                      style={{ left: `${r[0] * 100}%`, top: `${r[1] * 100}%`, width: `${(r[2] - r[0]) * 100}%`, height: `${(r[3] - r[1]) * 100}%`, background: regionCss(slot.firstRegion + k, 0.5), borderColor: regionCss(slot.firstRegion + k, 0.9) }}
                      title={`区域${slot.firstRegion + k + 1}`}
                    />
                  ))}
                </HoverButton>
              )}
              {slot.edgeRef && (
                <HoverButton
                  className={`port-region port-region-pill ${pill.cls}`}
                  aria-label={unsupportedRegion || readOnly ? pill.label : "框选修改区域"}
                  disabled={pill.disabled}
                  info={textHoverInfo(pill.hint)}
                  onPointerDown={(e) => e.stopPropagation()}
                  onClick={() => editRegion(node.id, slot.edgeRef!)}
                >
                  {pill.showDots ? (
                    <span className="port-region-dots">
                      {slot.rects.slice(0, 3).map((_, k) => (
                        <span key={k} className="port-region-dot" style={{ background: regionCss(slot.firstRegion + k, 0.95) }} />
                      ))}
                    </span>
                  ) : (
                    <RegionIcon size={12} />
                  )}
                  <span>{pill.label}</span>
                </HoverButton>
              )}
              {!locked && (
                <HoverSpan className="grip" info={textHoverInfo("拖动调整参考图顺序")}>
                  <GripIcon />
                </HoverSpan>
              )}
            </PortRow>
          );
        })}
        {ports.imageSlots > filledImages && (
          <PortRow id={`${IMAGE_PORT_PREFIX}${filledImages}`} kind="image" connectable={!locked} className="nodrag port-empty" label={`图${filledImages + 1}`}>
            <span className="port-hint">拖图进来</span>
          </PortRow>
        )}
      </div>

      {expanded && (
        <TaskDebugDetails
          node={node}
          model={model}
          locked={locked}
          chained={chained}
          preview={requestPreview}
          open={debugOpen}
          onToggle={() => setDebugOpen((v) => !v)}
          onCopy={copyPayload}
          apply={apply}
        />
      )}
      {expanded && reasons.length > 0 && (
        <ul className={hasError ? "error-list" : "hint-list"}>
          {reasons.map((r) => (
            <li key={`${r.kind}:${r.text}`}>{r.text}</li>
          ))}
        </ul>
      )}
      {expanded && warnings.length > 0 && (
        <ul className="warn-list">
          {warnings.map((w) => (
            <li key={w}>{w}</li>
          ))}
        </ul>
      )}
      {expanded && status?.kind === "cancelled" && status.gatewayMayContinue && <div className="muted small">{CANCELLED_HINT}</div>}
      <TaskActionsRow run={run} cost={cost} onRun={() => perform(run.action, target)} />
      <Port kind="image" type="source" position={Position.Right} id="result" isConnectable={false} />
    </div>
  );
});

export const nodeTypes = {
  prompt: PromptNodeView,
  reference: ReferenceNodeView,
  task: TaskNodeView,
  result: ResultNodeView,
};
