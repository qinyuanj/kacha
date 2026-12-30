// 画板上下文菜单：按右键对象给条目（动作 + 文案 + 置灰原因）。执行由画布按 action 分派到与节点按钮相同的逻辑；
// 拖线建节点的多候选菜单复用同一组 action；节点按钮与放大预览也是现行入口。
import { isVideoResult, type Board, type BoardEdge, type BoardNode, type TaskNode } from "./board";
import { findModel, type CapabilityTable } from "./capabilities";
import { imagePortIndex } from "./graph";
import { countLabel } from "./history";
import { effectiveRegionRender } from "./region";
import { regionEntryHidden } from "./regionEntry";
import { addAsReferenceTarget, LOCKED_HINT, regenerateBlocker, variantBlocker } from "./iterate";

export type MenuTarget = { kind: "pane" } | { kind: "node"; nodeId: string } | { kind: "edge"; edge: BoardEdge };

export type BoardAction =
  | "newPrompt"
  | "newTask"
  | "addReferences"
  | "paste"
  | "undo"
  | "redo"
  | "preview"
  | "copy"
  | "copyPromptParams"
  | "saveAs"
  | "openTaskDir"
  | "relocate"
  | "continueEditing"
  | "addAsReference"
  | "generateVariant"
  | "delete"
  | "run"
  | "cancel"
  | "regenerate"
  | "toggleSettings"
  | "viewSendText"
  | "disconnect"
  | "editRegion"
  | "exportPack"
  | "importPack";

export interface MenuItem {
  action: BoardAction;
  label: string;
  /** 非空 = 置灰，并作为不可用原因显示。 */
  disabledReason: string | null;
  /** 与上一条不是同类操作：在它上方画分隔线。 */
  separatorBefore?: boolean;
}

export interface MenuFacts {
  board: Board;
  table: CapabilityTable;
  /** 弹菜单时的选区（已按 selectionForMenu 换过）。 */
  selected: ReadonlySet<string>;
  /** 排队 / 执行中的任务节点。 */
  locked: ReadonlySet<string>;
  /** 设置已原地展开的任务节点（不存盘）。 */
  expanded: ReadonlySet<string>;
  /** 缺图节点 id 集合：与浮条 / 快捷键共用缺图判断，隐藏区域入口。 */
  missing?: ReadonlySet<string>;
  undoLabel: string | null;
  redoLabel: string | null;
}

const item = (action: BoardAction, label: string, disabledReason: string | null = null): MenuItem => ({ action, label, disabledReason });

/** 各组内按常用程度排，组间加分隔线；空组跳过。删除等破坏性操作单独成组放最后。 */
const grouped = (...groups: MenuItem[][]): MenuItem[] =>
  groups.filter((g) => g.length > 0).flatMap((g, gi) => g.map((it, i) => (gi > 0 && i === 0 ? { ...it, separatorBefore: true } : it)));

export function menuItems(target: MenuTarget, facts: MenuFacts): MenuItem[] {
  switch (target.kind) {
    case "pane":
      return paneMenuItems();
    case "node":
      return nodeMenuItems(target.nodeId, facts);
    case "edge":
      return edgeMenuItems(target.edge, facts);
  }
}

function paneMenuItems(): MenuItem[] {
  return grouped([item("newPrompt", "新建提示词"), item("newTask", "新建生成任务"), item("addReferences", "添加参考图…")], [item("paste", "粘贴")]);
}

// 仅当选区里恰好有一个任务节点时才提供「加为参考图」，不在单选或无任务时摆常驻灰项。
function addAsReferenceIfApplicable({ board, selected, locked }: MenuFacts): MenuItem[] {
  const refTarget = addAsReferenceTarget(board, [...selected]);
  if (!refTarget.ok) return [];
  return [item("addAsReference", "加为参考图", locked.has(refTarget.taskId) ? LOCKED_HINT : null)];
}

/** 有父任务时提供「生成变体」；父任务已删除时不摆永远不可点的灰项。 */
function generateVariantIfApplicable(board: Board, nodeId: string, locked: ReadonlySet<string>): MenuItem[] {
  const blocker = variantBlocker(board, nodeId, locked);
  if (blocker === "父任务已删除") return [];
  return [item("generateVariant", "生成变体", blocker)];
}

