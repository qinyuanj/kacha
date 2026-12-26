import { toggled } from "../core/collections";
import type { RegionRender } from "../core/board";
import type { EditResult } from "../core/edit";
import { errorText } from "../core/errors";
import type { TextRunStyle } from "../core/gateway";
import { MAX_REGIONS, regionCss } from "../core/overlay";
import type { RegionTargetStatus } from "../core/regionEntry";
import type { LayerRecord } from "../core/taskDir";
import type { ImageInfo, SaveCopyOutcome } from "../shell/port";
import type { RegionTarget } from "./PreviewDialog";

export type Rect01 = [number, number, number, number];
export interface Point01 { x: number; y: number }
export type Corner = "nw" | "ne" | "sw" | "se";
export type RegionMode = "overlay" | "bbox" | "point";

export type Drag =
  | { kind: "draw"; start: Point01; current: Point01 }
  | { kind: "move"; index: number; start: Point01; origin: Rect01; current: Point01 }
  | { kind: "resize"; index: number; corner: Corner; origin: Rect01; current: Point01 };

export interface DragHandle { index: number; corner?: Corner }
export interface PreviewEditState { editing: RegionTarget | null; regionMode: RegionMode; rects: Rect01[]; selected: number | null; drag: Drag | null }
export interface PreviewExportPort { saveCopyAs(absPath: string): Promise<SaveCopyOutcome>; downloadImage(path: string): Promise<SaveCopyOutcome> }
export interface LayerStyle { visibility?: "hidden"; inset?: string; left?: string; top?: string; width?: string; height?: string; zIndex?: number }

export const clamp01 = (v: number) => Math.min(1, Math.max(0, v));
export const dragRect = (a: Point01, b: Point01): Rect01 => [clamp01(Math.min(a.x, b.x)), clamp01(Math.min(a.y, b.y)), clamp01(Math.max(a.x, b.x)), clamp01(Math.max(a.y, b.y))];
export const isMeaningful = (r: Rect01, min = 0.01): boolean => r[2] - r[0] >= min && r[3] - r[1] >= min;

export function moveRect(r: Rect01, dx: number, dy: number): Rect01 {
  const w = r[2] - r[0], h = r[3] - r[1];
  const x1 = Math.min(1 - w, Math.max(0, r[0] + dx)), y1 = Math.min(1 - h, Math.max(0, r[1] + dy));
  return [x1, y1, x1 + w, y1 + h];
}

export function resizeRect(r: Rect01, corner: Corner, to: Point01): Rect01 {
  const x = clamp01(to.x), y = clamp01(to.y), [x1, y1, x2, y2] = r;
  const xs: [number, number] = corner === "nw" || corner === "sw" ? [x, x2] : [x1, x];
  const ys: [number, number] = corner === "nw" || corner === "ne" ? [y, y2] : [y1, y];
  return [Math.min(...xs), Math.min(...ys), Math.max(...xs), Math.max(...ys)];
}

export function dragHandleOf(target: EventTarget | null): DragHandle | null {
  const handle = target instanceof Element ? target.closest<HTMLElement>("[data-rect-index]") : null;
  if (!handle) return null;
  const index = Number(handle.dataset.rectIndex);
  const corner = handle.dataset.corner as Corner | undefined;
  return corner ? { index, corner } : { index };
}

export function startDrag(handle: DragHandle | null, rects: readonly Rect01[], at: Point01): Drag {
  if (handle?.corner) return { kind: "resize", index: handle.index, corner: handle.corner, origin: rects[handle.index], current: at };
  if (handle) return { kind: "move", index: handle.index, start: at, origin: rects[handle.index], current: at };
  return { kind: "draw", start: at, current: at };
}

export function rectsAfterDrag(drag: Drag, rects: readonly Rect01[], at: Point01): Rect01[] {
  if (drag.kind === "draw") {
    const drawn = dragRect(drag.start, at);
    return isMeaningful(drawn) ? [...rects, drawn] : [...rects];
  }
  if (drag.kind === "move") {
    const moved = moveRect(drag.origin, at.x - drag.start.x, at.y - drag.start.y);
    return rects.map((r, i) => (i === drag.index ? moved : r));
  }
  const resized = resizeRect(drag.origin, drag.corner, at);
  return rects.map((r, i) => (i === drag.index ? resized : r));
}

export function shownRects(drag: Drag | null, rects: readonly Rect01[]): Rect01[] {
  const shown = rects.map((r, i) => {
    if (drag?.kind === "move" && drag.index === i) return moveRect(drag.origin, drag.current.x - drag.start.x, drag.current.y - drag.start.y);
    if (drag?.kind === "resize" && drag.index === i) return resizeRect(drag.origin, drag.corner, drag.current);
    return r;
  });
  if (drag?.kind === "draw") shown.push(dragRect(drag.start, drag.current));
  return shown;
}

