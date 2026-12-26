// 区域指示入口的单一状态解析器：节点浮条、右键菜单、端口胶囊、连线徽标与预览顶栏共用同一份判定，
// 消除各入口各自判断导致的静默失效（#337）。纯函数，只读画板 / 能力表 / 锁定集与界面事实。
import { isVideoResult, type Board, type BoardEdge, type BoardNode, type PortRef } from "./board";
import { findModel, type CapabilityTable } from "./capabilities";
import { imageEdges, imagePortIndex, isKeyframePort, keyframePortLabel } from "./graph";
import { LOCKED_HINT, availableSourceEditChoice } from "./iterate";
import { effectiveRegionRender } from "./region";
import { regionEditModel } from "./region";
import type { Discovery, SourceState } from "./settings";

/** 当前模型不支持框选修改区域时给用户的原因。 */
export const REGION_UNSUPPORTED_TEXT = "当前模型不支持框选修改区域";
/** 上架清单里没有任何支持区域指示的图片编辑模型。 */
export const REGION_NO_AUTO_MODEL_TEXT = "上架清单中没有支持框选修改区域的图片模型";

export type RegionTargetStatus = "editable" | "locked" | "unsupported";

/** 预览顶栏与节点入口共用的一条下游目标视图（含锁定 / 不支持态，而非直接丢弃）。 */
export type RegionTargetView = {
  key: string;
  /** 模型显示名 + 图序号。 */
  label: string;
  rectCount: number;
  status: RegionTargetStatus;
  disabledReason: string | null;
};

/** 7 种前置状态：隐藏 / 未连线 / 单下游可编辑 / 多下游扇出 / 全不支持 / 全锁定。 */
export type RegionEntryState =
  | { kind: "hidden" }
  | { kind: "unconnected"; canAutoCreate: boolean; fallbackModelId?: string }
  | { kind: "single_editable"; targetKey: string }
  | { kind: "fanout"; targets: RegionTargetView[]; defaultTargetKey: string | null }
  | { kind: "unsupported"; modelName: string; stashedCount: number }
  | { kind: "locked"; reason: string };

export const regionTargetKeyOf = (ref: { from: PortRef; to: PortRef }): string => `${ref.from.join(":")}->${ref.to.join(":")}`;

/** 目标端口是否属于图片输入端口（有序图片端口或视频关键帧端口）。 */
export function isDownstreamImagePort(handle: string): boolean {
  return imagePortIndex(handle) !== null || isKeyframePort(handle);
}

/** 节点出向的图片连线（指向任务节点的图片端口或视频关键帧端口）。 */
function downstreamImageEdges(board: Board, nodeId: string): BoardEdge[] {
  return board.edges.filter((e) => e.from[0] === nodeId && isDownstreamImagePort(e.to[1]) && board.nodes.some((n) => n.id === e.to[0] && n.type === "task"));
}

function targetPortLabel(modelName: string, handle: string): string {
  if (isKeyframePort(handle)) return `${modelName} 的${keyframePortLabel(handle)}`;
  return `${modelName} 的图${imagePortIndex(handle)! + 1}`;
}

function targetViewOf(board: Board, table: CapabilityTable, locked: ReadonlySet<string>, edge: BoardEdge): RegionTargetView | null {
  const task = board.nodes.find((n) => n.id === edge.to[0]);
  if (task?.type !== "task") return null;
  const model = findModel(table, task.model);
  const keyframe = isKeyframePort(edge.to[1]);
  const render = keyframe ? null : effectiveRegionRender(model);
  const modelName = model?.display_name ?? task.model;
  const status: RegionTargetStatus = render === null ? "unsupported" : locked.has(task.id) ? "locked" : "editable";
  const disabledReason = status === "unsupported" ? REGION_UNSUPPORTED_TEXT : status === "locked" ? LOCKED_HINT : null;
  return {
    key: regionTargetKeyOf({ from: edge.from, to: edge.to }),
    label: targetPortLabel(modelName, edge.to[1]),
    rectCount: keyframe ? 0 : (edge.region?.rects.length ?? 0),
    status,
    disabledReason,
  };
}

/** 某张图片的全部下游目标视图（含锁定与不支持）。 */
export function regionTargetViewsOf(board: Board, table: CapabilityTable, locked: ReadonlySet<string>, nodeId: string): RegionTargetView[] {
  return downstreamImageEdges(board, nodeId).flatMap((e) => {
    const v = targetViewOf(board, table, locked, e);
    return v ? [v] : [];
  });
}

