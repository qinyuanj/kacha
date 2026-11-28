// 画板撤销 / 重做：整张画板快照，每个撤销步对应用户一个意图（ADR 0012）。
// 系统写入（结果节点产出、last_submitted）不进历史；回到快照时把它们按当前状态合并回去。只在内存，不写画板文件。
import type { Board, BoardEdge, BoardNode } from "./board";

export const HISTORY_LIMIT = 100;
/** 连续输入 / 连按微移：两次变更间隔不超过它即合为一步。 */
export const MERGE_PAUSE_MS = 500;

/** 用户步：label 供按钮 / 菜单文案；merge.key 相同（且在时间窗内，缺省 = 不限）的相邻变更合为一步。 */
export interface UserChange {
  label: string;
  merge?: { key: string; windowMs?: number };
}

export interface Snapshot {
  board: Board;
  label: string;
  /** 截快照时本画板出现过的全部结果节点 id：不在其中的才算晚于快照产出（区分用户删掉的结果）。 */
  seenResults: ReadonlySet<string>;
}

export interface History {
  /** 栈顶在末尾：撤销回到 undo 末项。 */
  undo: Snapshot[];
  redo: Snapshot[];
  /** 最近一步的合并键与最后一次变更时间；撤销 / 重做后清空。 */
  mergeable: { key: string; at: number } | null;
  /** 迄今在本画板上出现过的结果节点 id。 */
  seenResults: ReadonlySet<string>;
}

export function emptyHistory(): History {
  return { undo: [], redo: [], mergeable: null, seenResults: new Set() };
}

/** 并入画板上的结果节点 id；没有新的就原样返回，快照之间共享同一个集合。 */
function seeing(seen: ReadonlySet<string>, board: Board): ReadonlySet<string> {
  const fresh = board.nodes.filter((n) => n.type === "result" && !seen.has(n.id));
  return fresh.length ? new Set([...seen, ...fresh.map((n) => n.id)]) : seen;
}

export const undoLabel = (h: History): string | null => h.undo.at(-1)?.label ?? null;
export const redoLabel = (h: History): string | null => h.redo.at(-1)?.label ?? null;

/** 「删除 3 个节点」式步描述。 */
export const countLabel = (verb: string, count: number, unit = "个节点") => `${verb} ${count} ${unit}`;

const capped = (stack: Snapshot[]) => (stack.length > HISTORY_LIMIT ? stack.slice(stack.length - HISTORY_LIMIT) : stack);

/** 记录一次画板变更；before = 变更前的画板。 */
export function recordChange(h: History, before: Board, change: UserChange, now: number): History {
  const { merge, label } = change;
  const seenResults = seeing(h.seenResults, before);
  const last = h.mergeable;
  if (merge && last?.key === merge.key && h.undo.length && (merge.windowMs === undefined || now - last.at <= merge.windowMs)) {
    const top = h.undo[h.undo.length - 1];
    return { undo: [...h.undo.slice(0, -1), { ...top, label }], redo: [], mergeable: { key: merge.key, at: now }, seenResults };
  }
  return {
    undo: capped([...h.undo, { board: before, label, seenResults }]),
    redo: [],
    mergeable: merge ? { key: merge.key, at: now } : null,
    seenResults,
  };
}

export interface Travel {
  history: History;
  board: Board;
}

/** 撤销一步；无可撤时为 null。locked = 排队 / 执行中的任务节点 id。 */
export function undo(h: History, current: Board, locked: ReadonlySet<string>): Travel | null {
  return stepHistory(h, current, locked, "undo");
}

export function redo(h: History, current: Board, locked: ReadonlySet<string>): Travel | null {
  return stepHistory(h, current, locked, "redo");
}

function stepHistory(h: History, current: Board, locked: ReadonlySet<string>, dir: "undo" | "redo"): Travel | null {
  const [from, to] = dir === "undo" ? [h.undo, h.redo] : [h.redo, h.undo];
  const r = travel(from, to, h.seenResults, current, locked);
  if (!r) return null;
  const [nextUndo, nextRedo] = dir === "undo" ? [r.from, r.to] : [r.to, r.from];
  return { history: { ...h, undo: nextUndo, redo: nextRedo, mergeable: null, seenResults: r.seenResults }, board: r.board };
}