function nodeMenuItems(nodeId: string, facts: MenuFacts): MenuItem[] {
  const { board, selected, locked } = facts;
  const node = board.nodes.find((n) => n.id === nodeId);
  if (selected.size > 1 && selected.has(nodeId)) return selectionMenuItems(node, facts);
  const regionItems = regionEntryHidden(node, { missing: facts.missing?.has(nodeId) }) ? [] : [item("editRegion", "框选修改区域…")];
  switch (node?.type) {
    case "reference":
      return grouped(
        [...regionItems, item("continueEditing", "以此继续编辑")],
        [item("copy", "复制")],
        [item("preview", "放大预览"), item("saveAs", "另存为…")],
        [item("delete", "删除")],
      );
    case "result":
      if (isVideoResult(node)) {
        return grouped(
          generateVariantIfApplicable(board, node.id, locked),
          [item("preview", "播放预览"), item("saveAs", "另存为…"), item("openTaskDir", "打开所在任务目录"), item("relocate", "重新定位")],
          [item("delete", "删除")],
        );
      }
      return grouped(
        [...regionItems, item("continueEditing", "以此继续编辑")],
        [item("copy", "复制"), item("copyPromptParams", "复制提示词与参数"), ...generateVariantIfApplicable(board, node.id, locked)],
        [item("preview", "放大预览"), item("saveAs", "另存为…")],
        [item("delete", "删除")],
      );
    case "task":
      return taskMenuItems(node, facts);
    case "prompt":
      return grouped([item("copy", "复制")], [item("delete", "删除")]);
    default:
      return [];
  }
}

function selectionMenuItems(node: BoardNode | undefined, facts: MenuFacts): MenuItem[] {
  const { board, selected } = facts;
  const hasImage = board.nodes.some((n) => selected.has(n.id) && (n.type === "reference" || (n.type === "result" && !isVideoResult(n))));
  const canAddRef = node?.type === "result" && !isVideoResult(node);
  return grouped(
    [...(hasImage ? [item("continueEditing", "以此继续编辑")] : []), ...(canAddRef ? addAsReferenceIfApplicable(facts) : [])],
    [item("copy", countLabel("复制", selected.size))],
    [item("delete", countLabel("删除", selected.size))],
  );
}

function taskMenuItems(node: TaskNode, facts: MenuFacts): MenuItem[] {
  const busy = facts.locked.has(node.id);
  const runGroup = busy
    ? [item("cancel", "取消")]
    : [item("run", "运行"), ...(regenerateBlocker(node) === null ? [item("regenerate", "重新生成")] : [])];
  return grouped(runGroup, [item("copy", "复制")], [item("delete", "删除")]);
}

function edgeMenuItems(edge: BoardEdge, facts: MenuFacts): MenuItem[] {
  if (edge.system) return [];
  const reason = facts.locked.has(edge.to[0]) ? LOCKED_HINT : null;
  const task = facts.board.nodes.find((n) => n.id === edge.to[0]);
  const missingSource = Boolean(facts.missing?.has(edge.from[0]));
  const regionable = !missingSource && imagePortIndex(edge.to[1]) !== null && task?.type === "task" && effectiveRegionRender(findModel(facts.table, task.model)) !== null;
  return grouped(regionable ? [item("editRegion", "框选修改区域", reason)] : [], [item("disconnect", "断开", reason)]);
}

/** 右键落在未选中节点上先把选区换成该节点；落在选区内保持原选区。 */
export function selectionForMenu(selected: ReadonlySet<string>, nodeId: string): ReadonlySet<string> {
  return selected.has(nodeId) ? selected : new Set([nodeId]);
}

type Size = { width: number; height: number };

/** 菜单左上角尽量落在点击处，超出窗口右 / 下边缘时推回窗口内。 */
export function clampMenuPosition(at: { x: number; y: number }, menu: Size, win: Size): { x: number; y: number } {
  return { x: Math.max(0, Math.min(at.x, win.width - menu.width)), y: Math.max(0, Math.min(at.y, win.height - menu.height)) };
}