export const regionModeOf = (t: { render: string; coordinateKind?: "point" | "bbox" }): RegionMode =>
  t.render === "bbox_tag" ? (t.coordinateKind ?? "bbox") : "overlay";

export const regionSetting = (rects: readonly Rect01[], mode: RegionMode) =>
  !rects.length ? null : mode === "overlay" ? { rects: [...rects], render: "highlight_overlay" as const } : { rects: [...rects], render: "bbox_tag" as const, coordinate_kind: mode };

export const overRegionLimit = (count: number): boolean => count > MAX_REGIONS;
export const startEditState = (target: RegionTarget): PreviewEditState => ({
  editing: target, regionMode: regionModeOf(target), rects: target.rects.map((r) => [...r] as Rect01), selected: null, drag: null,
});
export const editStateOf = (target: RegionTarget) => {
  const { editing, regionMode, rects, selected } = startEditState(target);
  return { editing, regionMode, rects, selected };
};
export const initialEditTarget = (req: { edit?: RegionTarget }) =>
  req.edit ? editStateOf(req.edit) : { editing: null, regionMode: "overlay" as RegionMode, rects: [] as Rect01[] };

export function pointAt(stage: { current: HTMLImageElement | null }, e: { clientX: number; clientY: number }): Point01 {
  const box = stage.current!.getBoundingClientRect();
  return { x: clamp01((e.clientX - box.left) / box.width), y: clamp01((e.clientY - box.top) / box.height) };
}

export function startDragAt(state: PreviewEditState, target: EventTarget | null, at: Point01): { selected: number | null; drag: Drag } {
  const handle = dragHandleOf(target);
  return { selected: handle ? handle.index : null, drag: startDrag(handle, state.rects, at) };
}

export const dragPoint = (drag: Drag, at: Point01): Drag => ({ ...drag, current: at });
export const rectsAfter = (drag: Drag, rects: Rect01[], at: Point01): Rect01[] => rectsAfterDrag(drag, rects, at);
export const toggleChecked = (checked: ReadonlySet<number>, index: number): Set<number> => toggled(checked, index);
export const toggleSolo = (solo: number | null, index: number): number | null => (solo === index ? null : index);
export const removeSelected = (rects: Rect01[], selected: number | null): Rect01[] => (selected === null ? rects : rects.filter((_, i) => i !== selected));
export const clearRects = (): Rect01[] => [];
export const regionChange = (edge: RegionTarget["edgeRef"], rects: Rect01[], mode: RegionMode) => ({ kind: "setRegion" as const, edge, region: regionSetting(rects, mode) });
export const targetLabel = (t: RegionTarget): string => (t.rects.length > 0 ? `${t.label}（${t.rects.length} 区域）` : t.label);
export const targetKeyOf = (t: RegionTarget): string => t.key ?? `${t.edgeRef.from.join(":")}->${t.edgeRef.to.join(":")}`;
export const isTargetEditable = (t: RegionTarget): boolean => (t.status ?? "editable") === "editable";
export const rectsEqual = (a: readonly Rect01[], b: readonly Rect01[]): boolean =>
  a.length === b.length && a.every((r, i) => r[0] === b[i][0] && r[1] === b[i][1] && r[2] === b[i][2] && r[3] === b[i][3]);
export const pickedLayerIndex = (pickSource: number, layerCount: number): number | null => (pickSource <= 0 || pickSource > layerCount ? null : pickSource);
export const previewLayers = (layers: { record: LayerRecord; absPath: string }[] | undefined) => layers ?? [];
export const previewTargets = (targets: RegionTarget[] | undefined) => targets ?? [];
export const previewOutlines = (outlines: Rect01[] | undefined) => outlines ?? [];
export const exportOneLabel = "保存";
export const alphaBadgeText = "透明";

export function layerStyleOf(layer: LayerRecord, baseInfo: ImageInfo | null | undefined): LayerStyle | undefined {
  const box = layer.bounding_box;
  if (Array.isArray(box)) return undefined;
  if (!baseInfo) return { visibility: "hidden" };
  const [l, t, r, b] = box.absolute;
  return { inset: "auto", left: `${(l / baseInfo.width) * 100}%`, top: `${(t / baseInfo.height) * 100}%`, width: `${((r - l) / baseInfo.width) * 100}%`, height: `${((b - t) / baseInfo.height) * 100}%`, zIndex: layer.z_index };
}