/** 从 from 栈顶取快照回去，当前画板压入 to 栈。 */
function travel(from: Snapshot[], to: Snapshot[], seen: ReadonlySet<string>, current: Board, locked: ReadonlySet<string>) {
  const top = from.at(-1);
  if (!top) return null;
  const seenResults = seeing(seen, current);
  return {
    from: from.slice(0, -1),
    to: capped([...to, { board: current, label: top.label, seenResults }]),
    seenResults,
    board: mergeSystemState(top.board, current, locked, top.seenResults),
  };
}

const edgeKey = (e: BoardEdge) => `${e.from[0]}\u0000${e.from[1]}\u0000${e.to[0]}\u0000${e.to[1]}`;

function mergedTaskNode(n: BoardNode, cur: BoardNode | undefined, locked: ReadonlySet<string>): BoardNode {
  if (n.type !== "task" || cur?.type !== "task") return n;
  if (locked.has(n.id)) return { ...cur, pos: n.pos, size: n.size };
  return cur.last_submitted === n.last_submitted ? n : { ...n, last_submitted: cur.last_submitted };
}

function isFreshResultEdge(e: BoardEdge, present: ReadonlySet<string>, seenResults: ReadonlySet<string>, currentById: ReadonlyMap<string, BoardNode>): boolean {
  return e.system && present.has(e.from[0]) && !seenResults.has(e.to[0]) && currentById.get(e.to[0])?.type === "result";
}

function mergeEdges(targetEdges: readonly BoardEdge[], currentEdges: readonly BoardEdge[], lockedSet: ReadonlySet<string>, lockedInputs: readonly BoardEdge[], present: ReadonlySet<string>): BoardEdge[] {
  const edges = [...targetEdges.filter((e) => !lockedSet.has(e.to[0]) || e.system), ...lockedInputs];
  const seen = new Set(edges.map(edgeKey));
  for (const e of currentEdges) {
    const key = edgeKey(e);
    if (e.system && present.has(e.from[0]) && present.has(e.to[0]) && !seen.has(key)) {
      edges.push(e);
      seen.add(key);
    }
  }
  return edges;
}

/**
 * 回到快照 target，同时保留 current 里系统写入的状态：
 * - 晚于快照产出（不在 seenResults 中）、父任务在（合并后的）画板里的结果节点及其系统连线；父任务不在的随之消失；
 * - 任务节点的 last_submitted；
 * - 锁定任务的参数与输入连线（位置仍按快照），快照里没有的锁定任务连同其输入源节点一起保留；
 * - 视口与标题（不属于撤销步）。
 */
export function mergeSystemState(target: Board, current: Board, locked: ReadonlySet<string>, seenResults: ReadonlySet<string> = new Set()): Board {
  const currentById = new Map(current.nodes.map((n) => [n.id, n]));
  const nodes: BoardNode[] = target.nodes.map((n) => mergedTaskNode(n, currentById.get(n.id), locked));
  const present = new Set(nodes.map((n) => n.id));
  const add = (n: BoardNode | undefined) => {
    if (!n || present.has(n.id)) return;
    nodes.push(n);
    present.add(n.id);
  };

  const lockedHere = current.nodes.filter((n) => n.type === "task" && locked.has(n.id)).map((n) => n.id);
  const lockedSet = new Set(lockedHere);
  const lockedInputs = current.edges.filter((e) => lockedSet.has(e.to[0]) && !e.system);
  lockedHere.forEach((id) => add(currentById.get(id)));
  lockedInputs.forEach((e) => add(currentById.get(e.from[0])));

  for (const e of current.edges) {
    if (isFreshResultEdge(e, present, seenResults, currentById)) add(currentById.get(e.to[0]));
  }

  const edges = mergeEdges(target.edges, current.edges, lockedSet, lockedInputs, present);
  return { ...target, title: current.title, viewport: current.viewport, last_model: current.last_model, nodes, edges };
}
