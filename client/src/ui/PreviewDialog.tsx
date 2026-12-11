import { useEffect, useRef, useState } from "react";
import type { PortRef, RegionRender } from "../core/board";
import { errorText } from "../core/errors";
import { SAVE_TEXT } from "./boardText";
import { useBoardActions, useImageInfos } from "./context";
import { useShell } from "./shell";
import type { Rect01 } from "./previewLogic";
import { shownRects, type Drag, type RegionMode } from "./previewLogic";

import { clearRects, regionChange, removeSelected, toggleChecked, toggleSolo } from "./previewLogic";
import { PreviewFooter, PreviewHeader, VideoMetaSidebar, VideoPreviewStage } from "./previewViews";
import { PreviewStage } from "./previewViews";
import { LayerSidebar, type PreviewLayer } from "./previewViews";
import { exportAllImages, exportOneImage } from "./previewLogic";
import { dragPoint, editStateOf, pointAt, rectsAfter, startDragAt } from "./previewLogic";
import { initialEditTarget, previewLayers, previewOutlines, previewTargets } from "./previewLogic";
import { closeOnBackdrop, useModalFocus } from "./useModalFocus";

export interface RegionTarget {
  label: string;
  edgeRef: { from: PortRef; to: PortRef };
  rects: Rect01[];
  render: RegionRender;
  coordinateKind?: "point" | "bbox";
  coordinateAvailable?: boolean;
  firstRegion: number;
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
  const initial = initialEditTarget(req);
  const [editing, setEditing] = useState<RegionTarget | null>(initial.editing);
  const [regionMode, setRegionMode] = useState<RegionMode>(initial.regionMode);
  const [rects, setRects] = useState<Rect01[]>(initial.rects);
  const [selected, setSelected] = useState<number | null>(null);
  const [drag, setDrag] = useState<Drag | null>(null);

  const startEdit = (target: RegionTarget) => {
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
        <PreviewHeader
          title={req.title}
          editing={null}
          regionMode="overlay"
          onRegionMode={() => {}}
          solo={null}
          showOutlines={false}
          onShowOutlines={() => {}}
          outlineCount={0}
          onClose={onClose}
          isVideo
        />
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
        <PreviewFooter
          editing={null}
          targets={[]}
          rects={[]}
          selected={null}
          regionMode="overlay"
          first={0}
          onRemove={() => {}}
          onClear={() => {}}
          onSave={() => {}}
          onClose={onClose}
          onStartEdit={() => {}}
        />
      </div>
    </div>
  );
}

function ImagePreviewDialog({ req, toast, onClose }: Props) {
  const port = useShell();
  const { apply, addAsReference, continueEditing } = useBoardActions();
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
  const targets = previewTargets(req.regionTargets);
  const outlines = previewOutlines(req.regionOutlines);
  const first = editing?.firstRegion ?? 0;
  const layerInfos = useImageInfos(layers.map((l) => l.absPath));

  const saveRegion = () => {
    if (!editing) return;
    apply(regionChange(editing.edgeRef, rects, regionMode));
    onClose();
  };

  const exportOne = (absPath: string) => void exportOneImage(port.media, toast, setBusy, absPath);
  const exportAll = () => void exportAllImages(port.media, toast, setBusy, req.absPath);

  return (
    <div className="modal-backdrop" onMouseDown={(e) => closeOnBackdrop(e, onClose)}>
      <div {...modalProps} className={`modal modal-preview ${layers.length ? "modal-preview-wide" : ""}`} aria-label={req.title}>
        <PreviewHeader
          title={req.title}
          editing={editing}
          regionMode={regionMode}
          onRegionMode={setRegionMode}
          solo={solo}
          showOutlines={showOutlines}
          onShowOutlines={setShowOutlines}
          outlineCount={outlines.length}
          onClose={onClose}
        />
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
            shown={shown}
            regionMode={regionMode}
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
