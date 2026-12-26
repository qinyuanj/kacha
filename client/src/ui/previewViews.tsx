// 预览弹窗头部、底部、舞台与图层侧栏组件。
import { MAX_REGIONS, regionCss } from "../core/overlay";
import type { LayerRecord } from "../core/taskDir";
import { videoDurationLabel } from "../core/video";
import type { ImageInfo } from "../shell/port";
import type { RegionTarget, VideoPreviewMeta } from "./PreviewDialog";
import {
  alphaBadgeText, baseImageAlt, baseImagePath, canEditRegion, editToggleText, editToggleTitle, exportOneLabel, layerName,
  layerOcrStyles, layerOcrText, layerStyleOf, overRegionLimit, pickedLayerIndex, previewRectClassName, previewRectStyle,
  targetKeyOf, targetLabel, targetStatusBadge, targetTabClassName, type Rect01, type RegionMode,
} from "./previewLogic";

export interface PreviewLayer { record: LayerRecord; absPath: string }
const CORNERS = ["nw", "ne", "sw", "se"] as const;

export function VideoPreviewHeader({ title, onClose }: { title: string; onClose(): void }) {
  return (
    <div className="modal-head">
      <h2>{title}</h2>
      <span className="badge">视频</span>
      <button className="link" onClick={onClose}>关闭</button>
    </div>
  );
}

export function VideoPreviewFooter({ onClose }: { onClose(): void }) {
  return (
    <div className="modal-foot">
      <span className="muted modal-foot-note" />
      <button onClick={onClose}>关闭</button>
    </div>
  );
}

function RegionModeSelect({ value, onChange }: { value: RegionMode; onChange(mode: RegionMode): void }) {
  return (
    <label className="small">区域表达
      <select aria-label="区域表达" value={value} onChange={(e) => onChange(e.target.value as RegionMode)}>
        <option value="overlay">高亮叠加</option><option value="bbox">坐标框</option><option value="point">坐标点（框中心）</option>
      </select>
    </label>
  );
}

function OutlineToggle({ checked, onChange }: { checked: boolean; onChange(show: boolean): void }) {
  return (
    <label className="small" title="本次编辑框选的修改区域（只读）">
      <input type="checkbox" checked={checked} onChange={(e) => onChange(e.target.checked)} />区域轮廓
    </label>
  );
}

interface PreviewHeaderProps {
  title: string; editing: RegionTarget | null; activeTarget: RegionTarget | null; targets: RegionTarget[];
  regionMode: RegionMode; onRegionMode(mode: RegionMode): void;
  onToggleEdit(): void; onSelectTarget(target: RegionTarget): void;
  solo: number | null; showOutlines: boolean; onShowOutlines(show: boolean): void; outlineCount: number; onClose(): void;
}

function EditRegionBadge({ editing }: { editing: RegionTarget | null }) {
  if (editing === null) return null;
  return <span className="badge">编辑区域：{editing.label}</span>;
}

function SoloBadge({ solo }: { solo: number | null }) {
  if (solo === null) return null;
  return <span className="badge">单层：图层{solo + 1}</span>;
}

function EditOutlineControl({ visible, checked, onChange }: { visible: boolean; checked: boolean; onChange(show: boolean): void }) {
  if (!visible) return null;
  return <OutlineToggle checked={checked} onChange={onChange} />;
}

function EditRegionButton(props: {
  editing: RegionTarget | null; activeTarget: RegionTarget | null; targets: RegionTarget[]; canEdit: boolean; onToggleEdit(): void;
}) {
  if (props.targets.length === 0) return null;
  return (
    <button
      type="button"
      className="primary preview-edit-toggle"
      disabled={!props.canEdit}
      title={editToggleTitle(props.canEdit, props.activeTarget)}
      onClick={props.onToggleEdit}
    >
      {editToggleText(props.editing)}
    </button>
  );
}

