// 视频输入模式切换与不兼容模型切换的冲突检测（纯函数）：
// 负责找出与目标模式或目标模型互斥/不兼容的已有图片连线，供界面二次确认与 editBoard 原子断开共用。
import { findTask, type Board, type BoardEdge, type VideoInputMode } from "./board";
import { findModel, isVideoModel, type CapabilityTable, type VideoCapability } from "./capabilities";
import { imageEdges, imagePortIndex, isKeyframePort, keyframeEdges, keyframePortLabel, taskImageEdges } from "./graph";
import { defaultVideoMode, normalizeVideoParams, videoModeLabel, videoModeOf } from "./video";

export interface EdgeSwitchConflict {
  /** 与目标模式或目标模型不兼容、需要断开的连线列表。 */
  edges: BoardEdge[];
  /** 面向用户的确认弹窗标题。 */
  title: string;
  /** 面向用户的确认弹窗正文（明确列出将被断开的连线端口）。 */
  message: string;
  /** 确认按钮文案。 */
  okLabel: string;
}

function edgeLabels(edges: readonly BoardEdge[]): string {
  return edges
    .map((e) => {
      if (isKeyframePort(e.to[1])) return keyframePortLabel(e.to[1]);
      const idx = imagePortIndex(e.to[1]);
      return idx !== null ? `图${idx + 1}` : e.to[1];
    })
    .join("、");
}

function makeConflict(edges: BoardEdge[], title: string, reason: string): EdgeSwitchConflict | null {
  if (edges.length === 0) return null;
  return {
    edges,
    title,
    message: `${reason}，需要断开 ${edges.length} 条不兼容图片连线（${edgeLabels(edges)}）。是否继续？`,
    okLabel: "断开并切换",
  };
}

/** 切换视频输入模式前的冲突检测：仅当目标模式受模型支持且与当前模式不同、且存在互斥图片连线时返回冲突。 */
export function videoModeSwitchConflict(
  board: Board,
  table: CapabilityTable,
  taskId: string,
  nextMode: VideoInputMode,
): EdgeSwitchConflict | null {
  const task = findTask(board, taskId);
  const model = task && findModel(table, task.model);
  if (!task || !isVideoModel(model)) return null;
  if (!model.video.workflows.includes(nextMode)) return null;
  if (videoModeOf(task, model) === nextMode) return null;
  const conflicts = nextMode === "multi_reference" ? keyframeEdges(board, taskId) : imageEdges(board, taskId);
  return makeConflict(conflicts, "切换视频输入模式", `切换到「${videoModeLabel(nextMode)}」模式`);
}

function videoTargetConflicts(board: Board, taskId: string, targetVideo: VideoCapability, nextMode: VideoInputMode): BoardEdge[] {
  const supportsKeyframe = targetVideo.workflows.includes("keyframe");
  const supportsMultiRef = targetVideo.workflows.includes("multi_reference");
  if (!supportsKeyframe && !supportsMultiRef) return taskImageEdges(board, taskId);
  if (nextMode === "keyframe") return imageEdges(board, taskId);
  const refs = imageEdges(board, taskId);
  const overflow = refs.slice(targetVideo.max_references);
  return [...keyframeEdges(board, taskId), ...overflow];
}

/**
 * 切换模型前的视频端口冲突检测：
 * - 切往视频模型：按目标模型归一化后的输入模式与参考图上限找出不兼容的关键帧 / 参考图连线；
 * - 切往图片模型：仅当节点存在关键帧连线（图片模型无首尾帧端口）时返回冲突；图片模型间互切沿用「不自动删线、标红提示」。
 */
export function modelSwitchConflict(
  board: Board,
  table: CapabilityTable,
  taskId: string,
  nextModelId: string,
): EdgeSwitchConflict | null {
  const task = findTask(board, taskId);
  if (!task || task.model === nextModelId) return null;
  const target = findModel(table, nextModelId);
  if (!target) return null;
  if (!isVideoModel(target)) {
    const conflicts = keyframeEdges(board, taskId);
    return makeConflict(conflicts, "切换模型", `切换到「${target.display_name}」`);
  }
  const nextMode = task.video !== undefined ? normalizeVideoParams(target.video, task.video).mode : defaultVideoMode(target.video);
  const conflicts = videoTargetConflicts(board, taskId, target.video, nextMode);
  return makeConflict(conflicts, "切换模型", `切换到「${target.display_name}」`);
}