const OCR_STYLE_LABELS: [keyof TextRunStyle, string][] = [["bold", "粗体"], ["italic", "斜体"], ["underline", "下划线"], ["strikethrough", "删除线"], ["shadow", "阴影"], ["translucent", "半透明"]];
export const layerName = (layer: LayerRecord, index: number): string => layer.name ?? `图层${index + 1}`;
export const layerOcrText = (layer: LayerRecord): string | null => layer.text_recognition?.text.trim() || null;
export const layerOcrStyles = (layer: LayerRecord): string[] => {
  const runs = layer.text_recognition?.lines.flatMap((line) => line.runs) ?? [];
  return OCR_STYLE_LABELS.filter(([k]) => runs.some((r) => r.style?.[k] === true)).map(([, label]) => label);
};
export const baseImagePath = (req: { absPath: string }, layers: readonly { absPath: string }[], solo: number | null): string =>
  solo === null ? req.absPath : layers[solo].absPath;
export const previewStagePath = (reqPath: string, activeTarget: RegionTarget | null, inspectingLayers = false): string =>
  !inspectingLayers && activeTarget?.absPath ? activeTarget.absPath : reqPath;
export const baseImageAlt = (req: { title: string }, layers: readonly { record: LayerRecord }[], solo: number | null): string =>
  solo === null ? req.title : layers[solo].record.file;

async function runExport(toast: (m: string) => void, setBusy: (b: boolean) => void, fn: () => Promise<string | null>) {
  setBusy(true);
  try { const done = await fn(); if (done) toast(done); }
  catch (e) { toast(`导出失败：${errorText(e)}`); }
  finally { setBusy(false); }
}

export const exportOneImage = (port: PreviewExportPort, toast: (m: string) => void, setBusy: (b: boolean) => void, absPath: string) =>
  runExport(toast, setBusy, async () => ((await port.saveCopyAs(absPath)).kind === "cancelled" ? null : "已开始下载"));

export const exportAllImages = (port: PreviewExportPort, toast: (m: string) => void, setBusy: (b: boolean) => void, absPath: string) =>
  runExport(toast, setBusy, async () => ((await port.downloadImage(absPath)).kind === "cancelled" ? null : "已保存：底图、全部图层与图层清单（zip）"));

// ---- 预览弹窗的派生状态与展示 helper（拆出大组件，逐项可单测）----

/** 保存区域时 apply 的返回是否可继续落账：null 拒绝；未产生撤销步且带提示也视为拒绝。 */
export function regionSaveAccepted(result: EditResult | null | undefined): boolean {
  if (result === null) return false;
  if (!result) return true;
  return Boolean(result.step) || !result.hint;
}

function savedRegionTarget(target: RegionTarget, rects: Rect01[], mode: RegionMode): RegionTarget {
  const render: RegionRender = mode === "overlay" ? "highlight_overlay" : "bbox_tag";
  return { ...target, rects: rects.map((r) => [...r] as Rect01), render, coordinateKind: mode === "overlay" ? undefined : mode };
}

/** 保存成功后同步目标列表里的旧框与表达方式（不修改原对象 / 原数组）。 */
export function targetsAfterSave(prev: readonly RegionTarget[], savedKey: string, rects: Rect01[], mode: RegionMode): RegionTarget[] {
  return prev.map((t) => (targetKeyOf(t) === savedKey ? savedRegionTarget(t, rects, mode) : t));
}

function isStashedTarget(target: RegionTarget | null): boolean {
  return target !== null && target.status === "unsupported" && target.rects.length > 0;
}

export const stashedReadOnlyOf = (editing: RegionTarget | null, active: RegionTarget | null): boolean =>
  editing === null && isStashedTarget(active);

export interface RegionDraft {
  rects: Rect01[];
  regionMode: RegionMode;
}

export function editStateWithDraft(target: RegionTarget, draft: RegionDraft | undefined) {
  if (!draft) return editStateOf(target);
  return { editing: target, regionMode: draft.regionMode, rects: draft.rects.map((r) => [...r] as Rect01), selected: null as number | null };
}

export function liveEditingTarget(editing: RegionTarget | null, targets: readonly RegionTarget[]): RegionTarget | null {
  if (!editing) return null;
  const live = targets.find((t) => targetKeyOf(t) === targetKeyOf(editing));
  return live && isTargetEditable(live) ? live : null;
}

function stashedRegionText(target: RegionTarget): string {
  return `${target.label}：当前模型不支持框选修改区域，已暂存 ${target.rects.length} 个区域，切回支持模型即可恢复`;
}

function readonlyRegionText(target: RegionTarget, hasDraft = false): string {
  const base = `${target.label}：${target.disabledReason ?? "当前为只读模式"}`;
  return hasDraft ? `${base}（已停止编辑，草稿已保留）` : base;
}