function PreviewHeaderBar(props: PreviewHeaderProps) {
  const { editing, activeTarget, targets, regionMode, solo, showOutlines, outlineCount } = props;
  const canEdit = canEditRegion(editing, activeTarget, targets);
  return (
    <div className="modal-head">
      <h2>{props.title}</h2>
      <EditRegionBadge editing={editing} />
      {editing?.coordinateAvailable && <RegionModeSelect value={regionMode} onChange={props.onRegionMode} />}
      <SoloBadge solo={solo} />
      <EditOutlineControl visible={outlineCount > 0 && !editing} checked={showOutlines} onChange={props.onShowOutlines} />
      <EditRegionButton editing={editing} activeTarget={activeTarget} targets={targets} canEdit={canEdit} onToggleEdit={props.onToggleEdit} />
      <button className="link" onClick={props.onClose}>关闭</button>
    </div>
  );
}

function TargetTab({ target, active, onSelect }: { target: RegionTarget; active: boolean; onSelect(target: RegionTarget): void }) {
  const status = target.status ?? "editable";
  const badge = targetStatusBadge(status);
  return (
    <button
      type="button"
      role="tab"
      aria-selected={active}
      className={targetTabClassName(active, status)}
      title={target.disabledReason ?? targetLabel(target)}
      onClick={() => onSelect(target)}
    >
      <span>{targetLabel(target)}</span>
      {badge && <span className="preview-target-badge">{badge}</span>}
    </button>
  );
}

function TargetTabs(props: { targets: RegionTarget[]; activeKey: string | null; onSelectTarget(target: RegionTarget): void }) {
  if (props.targets.length <= 1) return null;
  return (
    <div className="preview-target-bar" role="tablist" aria-label="下游任务切换">
      {props.targets.map((t) => (
        <TargetTab key={targetKeyOf(t)} target={t} active={targetKeyOf(t) === props.activeKey} onSelect={props.onSelectTarget} />
      ))}
    </div>
  );
}

export function PreviewHeader(props: PreviewHeaderProps) {
  const activeKey = props.activeTarget ? targetKeyOf(props.activeTarget) : null;
  return (
    <>
      <PreviewHeaderBar {...props} />
      <TargetTabs targets={props.targets} activeKey={activeKey} onSelectTarget={props.onSelectTarget} />
    </>
  );
}

export function PreviewFooter(props: {
  editing: RegionTarget | null; targets: RegionTarget[]; rects: Rect01[]; selected: number | null;
  regionMode: RegionMode; first: number;
  onRemove(): void; onClear(): void; onSave(): void; onClose(): void; onStartEdit(target: RegionTarget): void;
}) {
  const { editing, rects, selected, regionMode, first } = props;
  return (
    <div className="modal-foot">
      {editing ? (
        <>
          <span className={"modal-foot-note " + (overRegionLimit(first + rects.length) ? "region-limit-exceeded" : "muted")}>
            拖拽空白处画新矩形；拖动矩形移动，拖动角柄缩放。提示词里写「区域N」指代对应区域，每个任务最多 {MAX_REGIONS} 个。{regionMode === "point" && "坐标点取每个框的中心，影响范围由模型判断。"}
          </span>
          <button disabled={selected === null} onClick={props.onRemove}>删除选中</button>
          <button disabled={rects.length === 0} onClick={props.onClear}>清空</button>
          <button onClick={props.onClose}>取消</button>
          <button className="primary" onClick={props.onSave}>保存区域</button>
        </>
      ) : (
        <>
          <span className="muted modal-foot-note" />
          <button onClick={props.onClose}>关闭</button>
        </>
      )}
    </div>
  );
}

function PreviewLayers({ layers, checked, baseInfo, imageUrl }: { layers: { record: { file: string }; absPath: string }[]; checked: ReadonlySet<number>; baseInfo: ImageInfo | null | undefined; imageUrl(p: string): string }) {
  return <>{layers.map((l, i) => checked.has(i) ? <img key={l.record.file} className="preview-layer" style={layerStyleOf(l.record as never, baseInfo)} src={imageUrl(l.absPath)} alt={l.record.file} draggable={false} /> : null)}</>;
}

