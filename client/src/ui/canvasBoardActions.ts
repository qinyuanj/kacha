// 画布动作（BoardActions）的构造：右键菜单、节点按钮与放大预览共用的迭代、草稿、
// 预览、区域编辑、变体与重新定位。每个动作一个模块顶层工厂函数，画布组件只把 ref、本地状态 setter
// 与写入入口接进来；行为、文案与日志字段与拆分前逐字一致。
import type { Dispatch, MutableRefObject, SetStateAction } from "react";
import { isVideoResult, type Board, type BoardEdge } from "../core/board";
import { findModel, type CapabilityTable } from "../core/capabilities";
import { continueEditingChange, regionAutoCreateChange, type BoardChange, type EditResult } from "../core/edit";
import { modelSwitchConflict, videoModeSwitchConflict, type EdgeSwitchConflict } from "../core/videoSwitch";
import { errorText } from "../core/errors";
import type { ExpandOverrides } from "../core/expand";
import { LOCKED_HINT, availableSourceEditChoice, producerOf } from "../core/iterate";
import { basename, dirname, joinPath, resolveFromRoot, toRootRelative } from "../core/paths";
import { REGION_NO_AUTO_MODEL_TEXT, regionEntryState, type RegionEntryState } from "../core/regionEntry";
import { findReferenceFile, findResultFile } from "../core/relocate";
import { availableModels, availableSourceModels, defaultEditModel, type Discovery, type SourceState } from "../core/settings";
import type { ImageInfo, ShellPort } from "../shell/port";
import { RELOCATE_TEXT, REGION_TEXT, VARIANT_TEXT } from "./boardText";
import { ARCHIVE_TEXT } from "./boardText";
import { imageNodeOf, nodePreviewRequest, regionEditRequest, type ImageNode } from "./canvasPreview";
import { posOf } from "./canvasPoint";
import { notifyFileRelocated, type BoardActions } from "./context";
import type { PreviewRequest } from "./PreviewDialog";

/** 缺图节点重新定位的两条路：pick = 选本机文件，search = 在数据根内按身份找。 */
type RelocateMode = BoardActions["relocate"] extends (nodeId: string, mode: infer M) => void ? M : never;

/** 重新定位的日志结局：成功，或未找到 / 读不了。 */
type RelocateOutcome = { ok: true } | { ok: false; reason: "not_found" | "unreadable" };

/**
 * 画布动作的依赖：画板与能力表、跨渲染状态（ref）、本地状态 setter 与各类写入入口。
 * apply 是画布组件里那层（只读拒绝、提示原因、按建议选中），会返回试算结果的写入入口。
 */
export interface CanvasBoardActionsDeps {
  table: CapabilityTable;
  /** 画板文件名，只用于日志。 */
  boardFile: string;
  userRoot: string;
  discovery: Discovery;
  /** 多来源状态（每源是否已配密钥、发现与协议）；提供时节点模型选项用来源限定标识。 */
  sources?: readonly SourceState[];
  favoriteModels?: readonly string[];
  onToggleFavoriteModel?: (favoriteId: string) => void;
  concurrency: number;
  /** 画板写入：被拒或需告知时提示原因，并在有建议选中时切换选区。 */
  apply: (change: BoardChange) => EditResult | null;
  boardRef: MutableRefObject<Board>;
  selectedRef: MutableRefObject<ReadonlySet<string>>;
  /** 排队 / 执行中的任务节点：框选修改区域不再可用。 */
  lockedRef: MutableRefObject<ReadonlySet<string>>;
  /** 「以此继续编辑」的一次性聚焦请求：权威值在这个 ref 上。 */
  focusPromptRef: MutableRefObject<string | null>;
  requestPromptFocus: (promptId: string | null) => void;
  setPromptDrafts: Dispatch<SetStateAction<ReadonlyMap<string, string>>>;
  setExpandOverrides: Dispatch<SetStateAction<ExpandOverrides>>;
  /** 打开放大预览弹窗（画布组件负责 nonce 递增）。 */
  showPreview: (req: PreviewRequest) => void;
  /** 读到的图片信息进缓存：刚重定位的图片不等下一轮批量读取。 */
  primeImageInfo: (absPath: string, info: ImageInfo) => void;
  /** 生成变体：按 resultId 的父任务目录重跑。 */
  onRegenerate: (taskId: string, fromTaskId?: string) => void;
  toast: (message: string) => void;
  /** perform 依赖每次渲染重建的新建类函数，经 ref 取最新一版，动作对象因此可以稳定。 */
  performRef: MutableRefObject<BoardActions["perform"]>;
  /** 壳端口：选文件、上传参考图、读图片信息、在数据根里找文件与日志。 */
  port: ShellPort;
  readOnly?: boolean;
  missingRef?: MutableRefObject<ReadonlySet<string>>;
  onRegionSaved?: (taskId: string) => void;
}