export function statusBannerOf(editing: RegionTarget | null, active: RegionTarget | null, hasDraft = false): string | null {
  if (editing !== null || active === null) return null;
  if (isTargetEditable(active)) return null;
  return isStashedTarget(active) ? stashedRegionText(active) : readonlyRegionText(active, hasDraft);
}

export const displayRectsOf = (editing: RegionTarget | null, shown: Rect01[], active: RegionTarget | null, draft?: RegionDraft): Rect01[] =>
  editing ? shown : (draft?.rects ?? active?.rects ?? []);

export const displayModeOf = (editing: RegionTarget | null, mode: RegionMode, active: RegionTarget | null, draft?: RegionDraft): RegionMode =>
  editing ? mode : draft ? draft.regionMode : active ? regionModeOf(active) : "overlay";

export const primaryRegionOf = (editing: RegionTarget | null, active: RegionTarget | null): number =>
  editing ? editing.firstRegion : (active?.firstRegion ?? 0);

/** 初始激活目标：编辑目标优先，其次第一个已有区域的，再退回第一个。 */
export function initialTargetKey(list: readonly RegionTarget[], edit?: RegionTarget): string | null {
  if (edit) return targetKeyOf(edit);
  const withRects = list.find((t) => t.rects.length > 0);
  if (withRects) return targetKeyOf(withRects);
  return list[0] ? targetKeyOf(list[0]) : null;
}

export const resolveActiveTarget = (
  editing: RegionTarget | null,
  targets: readonly RegionTarget[],
  activeKey: string | null,
): RegionTarget | null => editing ?? targets.find((t) => targetKeyOf(t) === activeKey) ?? targets[0] ?? null;

export const dirtyEditOf = (editing: RegionTarget, rects: readonly Rect01[], mode: RegionMode): boolean =>
  !rectsEqual(rects, editing.rects) || mode !== regionModeOf(editing);

export function canEditRegion(editing: RegionTarget | null, active: RegionTarget | null, targets: readonly RegionTarget[]): boolean {
  if (editing !== null) return true;
  if (active !== null && isTargetEditable(active)) return true;
  return targets.some(isTargetEditable);
}

export function firstEditableOf(active: RegionTarget | null, targets: readonly RegionTarget[]): RegionTarget | null {
  if (active !== null && isTargetEditable(active)) return active;
  return targets.find(isTargetEditable) ?? null;
}

export function targetStatusBadge(status: RegionTargetStatus): "已锁定" | "不支持" | null {
  if (status === "locked") return "已锁定";
  if (status === "unsupported") return "不支持";
  return null;
}

export function targetTabClassName(active: boolean, status: RegionTargetStatus): string {
  const activeClass = active ? "preview-target-tab-active" : "";
  const disabledClass = status !== "editable" ? "preview-target-tab-disabled" : "";
  return `preview-target-tab ${activeClass} ${disabledClass}`;
}

export function previewRectClassName(editing: boolean, selected: boolean, stashed: boolean): string {
  const chosen = editing && selected ? "preview-rect-selected" : "";
  const readonly = !editing ? "preview-rect-readonly" : "";
  const stashedClass = stashed ? "preview-rect-stashed" : "";
  return `preview-rect ${chosen} ${readonly} ${stashedClass}`;
}

export function rectBackground(mode: RegionMode, editing: boolean, stashed: boolean, colorIndex: number): string {
  if (stashed) return "transparent";
  if (mode !== "overlay") return "transparent";
  return regionCss(colorIndex, editing ? 0.5 : 0.3);
}

interface RectStyle { left: string; top: string; width: string; height: string; background: string; borderColor: string }

export function previewRectStyle(rect: Rect01, mode: RegionMode, editing: boolean, stashed: boolean, colorIndex: number): RectStyle {
  return {
    left: `${rect[0] * 100}%`,
    top: `${rect[1] * 100}%`,
    width: `${(rect[2] - rect[0]) * 100}%`,
    height: `${(rect[3] - rect[1]) * 100}%`,
    background: rectBackground(mode, editing, stashed, colorIndex),
    borderColor: regionCss(colorIndex, 0.9),
  };
}

/** 顶栏框选主按钮的文案：编辑态显示「完成框选」，查看态显示「开始框选区域」。 */
export const editToggleText = (editing: RegionTarget | null): string => (editing ? "完成框选" : "开始框选区域");

/** 顶栏框选主按钮的置灰原因：可编辑时为 undefined，否则给当前目标的禁用原因。 */
export function editToggleTitle(canEdit: boolean, activeTarget: RegionTarget | null): string | undefined {
  return canEdit ? undefined : (activeTarget?.disabledReason ?? "当前目标不可编辑区域");
}
