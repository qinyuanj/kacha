import { useEffect, useRef, useState } from "react";
import type { PortRef, RegionRender } from "../core/board";
import { errorText } from "../core/errors";
import type { RegionTargetStatus } from "../core/regionEntry";
import { SAVE_TEXT } from "./boardText";
import { useBoardActions, useImageInfos, type BoardActions } from "./context";
import { useShell } from "./shell";
import {
  clearRects, dirtyEditOf, displayModeOf, displayRectsOf, dragPoint, editStateWithDraft, exportAllImages, exportOneImage,
  firstEditableOf, initialEditTarget, initialTargetKey, isTargetEditable, liveEditingTarget, pointAt, previewLayers,
  previewOutlines, previewStagePath, previewTargets, primaryRegionOf, rectsAfter, regionChange, regionSaveAccepted,
  removeSelected, resolveActiveTarget, shownRects, stashedReadOnlyOf, startDragAt, statusBannerOf, targetKeyOf,
  targetsAfterSave, toggleChecked, toggleSolo,
  type Drag, type Rect01, type RegionDraft, type RegionMode,
} from "./previewLogic";
import {
  LayerSidebar, PreviewFooter, PreviewHeader, PreviewStage, type PreviewLayer,
  VideoMetaSidebar, VideoPreviewFooter, VideoPreviewHeader, VideoPreviewStage,
} from "./previewViews";
import { closeOnBackdrop, useModalFocus } from "./useModalFocus";

export interface RegionTarget {
  key?: string;
  label: string;
  edgeRef: { from: PortRef; to: PortRef };
  rects: Rect01[];
  render: RegionRender;
  coordinateKind?: "point" | "bbox";
  coordinateAvailable?: boolean;
  firstRegion: number;
  status?: RegionTargetStatus;
  disabledReason?: string | null;
  /** 该连线实际引用的图片路径（结果图层连线用图层文件，否则节点主图）。 */
  absPath?: string;
}

export interface VideoPreviewMeta {
  model: string;
  prompt: string;
  durationSec: number | null;
  resolution: string | null;
  submittedAt: string;
  taskId: string;
}

export interface PreviewRequest {
  title: string;
  absPath: string;
  sourceNodeId?: string;
  mediaType?: "image" | "video";
  posterPath?: string;
  videoMeta?: VideoPreviewMeta;
  layers?: PreviewLayer[];
  resultId?: string;
  regionTargets?: RegionTarget[];
  edit?: RegionTarget;
  regionOutlines?: Rect01[];
}

interface Props {
  req: PreviewRequest;
  toast: (message: string) => void;
  onClose: () => void;
}

function useDragWindow(drag: Drag | null, stage: React.RefObject<HTMLImageElement | null>, setRects: (fn: (rs: Rect01[]) => Rect01[]) => void, setDrag: (drag: Drag | null) => void): void {
  const dragRef = useRef(drag);
  dragRef.current = drag;
  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    const move = (e: PointerEvent) => {
      const next = dragPoint(dragRef.current!, pointAt(stage, e));
      dragRef.current = next;
      setDrag(next);
    };
    const up = (e: PointerEvent) => {
      const current = dragRef.current!;
      const p = pointAt(stage, e);
      setRects((rs) => rectsAfter(current, rs, p));
      dragRef.current = null;
      setDrag(null);
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, [dragging, stage, setRects, setDrag]);
}

function isRegionDeleteKey(e: KeyboardEvent, canDelete: boolean, isEditable: (target: EventTarget | null) => boolean): boolean {
  return canDelete && (e.key === "Delete" || e.key === "Backspace") && !isEditable(e.target);
}