/** 「以此继续编辑」：新建的提示词选中并取一次性聚焦，新建的任务节点（新提示词接的那个）也默认展开。 */
function continueEditingAction(deps: CanvasBoardActionsDeps): BoardActions["continueEditing"] {
  return (nodeId, sourceLayer = null, at) => {
    const r = deps.apply(continueEditingChange(deps.selectedRef.current, nodeId, sourceLayer, at ? posOf(at) : null));
    const promptId = r?.step && r.selection?.[0];
    if (!promptId) return;
    const taskId = r.board.edges.find((e) => e.from[0] === promptId && e.to[1] === "positive")?.to[0];
    if (taskId) deps.setExpandOverrides((o) => new Map([...o, [taskId, true]]));
    deps.requestPromptFocus(promptId);
  };
}

/** 提示词等待三选一的未提交文本：null = 清掉；没有变化时返回原 Map（不触发重渲染）。 */
function setPromptDraftAction(deps: CanvasBoardActionsDeps): BoardActions["setPromptDraft"] {
  return (promptId, text) =>
    deps.setPromptDrafts((d) => {
      if (text === null ? !d.has(promptId) : d.get(promptId) === text) return d;
      const next = new Map(d);
      if (text === null) next.delete(promptId);
      else next.set(promptId, text);
      return next;
    });
}

/** 一次性聚焦请求：仍指向该提示词时清掉并返回 true（只聚焦一次）。 */
function takePromptFocusAction(deps: CanvasBoardActionsDeps): BoardActions["takePromptFocus"] {
  return (promptId) => {
    if (deps.focusPromptRef.current !== promptId) return false;
    deps.requestPromptFocus(null);
    return true;
  };
}

/** 放大预览：参考图 / 结果节点才有请求，其余静默不弹。 */
function previewNodeAction(deps: CanvasBoardActionsDeps): BoardActions["previewNode"] {
  return (nodeId) => {
    const req = nodePreviewRequest(deps.boardRef.current, deps.table, deps.userRoot, nodeId, deps.lockedRef.current, Boolean(deps.readOnly));
    if (!req) return;
    deps.showPreview(req);
  };
}

/**
 * 任务端口行「指示区域」：锁定任务只提示锁定；模型不支持框选区域时给拒绝原因；
 * 线找到了但源节点不是参考图 / 结果节点时静默（与拆分前一致，不额外提示）。
 */
function editRegionAction(deps: CanvasBoardActionsDeps): BoardActions["editRegion"] {
  return (taskId, ref) => {
    if (deps.readOnly) return deps.toast(ARCHIVE_TEXT.readOnly);
    if (deps.lockedRef.current.has(taskId)) return deps.toast(LOCKED_HINT);
    const board = deps.boardRef.current;
    const result = regionEditRequest(board, deps.table, deps.userRoot, taskId, ref, deps.lockedRef.current, Boolean(deps.readOnly));
    if (result.kind === "refuse") {
      const edge = board.edges.find((e) => e.from[0] === ref.from[0] && e.from[1] === ref.from[1] && e.to[0] === ref.to[0] && e.to[1] === ref.to[1]);
      const stashed = edge?.region?.rects.length ?? 0;
      return deps.toast(stashed > 0 ? `${REGION_TEXT.unsupported}（已保留的 ${stashed} 个区域不会丢失，切回支持模型即可恢复）` : REGION_TEXT.unsupported);
    }
    if (result.kind === "ignore") return;
    deps.showPreview(result.req);
  };
}