function PreviewOutlines({ outlines }: { outlines: Rect01[] }) {
  return <>{outlines.map((r, i) => <div key={`outline-${i}`} className="preview-outline" style={{ left: `${r[0] * 100}%`, top: `${r[1] * 100}%`, width: `${(r[2] - r[0]) * 100}%`, height: `${(r[3] - r[1]) * 100}%` }} />)}</>;
}

function PreviewRect({ rect: r, index: i, selected, editing, regionMode, stashed, first }: { rect: Rect01; index: number; selected: boolean; editing: boolean; regionMode: RegionMode; stashed: boolean; first: number }) {
  return (
    <div
      className={previewRectClassName(editing, selected, stashed)}
      data-rect-index={editing ? i : undefined}
      style={previewRectStyle(r, regionMode, editing, stashed, first + i)}
    >
      <span className="preview-rect-label" style={{ background: regionCss(first + i, 0.9) }}>区域{first + i + 1}</span>
      {editing && selected && CORNERS.map((c) => <span key={c} className={`preview-handle preview-handle-${c}`} data-rect-index={i} data-corner={c} />)}
    </div>
  );
}

export function PreviewStage(props: {
  stageRef: React.RefObject<HTMLImageElement | null>; absPath: string; title: string;
  layers: { record: { file: string }; absPath: string }[]; baseInfo: ImageInfo | null | undefined;
  checked: ReadonlySet<number>; solo: number | null; showOutlines: boolean; outlines: Rect01[];
  editing: unknown; selected: number | null; shown: Rect01[]; regionMode: RegionMode; stashed?: boolean; first: number;
  imageUrl(path: string): string; onPointerDown(e: React.PointerEvent): void;
}) {
  const { layers, checked, solo, showOutlines, outlines, editing, selected, shown, regionMode, stashed = false, first } = props;
  const isEditing = editing !== null;
  return (
    <div className="preview-stage nodrag" onPointerDown={props.onPointerDown}>
      <div className="preview-canvas">
        <img ref={props.stageRef} className="preview-base-image" src={props.imageUrl(baseImagePath({ absPath: props.absPath }, layers as never, solo))} alt={baseImageAlt({ title: props.title }, layers as never, solo)} draggable={false} />
        {solo === null && <PreviewLayers layers={layers} checked={checked} baseInfo={props.baseInfo} imageUrl={props.imageUrl} />}
        {solo === null && showOutlines && <PreviewOutlines outlines={outlines} />}
        {solo === null && shown.map((r, i) => <PreviewRect key={i} rect={r} index={i} selected={selected === i} editing={isEditing} regionMode={regionMode} stashed={stashed} first={first} />)}
      </div>
    </div>
  );
}

function LayerOcr({ record }: { record: LayerRecord }) {
  const text = layerOcrText(record);
  if (text === null) return null;
  return <div className="ocr-text muted small" title="拆分时识别到的文字与近似样式">「{text}」{layerOcrStyles(record).map((s) => <span key={s} className="badge">{s}</span>)}</div>;
}

function onSoloKeyDown(e: React.KeyboardEvent, toggle: () => void): void {
  if (e.key !== "Enter" && e.key !== " ") return;
  e.preventDefault();
  toggle();
}