function usePreviewDeleteKey(canDelete: boolean, removeOne: () => void, isEditable: (target: EventTarget | null) => boolean): void {
  const removeRef = useRef(removeOne);
  removeRef.current = removeOne;
  useEffect(() => {
    if (!canDelete) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (!isRegionDeleteKey(e, true, isEditable)) return;
      e.preventDefault();
      e.stopPropagation();
      removeRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [canDelete, isEditable]);
}

function useRegionEditing(req: { edit?: RegionTarget }) {
  const stage = useRef<HTMLImageElement>(null);
  const initial = initialEditTarget(req.edit && isTargetEditable(req.edit) ? req : {});
  const [editing, setEditing] = useState<RegionTarget | null>(initial.editing);
  const [regionMode, setRegionMode] = useState<RegionMode>(initial.regionMode);
  const [rects, setRects] = useState<Rect01[]>(initial.rects);
  const [selected, setSelected] = useState<number | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [drafts, setDrafts] = useState<ReadonlyMap<string, RegionDraft>>(() => new Map());

  const startEdit = (target: RegionTarget) => {
    if (!isTargetEditable(target)) return;
    const next = editStateWithDraft(target, drafts.get(targetKeyOf(target)));
    setEditing(next.editing);
    setRegionMode(next.regionMode);
    setRects(next.rects);
    setSelected(next.selected);
  };

  const exitEdit = () => {
    setEditing(null);
    setSelected(null);
    setDrag(null);
  };

  const stashDraft = (key: string, draft: RegionDraft) => {
    setDrafts((prev) => new Map([...prev, [key, { rects: draft.rects.map((r) => [...r] as Rect01), regionMode: draft.regionMode }]]));
  };

  const clearDraft = (key: string) => {
    setDrafts((prev) => {
      if (!prev.has(key)) return prev;
      const next = new Map(prev);
      next.delete(key);
      return next;
    });
  };

  const onPointerDown = (e: React.PointerEvent) => {
    if (!editing || !isTargetEditable(editing) || e.button !== 0 || !stage.current) return;
    const p = pointAt(stage, e);
    const next = startDragAt({ editing, regionMode, rects, selected, drag }, e.target, p);
    e.preventDefault();
    setSelected(next.selected);
    setDrag(next.drag);
  };

  useDragWindow(drag, stage, setRects, setDrag);

  const removeOne = () => {
    setRects((rs) => removeSelected(rs, selected));
    setSelected(null);
  };
  const clearAll = () => {
    setRects(clearRects());
    setSelected(null);
  };
  return { stage, editing, setEditing, regionMode, setRegionMode, rects, selected, drafts, stashDraft, clearDraft, startEdit, exitEdit, onPointerDown, removeOne, clearAll, shown: shownRects(drag, rects) };
}

function VideoPreviewDialog({ req, toast, onClose }: Props) {
  const port = useShell();
  const modalProps = useModalFocus({ onClose });
  const [busy, setBusy] = useState(false);

  const saveVideoCopy = async () => {
    setBusy(true);
    try {
      const outcome = await port.media.saveCopyAs(req.absPath);
      if (outcome.kind !== "cancelled") toast(SAVE_TEXT.videoStarted);
    } catch (e) {
      toast(SAVE_TEXT.failed(errorText(e)));
    } finally {
      setBusy(false);
    }
  };

  const openVideoTaskDir = async () => {
    try {
      await port.media.openTaskDir(req.absPath);
    } catch (e) {
      toast(SAVE_TEXT.openTaskDirFailed(errorText(e)));
    }
  };

  return (
    <div className="modal-backdrop" onMouseDown={(e) => closeOnBackdrop(e, onClose)}>
      <div {...modalProps} className="modal modal-preview modal-preview-wide" aria-label={req.title}>
        <VideoPreviewHeader title={req.title} onClose={onClose} />
        <div className="preview-body">
          <VideoPreviewStage
            src={port.media.imageUrl(req.absPath)}
            poster={req.posterPath ? port.media.imageUrl(req.posterPath) : undefined}
            title={req.title}
          />
          <VideoMetaSidebar
            meta={req.videoMeta}
            busy={busy}
            onSave={() => void saveVideoCopy()}
            onOpenTaskDir={() => void openVideoTaskDir()}
          />
        </div>
        <VideoPreviewFooter onClose={onClose} />
      </div>
    </div>
  );
}

type SetTargetsFn = (fn: (prev: RegionTarget[]) => RegionTarget[]) => void;
type CommitEditingFn = (target: RegionTarget) => boolean;

interface RegionSaveContext {
  apply: BoardActions["apply"];
  onRegionSaved?: (taskId: string) => void;
  rects: Rect01[];
  regionMode: RegionMode;
  setTargets: SetTargetsFn;
  clearDraft: (key: string) => void;
}

interface RegionActionContext {
  editing: RegionTarget | null;
  activeTarget: RegionTarget | null;
  targets: RegionTarget[];
  rects: Rect01[];
  regionMode: RegionMode;
  commitEditing: CommitEditingFn;
  setActiveKey: (key: string) => void;
  startEdit: (target: RegionTarget) => void;
  exitEdit: () => void;
}

function escapeHandlerOf(editing: RegionTarget | null, editTarget: RegionTarget | undefined, exitEdit: () => void, onClose: () => void): () => void {
  return editing !== null && !editTarget ? exitEdit : onClose;
}

function hasSelectedRegion(editing: RegionTarget | null, selected: number | null): boolean {
  return editing !== null && selected !== null;
}

function useImagePreviewModal(req: PreviewRequest, region: ReturnType<typeof useRegionEditing>, isEditableTarget: (target: EventTarget | null) => boolean, onClose: () => void) {
  const onEscape = escapeHandlerOf(region.editing, req.edit, region.exitEdit, onClose);
  const modalProps = useModalFocus({ onClose: onEscape });
  usePreviewDeleteKey(hasSelectedRegion(region.editing, region.selected), region.removeOne, isEditableTarget);
  return modalProps;
}

function usePreviewTargets(req: PreviewRequest) {
  const [targets, setTargets] = useState<RegionTarget[]>(() => previewTargets(req.regionTargets));
  const [activeKey, setActiveKey] = useState<string | null>(() => initialTargetKey(previewTargets(req.regionTargets), req.edit));
  const prevIncoming = useRef(req.regionTargets);
  useEffect(() => {
    if (req.regionTargets === prevIncoming.current) return;
    prevIncoming.current = req.regionTargets;
    setTargets(previewTargets(req.regionTargets));
  }, [req.regionTargets]);
  return { targets, setTargets, activeKey, setActiveKey };
}

/** 任务状态实时变化时：当前编辑目标不再可编辑则保留草稿并停止编辑，否则同步最新目标快照。 */
function useSyncLiveEditing(region: ReturnType<typeof useRegionEditing>, targets: readonly RegionTarget[]): void {
  const { editing, setEditing, rects, regionMode, stashDraft, exitEdit } = region;
  const prevTargets = useRef(targets);
  useEffect(() => {
    if (targets === prevTargets.current) return;
    prevTargets.current = targets;
    if (!editing) return;
    const live = liveEditingTarget(editing, targets);
    if (!live) {
      stashDraft(targetKeyOf(editing), { rects, regionMode });
      exitEdit();
      return;
    }
    if (live !== editing) setEditing(live);
  }, [targets]);
}

function usePreviewLayerControls() {
  const [checked, setChecked] = useState<ReadonlySet<number>>(new Set());
  const [solo, setSolo] = useState<number | null>(null);
  const [showOutlines, setShowOutlines] = useState(false);
  const [pickSource, setPickSource] = useState(0);
  const [busy, setBusy] = useState(false);
  const toggleLayer = (index: number) => setChecked((s) => toggleChecked(s, index));
  const toggleSoloLayer = (index: number) => setSolo((s) => toggleSolo(s, index));
  return { checked, solo, showOutlines, setShowOutlines, pickSource, setPickSource, busy, setBusy, toggleLayer, toggleSoloLayer };
}

function usePreviewImages(req: PreviewRequest, layers: PreviewLayer[]) {
  const baseInfo = useImageInfos([req.absPath]).get(req.absPath);
  const layerInfos = useImageInfos(layers.map((l) => l.absPath));
  return { baseInfo, layerInfos };
}

function commitRegionSave(target: RegionTarget, ctx: RegionSaveContext): boolean {
  const result = ctx.apply(regionChange(target.edgeRef, ctx.rects, ctx.regionMode));
  if (!regionSaveAccepted(result)) return false;
  const key = targetKeyOf(target);
  ctx.setTargets((prev) => targetsAfterSave(prev, key, ctx.rects, ctx.regionMode));
  ctx.clearDraft(key);
  ctx.onRegionSaved?.(target.edgeRef.to[0]);
  return true;
}

function saveRegionAction(editing: RegionTarget | null, commitEditing: CommitEditingFn, onClose: () => void): void {
  if (editing === null) return;
  if (!commitEditing(editing)) return;
  onClose();
}

function commitDirtyEditBeforeSwitch(target: RegionTarget, ctx: RegionActionContext): boolean {
  const editing = ctx.editing;
  if (editing === null || targetKeyOf(editing) === targetKeyOf(target)) return true;
  return !dirtyEditOf(editing, ctx.rects, ctx.regionMode) || ctx.commitEditing(editing);
}

function switchEditingOnTarget(target: RegionTarget, ctx: RegionActionContext): void {
  if (ctx.editing === null) return;
  if (isTargetEditable(target)) ctx.startEdit(target);
  else ctx.exitEdit();
}

function selectTargetAction(target: RegionTarget, ctx: RegionActionContext): void {
  if (ctx.editing !== null && targetKeyOf(ctx.editing) === targetKeyOf(target)) return;
  if (!commitDirtyEditBeforeSwitch(target, ctx)) return;
  ctx.setActiveKey(targetKeyOf(target));
  switchEditingOnTarget(target, ctx);
}

function toggleEditAction(ctx: RegionActionContext): void {
  if (ctx.editing !== null) {
    if (ctx.commitEditing(ctx.editing)) ctx.exitEdit();
    return;
  }
  const candidate = firstEditableOf(ctx.activeTarget, ctx.targets);
  if (candidate === null) return;
  ctx.setActiveKey(targetKeyOf(candidate));
  ctx.startEdit(candidate);
}

function PreviewStatusBanner({ text }: { text: string | null }) {
  if (text === null) return null;
  return <div className="bar preview-status-bar" role="status">{text}</div>;
}

function ImageLayerSidebar(props: Parameters<typeof LayerSidebar>[0]) {
  if (props.layers.length === 0) return null;
  return <LayerSidebar {...props} />;
}

function ImagePreviewDialog({ req, toast, onClose }: Props) {
  const port = useShell();
  const { apply, addAsReference, continueEditing, onRegionSaved } = useBoardActions();
  const region = useRegionEditing(req);
  const { stage, editing, regionMode, setRegionMode, rects, selected, startEdit, exitEdit, onPointerDown, removeOne, clearAll, shown } = region;
  const modalProps = useImagePreviewModal(req, region, port.ui.isEditableTarget, onClose);
  const layer = usePreviewLayerControls();
  const layers = previewLayers(req.layers);
  const images = usePreviewImages(req, layers);
  const { targets, setTargets, activeKey, setActiveKey } = usePreviewTargets(req);
  useSyncLiveEditing(region, targets);
  const outlines = previewOutlines(req.regionOutlines);
  const activeTarget = resolveActiveTarget(editing, targets, activeKey);
  const activeDraft = activeTarget ? region.drafts.get(targetKeyOf(activeTarget)) : undefined;
  const first = primaryRegionOf(editing, activeTarget);
  const displayRects = displayRectsOf(editing, shown, activeTarget, activeDraft);
  const displayMode = displayModeOf(editing, regionMode, activeTarget, activeDraft);
  const stashedReadOnly = stashedReadOnlyOf(editing, activeTarget);
  const statusBanner = statusBannerOf(editing, activeTarget, activeDraft !== undefined);
  const inspectingLayers = editing === null && (layer.solo !== null || layer.checked.size > 0);
  const stageAbsPath = previewStagePath(req.absPath, activeTarget, inspectingLayers);
  const commitEditing: CommitEditingFn = (target) => commitRegionSave(target, { apply, onRegionSaved, rects, regionMode, setTargets, clearDraft: region.clearDraft });
  const actionCtx: RegionActionContext = { editing, activeTarget, targets, rects, regionMode, commitEditing, setActiveKey, startEdit, exitEdit };
  const selectTarget = (target: RegionTarget) => selectTargetAction(target, actionCtx);
  const toggleEditMode = () => toggleEditAction(actionCtx);
  const saveRegion = () => saveRegionAction(editing, commitEditing, onClose);
  const exportOne = (absPath: string) => void exportOneImage(port.media, toast, layer.setBusy, absPath);
  const exportAll = () => void exportAllImages(port.media, toast, layer.setBusy, req.absPath);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => closeOnBackdrop(e, onClose)}>
      <div {...modalProps} className={`modal modal-preview ${layers.length ? "modal-preview-wide" : ""}`} aria-label={req.title}>
        <PreviewHeader
          title={req.title}
          editing={editing}
          activeTarget={activeTarget}
          targets={targets}
          regionMode={regionMode}
          onRegionMode={setRegionMode}
          onToggleEdit={toggleEditMode}
          onSelectTarget={selectTarget}
          solo={layer.solo}
          showOutlines={layer.showOutlines}
          onShowOutlines={layer.setShowOutlines}
          outlineCount={outlines.length}
          onClose={onClose}
        />
        <PreviewStatusBanner text={statusBanner} />
        <div className="preview-body">
          <PreviewStage
            stageRef={stage}
            absPath={stageAbsPath}
            title={req.title}
            layers={layers}
            baseInfo={images.baseInfo}
            checked={layer.checked}
            solo={layer.solo}
            showOutlines={layer.showOutlines}
            outlines={outlines}
            editing={editing}
            selected={selected}
            shown={displayRects}
            regionMode={displayMode}
            stashed={stashedReadOnly}
            first={first}
            imageUrl={(p) => port.media.imageUrl(p)}
            onPointerDown={onPointerDown}
          />
          <ImageLayerSidebar
            layers={layers}
            checked={layer.checked}
            solo={layer.solo}
            pickSource={layer.pickSource}
            busy={layer.busy}
            resultId={req.resultId}
            layerInfos={images.layerInfos}
            thumbUrl={(p) => port.media.thumbUrl(p)}
            onToggle={layer.toggleLayer}
            onSolo={layer.toggleSoloLayer}
            onPickSource={layer.setPickSource}
            onExportOne={exportOne}
            onExportBase={() => exportOne(req.absPath)}
            onExportAll={exportAll}
            onContinueEditing={(id, index) => continueEditing(id, index)}
            onAddAsReference={(id, index) => addAsReference(id, index)}
          />
        </div>
        <PreviewFooter
          editing={editing}
          targets={targets}
          rects={rects}
          selected={selected}
          regionMode={regionMode}
          first={first}
          onRemove={removeOne}
          onClear={clearAll}
          onSave={saveRegion}
          onClose={onClose}
          onStartEdit={startEdit}
        />
      </div>
    </div>
  );
}

export function PreviewDialog(props: Props) {
  return props.req.mediaType === "video" ? <VideoPreviewDialog {...props} /> : <ImagePreviewDialog {...props} />;
}