/** 区域入口里可直达预览的两种已连线状态。 */
type ConnectedRegionState = Extract<RegionEntryState, { kind: "single_editable" | "fanout" }>;
type UnconnectedRegionState = Extract<RegionEntryState, { kind: "unconnected" }>;
type UnsupportedRegionState = Extract<RegionEntryState, { kind: "unsupported" }>;

interface AutoCreatedRegion {
  board: Board;
  taskId: string;
  edge: BoardEdge;
}

/** 图片节点区域入口：严格按单一状态解析器处理 7 种前置状态。 */
function startRegionEditAction(deps: CanvasBoardActionsDeps): BoardActions["startRegionEdit"] {
  return (nodeId) => {
    const board = deps.boardRef.current;
    const state = regionEntryState(board, deps.table, deps.discovery, deps.lockedRef.current, nodeId, {
      readOnly: deps.readOnly,
      missing: deps.missingRef?.current.has(nodeId),
      sources: deps.sources,
    });
    handleRegionEntry(deps, board, nodeId, state);
  };
}

/** 锁定与不支持态只给提示；其余状态返回 null。 */
function regionNoticeText(state: RegionEntryState): string | null {
  switch (state.kind) {
    case "locked":
      return state.reason;
    case "unsupported":
      return unsupportedRegionText(state);
    default:
      return null;
  }
}

/** 按入口状态分派；静默态与不可直达的状态不产生副作用。 */
function handleRegionEntry(deps: CanvasBoardActionsDeps, board: Board, nodeId: string, state: RegionEntryState): void {
  const notice = regionNoticeText(state);
  if (notice !== null) {
    deps.toast(notice);
    return;
  }
  if (state.kind === "unconnected") {
    handleUnconnectedRegion(deps, board, nodeId, state);
    return;
  }
  if (state.kind === "single_editable" || state.kind === "fanout") {
    openRegionByKey(deps, board, connectedPickKey(state));
  }
}

function unsupportedRegionText(state: UnsupportedRegionState): string {
  if (state.stashedCount > 0) {
    return `${state.modelName} 不支持框选修改区域（已保留 ${state.stashedCount} 个暂存区域，切回支持模型即可恢复）`;
  }
  return `${state.modelName} 不支持框选修改区域`;
}

function connectedPickKey(state: ConnectedRegionState): string | null {
  return state.kind === "single_editable" ? state.targetKey : state.defaultTargetKey;
}

function handleUnconnectedRegion(deps: CanvasBoardActionsDeps, board: Board, nodeId: string, state: UnconnectedRegionState): void {
  if (!state.canAutoCreate) {
    deps.toast(REGION_NO_AUTO_MODEL_TEXT);
    return;
  }
  autoCreateRegionAndPreview(deps, board, nodeId);
}

function appliedPromptId(result: EditResult | null): string | undefined {
  if (!result || !result.step) return undefined;
  return result.selection?.[0];
}

/** 自动创建的新任务：正向提示词连线与新任务图片连线都存在时才算成功。 */
function autoCreatedLink(board: Board, nodeId: string, promptId: string): { taskId: string; edge: BoardEdge } | null {
  const positive = board.edges.find((e) => e.from[0] === promptId && e.to[1] === "positive");
  const taskId = positive?.to[0];
  if (!taskId) return null;
  const edge = board.edges.find((e) => e.from[0] === nodeId && e.to[0] === taskId);
  if (!edge) return null;
  return { taskId, edge };
}