export interface RegionEntryFacts {
  /** 视频结果 / 缺图占位 / 归档只读画板：不提供区域入口。 */
  readOnly?: boolean;
  missing?: boolean;
  /** 多来源状态；提供时自动创建按可用来源模型判断，不会误用未配置来源的兜底模型。 */
  sources?: readonly SourceState[];
}

function isRegionEntryNode(node: BoardNode | undefined): node is Extract<BoardNode, { type: "reference" | "result" }> {
  return node?.type === "reference" || node?.type === "result";
}

/** 是否隐藏图片区域入口（非图片节点、视频结果、归档只读或缺图占位）：浮条、右键与快捷键共用。 */
export function regionEntryHidden(node: BoardNode | undefined, facts: RegionEntryFacts): boolean {
  if (!isRegionEntryNode(node)) return true;
  if (node.type === "result" && isVideoResult(node)) return true;
  return !!(facts.readOnly || facts.missing);
}

function unconnectedEntry(table: CapabilityTable, discovery: Discovery | undefined, sources: readonly SourceState[] | undefined, lastModel: string | null | undefined): RegionEntryState {
  const sourceChoice = sources ? availableSourceEditChoice(table, sources, lastModel, true) : null;
  const fallbackId = sources ? sourceChoice?.modelId : regionEditModel(table, discovery)?.model_id;
  return fallbackId ? { kind: "unconnected", canAutoCreate: true, fallbackModelId: fallbackId } : { kind: "unconnected", canAutoCreate: false };
}

function editableEntry(views: RegionTargetView[]): RegionEntryState | null {
  const editable = views.filter((v) => v.status === "editable");
  if (editable.length === 0) return null;
  if (views.length === 1) return { kind: "single_editable", targetKey: editable[0].key };
  return { kind: "fanout", targets: views, defaultTargetKey: editable[0].key };
}

function lockedEntry(views: RegionTargetView[]): RegionEntryState | null {
  const lockedViews = views.filter((v) => v.status === "locked");
  return lockedViews.length > 0 ? { kind: "locked", reason: LOCKED_HINT } : null;
}

function unsupportedEntry(board: Board, table: CapabilityTable, views: RegionTargetView[], nodeId: string): RegionEntryState {
  const withRects = views.filter((v) => v.rectCount > 0);
  const first = withRects[0] ?? views[0];
  const edge = downstreamImageEdges(board, nodeId).find((e) => regionTargetKeyOf({ from: e.from, to: e.to }) === first.key);
  const task = edge ? board.nodes.find((n) => n.id === edge.to[0]) : undefined;
  const model = task?.type === "task" ? findModel(table, task.model) : undefined;
  const modelName = model?.display_name ?? (task?.type === "task" ? task.model : first.label);
  const stashedCount = views.reduce((n, v) => n + v.rectCount, 0);
  return { kind: "unsupported", modelName, stashedCount };
}

/** 图片节点的区域入口前置状态：所有入口（浮条 / 右键 / 胶囊 / 徽标）都读这一份结论。 */
export function regionEntryState(
  board: Board,
  table: CapabilityTable,
  discovery: Discovery | undefined,
  locked: ReadonlySet<string>,
  nodeId: string,
  facts: RegionEntryFacts = {},
): RegionEntryState {
  const node = board.nodes.find((n) => n.id === nodeId);
  if (regionEntryHidden(node, facts)) return { kind: "hidden" };
  const views = regionTargetViewsOf(board, table, locked, nodeId);
  if (views.length === 0) return unconnectedEntry(table, discovery, facts.sources, board.last_model);
  return editableEntry(views) ?? lockedEntry(views) ?? unsupportedEntry(board, table, views, nodeId);
}

/** 图片节点已有的区域编号（0 起，按任务内连线顺序累加），用于未选中时的极简分色点徽标。 */
export function regionMarksOf(board: Board, nodeId: string): number[] {
  const marks: number[] = [];
  for (const e of downstreamImageEdges(board, nodeId)) {
    if (imagePortIndex(e.to[1]) === null) continue;
    const rects = e.region?.rects.length ?? 0;
    if (rects === 0) continue;
    const ordered = imageEdges(board, e.to[0]);
    const index = ordered.findIndex((x) => x.from[0] === e.from[0] && x.from[1] === e.from[1] && x.to[0] === e.to[0] && x.to[1] === e.to[1]);
    let first = 0;
    for (const x of ordered.slice(0, Math.max(0, index))) first += x.region?.rects.length ?? 0;
    for (let k = 0; k < rects; k += 1) marks.push(first + k);
  }
  return marks;
}
