import { useEffect, useRef, useState } from "react";
import type { PortRef, RegionRender } from "../core/board";
import { errorText } from "../core/errors";
import type { RegionTargetStatus } from "../core/regionEntry";
import { SAVE_TEXT } from "./boardText";
import { useBoardActions, useImageInfos } from "./context";
import { useShell } from "./shell";
import type { Rect01 } from "./previewLogic";
import { isTargetEditable, rectsEqual, regionModeOf, shownRects, targetKeyOf, type Drag, type RegionMode } from "./previewLogic";

import { clearRects, regionChange, removeSelected, toggleChecked, toggleSolo } from "./previewLogic";
import {
  LayerSidebar, PreviewFooter, PreviewHeader, PreviewStage, type PreviewLayer,
  VideoMetaSidebar, VideoPreviewFooter, VideoPreviewHeader, VideoPreviewStage,
} from "./previewViews";
import { exportAllImages, exportOneImage } from "./previewLogic";
import { dragPoint, editStateOf, pointAt, rectsAfter, startDragAt } from "./previewLogic";
import { initialEditTarget, previewLayers, previewOutlines, previewTargets } from "./previewLogic";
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

  const startEdit = (target: RegionTarget) => {
    if (!isTargetEditable(target)) return;
    const next = editStateOf(target);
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

  const onPointerDown = (e: React.PointerEvent) => {
    if (!editing || e.button !== 0 || !stage.current) return;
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
  return { stage, editing, regionMode, setRegionMode, rects, selected, startEdit, exitEdit, onPointerDown, removeOne, clearAll, shown: shownRects(drag, rects) };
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

function ImagePreviewDialog({ req, toast, onClose }: Props) {
  const port = useShell();
  const { apply, addAsReference, continueEditing, onRegionSaved } = useBoardActions();
  const region = useRegionEditing(req);
  const { stage, editing, regionMode, setRegionMode, rects, selected, startEdit, exitEdit, onPointerDown, removeOne, clearAll, shown } = region;
  const onEscape = editing !== null && !req.edit ? exitEdit : onClose;
  const modalProps = useModalFocus({ onClose: onEscape });
  usePreviewDeleteKey(editing !== null && selected !== null, removeOne, port.ui.isEditableTarget);
  const [checked, setChecked] = useState<ReadonlySet<number>>(new Set());
  const [solo, setSolo] = useState<number | null>(null);
  const [showOutlines, setShowOutlines] = useState(false);
  const [pickSource, setPickSource] = useState(0);
  const [busy, setBusy] = useState(false);
  const layers = previewLayers(req.layers);
  const baseInfo = useImageInfos([req.absPath]).get(req.absPath);
  const [targets, setTargets] = useState<RegionTarget[]>(() => previewTargets(req.regionTargets));
  const [activeKey, setActiveKey] = useState<string | null>(() => {
    const list = previewTargets(req.regionTargets);
    if (req.edit) return targetKeyOf(req.edit);
    const withRects = list.find((t) => t.rects.length > 0);
    return withRects ? targetKeyOf(withRects) : list[0] ? targetKeyOf(list[0]) : null;
  });
  const activeTarget = editing ?? targets.find((t) => targetKeyOf(t) === activeKey) ?? targets[0] ?? null;
  const outlines = previewOutlines(req.regionOutlines);
  const first = editing ? editing.firstRegion : (activeTarget?.firstRegion ?? 0);
  const layerInfos = useImageInfos(layers.map((l) => l.absPath));

  const commitEditing = (target: RegionTarget): boolean => {
    const res = apply(regionChange(target.edgeRef, rects, regionMode));
    if (res === null || (res && !res.step && res.hint)) return false;
    const savedKey = targetKeyOf(target);
    const nextRender = regionMode === "overlay" ? "highlight_overlay" : "bbox_tag";
    setTargets((prev) =>
      prev.map((t) =>
        targetKeyOf(t) === savedKey
          ? { ...t, rects: rects.map((r) => [...r] as Rect01), render: nextRender, coordinateKind: regionMode === "overlay" ? undefined : regionMode }
          : t,
      ),
    );
    onRegionSaved?.(target.edgeRef.to[0]);
    return true;
  };

  const saveRegion = () => {
    if (!editing) return;
    if (!commitEditing(editing)) return;
    onClose();
  };

  const selectTarget = (target: RegionTarget) => {
    const nextKey = targetKeyOf(target);
    if (editing && targetKeyOf(editing) !== nextKey) {
      const dirty = !rectsEqual(rects, editing.rects) || regionMode !== regionModeOf(editing);
      if (dirty && !commitEditing(editing)) return;
    }
    setActiveKey(nextKey);
    if (editing) {
      if (isTargetEditable(target)) startEdit(target);
      else exitEdit();
    }
  };

  const toggleEditMode = () => {
    if (editing) {
      if (!commitEditing(editing)) return;
      exitEdit();
      return;
    }
    const candidate = activeTarget && isTargetEditable(activeTarget) ? activeTarget : targets.find(isTargetEditable) ?? null;
    if (candidate) {
      setActiveKey(targetKeyOf(candidate));
      startEdit(candidate);
    }
  };

  const displayRects = editing ? shown : (activeTarget?.rects ?? []);
  const displayMode = editing ? regionMode : activeTarget ? regionModeOf(activeTarget) : "overlay";
  const stashedReadOnly = !editing && activeTarget?.status === "unsupported" && activeTarget.rects.length > 0;
  const statusBanner = !editing && activeTarget && !isTargetEditable(activeTarget)
    ? activeTarget.status === "unsupported" && activeTarget.rects.length > 0
      ? `${activeTarget.label}：当前模型不支持框选修改区域，已暂存 ${activeTarget.rects.length} 个区域，切回支持模型即可恢复`
      : `${activeTarget.label}：${activeTarget.disabledReason ?? "当前为只读模式"}`
    : null;

  const exportOne = (absPath: string) => void exportOneImage(port.media, toast, setBusy, absPath);
  const exportAll = () => void exportAllImages(port.media, toast, setBusy, req.absPath);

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
          solo={solo}
          showOutlines={showOutlines}
          onShowOutlines={setShowOutlines}
          outlineCount={outlines.length}
          onClose={onClose}
        />
        {statusBanner && <div className="bar preview-status-bar" role="status">{statusBanner}</div>}
        <div className="preview-body">
          <PreviewStage
            stageRef={stage}
            absPath={req.absPath}
            title={req.title}
            layers={layers}
            baseInfo={baseInfo}
            checked={checked}
            solo={solo}
            showOutlines={showOutlines}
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
          {layers.length > 0 && (
            <LayerSidebar
              layers={layers}
              checked={checked}
              solo={solo}
              pickSource={pickSource}
              busy={busy}
              resultId={req.resultId}
              layerInfos={layerInfos}
              thumbUrl={(p) => port.media.thumbUrl(p)}
              onToggle={(i) => setChecked((s) => toggleChecked(s, i))}
              onSolo={(i) => setSolo((s) => toggleSolo(s, i))}
              onPickSource={setPickSource}
              onExportOne={(path) => void exportOne(path)}
              onExportBase={() => void exportOne(req.absPath)}
              onExportAll={() => void exportAll()}
              onContinueEditing={(id, index) => continueEditing(id, index)}
              onAddAsReference={(id, index) => addAsReference(id, index)}
            />
          )}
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