function applyAutoCreatedRegion(deps: CanvasBoardActionsDeps, nodeId: string): AutoCreatedRegion | null {
  const result = deps.apply(regionAutoCreateChange(nodeId));
  const promptId = appliedPromptId(result);
  if (!result || !promptId) return null;
  const link = autoCreatedLink(result.board, nodeId, promptId);
  if (!link) return null;
  return { board: result.board, taskId: link.taskId, edge: link.edge };
}

/** 默认编辑模型与自动新建任务的模型不同时，返回自动选用的模型显示名；否则为 null。 */
function autoSwitchedModelName(table: CapabilityTable, board: Board, taskId: string, prevDefault: string | null): string | null {
  const task = board.nodes.find((n) => n.id === taskId);
  if (!prevDefault || !task || task.type !== "task" || task.model === prevDefault) return null;
  const chosen = findModel(table, task.model);
  return chosen ? chosen.display_name : task.model;
}

function autoCreateRegionAndPreview(deps: CanvasBoardActionsDeps, board: Board, nodeId: string): void {
  const prevDefault = deps.sources
    ? availableSourceEditChoice(deps.table, deps.sources, board.last_model).modelId || null
    : defaultEditModel(deps.table, deps.discovery, board.last_model)?.model_id ?? null;
  const created = applyAutoCreatedRegion(deps, nodeId);
  if (!created) return;
  deps.setExpandOverrides((o) => new Map([...o, [created.taskId, true]]));
  const switchedTo = autoSwitchedModelName(deps.table, created.board, created.taskId, prevDefault);
  if (switchedTo) deps.toast(`默认模型不支持框选区域，已自动选用 ${switchedTo}`);
  openRegionPreview(deps, created.board, created.taskId, created.edge);
}

function openRegionByKey(deps: CanvasBoardActionsDeps, board: Board, pickKey: string | null): void {
  const edge = board.edges.find((e) => `${e.from.join(":")}->${e.to.join(":")}` === pickKey);
  if (!edge) return;
  openRegionPreview(deps, board, edge.to[0], edge);
}

function openRegionPreview(deps: CanvasBoardActionsDeps, board: Board, taskId: string, edge: BoardEdge): void {
  const opened = regionEditRequest(board, deps.table, deps.userRoot, taskId, { from: edge.from, to: edge.to }, deps.lockedRef.current, Boolean(deps.readOnly));
  if (opened.kind === "preview") deps.showPreview(opened.req);
}

/** 生成变体：按结果节点的父任务目录重跑；父任务已删除时提示（与菜单置灰原因不同，这里可能刚被撤销掉）。 */
function generateVariantAction(deps: CanvasBoardActionsDeps): BoardActions["generateVariant"] {
  return (resultId) => {
    const b = deps.boardRef.current;
    const result = b.nodes.find((n) => n.id === resultId);
    const parent = producerOf(b, resultId);
    if (result?.type !== "result" || !parent) return deps.toast(VARIANT_TEXT.parentGone);
    deps.onRegenerate(parent.id, result.task_id);
  };
}

/** 重新定位的日志：类别固定，字段与拆分前逐字一致（成功 / 未找到 / 读不了）。 */
function relocateLog(deps: CanvasBoardActionsDeps, node: ImageNode, mode: RelocateMode) {
  return (outcome: RelocateOutcome): void => deps.port.ui.log("relocate", { board_file: deps.boardFile, node_id: node.id, node_type: node.type, mode, ...outcome });
}

/** 重新定位没找到时的提示：结果是文件名，参考图是显示名；视频结果不提示手选图片文件。 */
function relocateMissingText(node: ImageNode): string {
  if (node.type === "result") {
    return isVideoResult(node) ? RELOCATE_TEXT.videoMissing(node.file) : RELOCATE_TEXT.missing(node.file);
  }
  return RELOCATE_TEXT.missing(node.display_name);
}

/** 若定位到的视频在任务目录内且同目录存在 poster.jpg，则顺带返回相对路径以恢复封面显示。 */
async function findSiblingPoster(deps: CanvasBoardActionsDeps, videoAbsPath: string): Promise<string | undefined> {
  const posterAbs = joinPath(dirname(videoAbsPath), "poster.jpg");
  const exists = await deps.port.files.isFile(posterAbs).catch(() => false);
  return exists ? toRootRelative(deps.userRoot, posterAbs) : undefined;
}