export function LayerSidebar(props: {
  layers: PreviewLayer[]; checked: ReadonlySet<number>; solo: number | null; pickSource: number; busy: boolean;
  resultId: string | undefined; layerInfos: ReadonlyMap<string, { has_alpha: boolean } | null>;
  thumbUrl(path: string): string; onToggle(index: number): void; onSolo(index: number): void;
  onPickSource(value: number): void; onExportOne(absPath: string): void; onExportBase(): void; onExportAll(): void;
  onContinueEditing(resultId: string, layerIndex: number | null): void; onAddAsReference(resultId: string, layerIndex: number | null): void;
}) {
  const { layers, checked, solo, pickSource, busy, resultId, layerInfos } = props;
  const layerIndex = pickedLayerIndex(pickSource, layers.length);
  return (
    <div className="preview-side">
      <div className="muted small">图层（点缩略图看单层，勾选叠加显示）</div>
      <ul className="layer-list">
        {layers.map((layer, i) => (
          <li key={layer.record.file}>
            <label>
              <input type="checkbox" checked={checked.has(i)} onChange={() => props.onToggle(i)} />
              <img src={props.thumbUrl(layer.absPath)} alt={layer.record.file} draggable={false} role="button" tabIndex={0} aria-pressed={solo === i} className={solo === i ? "layer-solo" : ""} title="点选只显示该层（再点取消）" onClick={(e) => { e.preventDefault(); props.onSolo(i); }} onKeyDown={(e) => onSoloKeyDown(e, () => props.onSolo(i))} />
              <span title={layer.record.description}>{layerName(layer.record, i)}{layerInfos.get(layer.absPath)?.has_alpha && <span className="badge">{alphaBadgeText}</span>}</span>
              <LayerOcr record={layer.record} />
            </label>
            <button className="link small" disabled={busy} onClick={() => props.onExportOne(layer.absPath)}>{exportOneLabel}</button>
          </li>
        ))}
      </ul>
      {resultId && (
        <div className="preview-pick">
          <select value={pickSource} onChange={(e) => props.onPickSource(Number(e.target.value))}>
            <option value={0}>底图（合成结果）</option>
            {layers.map((l, i) => <option key={l.record.file} value={i + 1}>图层{i + 1}</option>)}
          </select>
          <button disabled={busy} onClick={() => props.onContinueEditing(resultId, layerIndex)}>以此继续编辑</button>
          <button disabled={busy} onClick={() => props.onAddAsReference(resultId, layerIndex)}>加为参考图</button>
        </div>
      )}
      <div className="preview-export">
        <button disabled={busy} onClick={props.onExportBase}>保存底图</button>
        <button disabled={busy} onClick={props.onExportAll} title="选一个目录，保存底图、全部图层与图层清单（重名自动加序号）">保存全部图层与清单</button>
      </div>
    </div>
  );
}

export function VideoPreviewStage({ src, poster, title }: { src: string; poster?: string; title: string }) {
  return (
    <div className="preview-stage preview-stage-video nodrag">
      <video className="preview-video" src={src} poster={poster} controls preload="metadata" aria-label={title} />
    </div>
  );
}

function formatSubmittedAt(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export function VideoMetaSidebar(props: {
  meta: VideoPreviewMeta | undefined;
  busy: boolean;
  onSave(): void;
  onOpenTaskDir(): void;
}) {
  const { meta, busy } = props;
  return (
    <div className="preview-side preview-video-meta">
      <div className="muted small">成片信息</div>
      {meta && (
        <dl className="video-meta-list">
          <div className="video-meta-row"><dt>模型</dt><dd>{meta.model}</dd></div>
          {meta.durationSec != null && <div className="video-meta-row"><dt>时长</dt><dd>{videoDurationLabel(meta.durationSec)}</dd></div>}
          {meta.resolution && <div className="video-meta-row"><dt>分辨率</dt><dd>{meta.resolution}</dd></div>}
          {meta.prompt && <div className="video-meta-row video-meta-prompt"><dt>提示词</dt><dd>{meta.prompt}</dd></div>}
          {meta.submittedAt && <div className="video-meta-row"><dt>时间</dt><dd>{formatSubmittedAt(meta.submittedAt)}</dd></div>}
          {meta.taskId && <div className="video-meta-row"><dt>任务</dt><dd className="mono">{meta.taskId}</dd></div>}
        </dl>
      )}
      <div className="preview-export">
        <button disabled={busy} onClick={props.onSave}>另存为…</button>
        <button disabled={busy} onClick={props.onOpenTaskDir}>打开所在任务目录</button>
      </div>
    </div>
  );
}