/** 选视频文件重定位：通过桌面端流式导入（或复用数据根内视频），不走图片上传与 inspectImage。 */
async function relocateVideoByPick(deps: CanvasBoardActionsDeps, node: ImageNode): Promise<void> {
  const logRelocate = relocateLog(deps, node, "pick");
  const fallbackName = node.type === "result" ? node.file : node.display_name;
  try {
    const picked = await deps.port.media.pickVideo();
    if (!picked) return;
    const abs = resolveFromRoot(deps.userRoot, picked.path);
    const ok = await deps.port.files.isFile(abs).catch(() => false);
    if (!ok) {
      logRelocate({ ok: false, reason: "unreadable" });
      return deps.toast(RELOCATE_TEXT.unreadable(picked.name, "视频文件不可读"));
    }
    const poster = await findSiblingPoster(deps, abs);
    deps.apply({
      kind: "relocate",
      nodeId: node.id,
      path: picked.path,
      sha256: picked.sha256,
      fileName: picked.name,
      picked: true,
      ...(poster ? { poster } : {}),
    });
    notifyFileRelocated();
    logRelocate({ ok: true });
  } catch (e) {
    logRelocate({ ok: false, reason: "unreadable" });
    deps.toast(RELOCATE_TEXT.unreadable(fallbackName, errorText(e)));
  }
}

/** 选文件重定位：本机文件先上传到当前数据根，再更新节点引用。 */
async function relocateByPick(deps: CanvasBoardActionsDeps, node: ImageNode): Promise<void> {
  const logRelocate = relocateLog(deps, node, "pick");
  const files = await deps.port.media.pickImages(false);
  if (!files.length) return;
  const file = files[0];
  try {
    const uploaded = await deps.port.media.uploadReference(file);
    const abs = resolveFromRoot(deps.userRoot, uploaded.path);
    const info = await deps.port.files.inspectImage(abs);
    deps.primeImageInfo(abs, info);
    deps.apply({ kind: "relocate", nodeId: node.id, path: uploaded.path, sha256: info.sha256, fileName: file.name, picked: true });
    logRelocate({ ok: true });
  } catch (e) {
    logRelocate({ ok: false, reason: "unreadable" });
    deps.toast(RELOCATE_TEXT.unreadable(file.name, errorText(e)));
  }
}

/** 在数据根内按身份找：结果按 task_id 找任务目录，参考图按 sha256 找文件。 */
async function relocateBySearch(deps: CanvasBoardActionsDeps, node: ImageNode): Promise<void> {
  const logRelocate = relocateLog(deps, node, "search");
  const abs =
    node.type === "result"
      ? await findResultFile(deps.port.core.relocateFs, deps.userRoot, { task_id: node.task_id, file: node.file })
      : await findReferenceFile(deps.port.core.relocateFs, deps.userRoot, { sha256: node.sha256, display_name: node.display_name });
  if (!abs) {
    logRelocate({ ok: false, reason: "not_found" });
    return deps.toast(relocateMissingText(node));
  }
  if (node.type === "result" && isVideoResult(node)) {
    const ok = await deps.port.files.isFile(abs).catch(() => false);
    if (!ok) {
      logRelocate({ ok: false, reason: "unreadable" });
      return deps.toast(RELOCATE_TEXT.unreadable(basename(abs), "视频文件不可读"));
    }
    const poster = await findSiblingPoster(deps, abs);
    deps.apply({
      kind: "relocate",
      nodeId: node.id,
      path: toRootRelative(deps.userRoot, abs),
      sha256: "",
      fileName: basename(abs),
      picked: false,
      ...(poster ? { poster } : {}),
    });
    notifyFileRelocated();
    logRelocate({ ok: true });
    return;
  }
  try {
    const info = await deps.port.files.inspectImage(abs);
    deps.primeImageInfo(abs, info);
    deps.apply({ kind: "relocate", nodeId: node.id, path: toRootRelative(deps.userRoot, abs), sha256: info.sha256, fileName: basename(abs), picked: false });
    logRelocate({ ok: true });
  } catch (e) {
    logRelocate({ ok: false, reason: "unreadable" });
    deps.toast(RELOCATE_TEXT.unreadable(basename(abs), errorText(e)));
  }
}

/** 缺图 / 缺失视频节点重新定位：pick = 选文件，search = 在数据根内按身份找。 */
function relocateAction(deps: CanvasBoardActionsDeps): BoardActions["relocate"] {
  return (nodeId, mode) =>
    void (async () => {
      const node = imageNodeOf(deps.boardRef.current, nodeId);
      if (!node) return;
      if (mode === "pick") {
        return node.type === "result" && isVideoResult(node) ? relocateVideoByPick(deps, node) : relocateByPick(deps, node);
      }
      return relocateBySearch(deps, node);
    })();
}

/** 带冲突确认的切换：无冲突直接应用；有不兼容图片连线时弹窗确认，确认后原子断开并切换，取消不动。 */
function confirmSwitch(
  deps: CanvasBoardActionsDeps,
  conflict: EdgeSwitchConflict | null,
  direct: BoardChange,
  withDisconnect: BoardChange,
): void {
  if (!conflict) {
    deps.apply(direct);
    return;
  }
  void deps.port.ui
    .ask(conflict.message, {
      title: conflict.title,
      kind: "warning",
      okLabel: conflict.okLabel,
      cancelLabel: "取消",
    })
    .then((confirmed) => {
      if (confirmed) deps.apply(withDisconnect);
    });
}

function switchModelAction(deps: CanvasBoardActionsDeps): BoardActions["switchModel"] {
  return (taskId, model) => {
    const conflict = modelSwitchConflict(deps.boardRef.current, deps.table, taskId, model);
    confirmSwitch(
      deps,
      conflict,
      { kind: "setModel", taskId, model },
      { kind: "setModel", taskId, model, disconnectConflicts: true },
    );
  };
}

function switchVideoModeAction(deps: CanvasBoardActionsDeps): BoardActions["switchVideoMode"] {
  return (taskId, mode) => {
    const conflict = videoModeSwitchConflict(deps.boardRef.current, deps.table, taskId, mode);
    confirmSwitch(
      deps,
      conflict,
      { kind: "setVideoParams", taskId, patch: { mode } },
      { kind: "setVideoParams", taskId, patch: { mode }, disconnectConflicts: true },
    );
  };
}

/** 画布动作：右键菜单、节点按钮与放大预览共用的一套写入口。 */
export function canvasBoardActions(deps: CanvasBoardActionsDeps): BoardActions {
  return {
    perform: (action, target, at) => deps.performRef.current(action, target, at),
    table: deps.table,
    userRoot: deps.userRoot,
    availableModels: availableModels(deps.table, deps.discovery),
    ...(deps.sources ? { availableSourceModels: availableSourceModels(deps.table, deps.sources) } : {}),
    favoriteModels: deps.favoriteModels,
    onToggleFavoriteModel: deps.onToggleFavoriteModel,
    concurrency: deps.concurrency,
    apply: (change) => deps.apply(change),
    switchModel: switchModelAction(deps),
    switchVideoMode: switchVideoModeAction(deps),
    continueEditing: continueEditingAction(deps),
    setPromptDraft: setPromptDraftAction(deps),
    takePromptFocus: takePromptFocusAction(deps),
    addAsReference: (resultId, sourceLayer = null) => void deps.apply({ kind: "addAsReference", resultId, selected: [...deps.selectedRef.current], sourceLayer }),
    previewNode: previewNodeAction(deps),
    editRegion: editRegionAction(deps),
    startRegionEdit: startRegionEditAction(deps),
    onRegionSaved: deps.onRegionSaved,
    generateVariant: generateVariantAction(deps),
    relocate: relocateAction(deps),
  };
}
