import {
  Background,
  Controls,
  MiniMap,
  ReactFlow,
  useConnection,
  useReactFlow,
  type Connection,
  type Edge,
  type Node,
} from "@xyflow/react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { isVideoResult, type Board } from "../core/board";
import { findModel, type CapabilityTable } from "../core/capabilities";
import type { BoardAction, MenuFacts } from "../core/contextMenu";
import type { BoardChange, EditResult, ImportedImage } from "../core/edit";
import { toggleExpanded } from "../core/expand";
import { resultCopyText } from "../core/hoverInfo";
import { lineage } from "../core/iterate";
import { connectablePorts, type DragFrom, type DragState } from "../core/ports";
import type { NodeRunState } from "../core/runner";
import type { Discovery, SourceState } from "../core/settings";
import type { AwaitingResumePredicate } from "../core/submission";
import type { EffectiveTheme } from "../core/theme";
import { canvasBoardActions } from "./canvasBoardActions";
import { canvasCommands, canvasDragCreate, type CanvasCommandDeps } from "./canvasCommands";
import { addImportedReferences, importImages, importPastedImages } from "./canvasDrop";
import { flowBookkeeping, flowHandlers } from "./canvasFlowHandlers";
import {
  blockNativeContextMenu,
  connectionAllowed,
  connectionLineStyle,
  deleteKeyCodeFor,
  dragFromOf,
  edgeHoverMove,
  isOverlayBlocked,
  menuEntriesOf,
  menuViewFor,
  openEdgeMenu,
  openNodeContextMenu,
  openNodeTaskDirOf,
  openPaneContextMenu,
  openSelectionContextMenu,
  pickMenuAction,
  pickReferencesOf,
  pruneMeasured,
  saveNodeAsOf,
} from "./canvasFrame";
import { canvasNodes } from "./canvasNodes";
import { CanvasOverlays } from "./canvasOverlays";
import { executeCanvasPaste, useCanvasPaste } from "./canvasPaste";
import { canvasClassName, canvasEdges, canvasThemeProps, posOf } from "./canvasPoint";
import { livePreviewRequest } from "./canvasPreview";
import { CanvasToolbar } from "./canvasToolbar";
import { BoardContext, primeImageInfo, type BoardActions } from "./context";
import { useShell } from "./shell";
import { errorText } from "../core/errors";
import { edgeTypes } from "./edges";
import { HoverProvider, useHoverLayer } from "./hoverInfo";
import { nodeTypes } from "./nodes";
import { DragContext } from "./ports";
import { executeCopySelection, useBoardKeyboard } from "./useBoardKeyboard";
import { useCanvasApply } from "./useCanvasApply";
import { useCanvasData } from "./useCanvasData";
import { imageImportPorts, useCanvasDrop } from "./useCanvasDrop";
import { useCanvasInteraction } from "./useCanvasInteraction";
import { useCanvasOverlaysState } from "./useCanvasOverlaysState";
import { useCanvasSelectionState } from "./useCanvasSelectionState";

type DragCreate = (action: BoardAction, from: DragFrom, at: { x: number; y: number }) => void;

interface Props {
  board: Board;
  boardFile: string;
  table: CapabilityTable;
  userRoot: string;
  apply: (change: BoardChange) => EditResult | null;
  check: (change: BoardChange) => EditResult | null;
  locked: ReadonlySet<string>;
  onUndo: () => void;
  onRedo: () => void;
  undoLabel: string | null;
  redoLabel: string | null;
  toast: (message: string) => void;
  discovery: Discovery;
  /** 多来源状态；提供时模型选项按 <来源>/<上游> 限定，任务按各自来源判断可运行性。 */
  sources?: readonly SourceState[];
  /** 本机模型收藏偏好；只供模型选择浮层展示与切换，不进入画板。 */
  favoriteModels?: readonly string[];
  onToggleFavoriteModel?: (favoriteId: string) => void;
  concurrency: number;
  runNodes: ReadonlyMap<string, NodeRunState>;
  handled: ReadonlySet<string>;
  apiKeyConfigured?: boolean;
  /** 按任务冻结来源判断是否等待配置密钥；缺省沿用 apiKeyConfigured 的全局旧逻辑。 */
  awaitingResume?: AwaitingResumePredicate;
  onRun: (selectedIds: string[]) => void;
  onCancelTask: (taskId: string) => void;
  onRegenerate: (taskId: string, fromTaskId?: string) => void;
  onViewSendText: (taskId: string) => void;
  toolbarSlot: HTMLElement | null;
  focus: { nodeId: string; nonce: number } | null;
  readOnly?: boolean;
  modalOpen?: boolean;
  theme: EffectiveTheme;
}

export function BoardCanvas({
  board,
  boardFile,
  table,
  userRoot,
  apply: applyChange,
  check,
  locked,
  onUndo,
  onRedo,
  undoLabel,
  redoLabel,
  toast,
  discovery,
  sources,
  favoriteModels,
  onToggleFavoriteModel,
  concurrency,
  runNodes,
  handled,
  apiKeyConfigured = true,
  awaitingResume,
  onRun,
  onCancelTask,
  onRegenerate,
  onViewSendText,
  toolbarSlot,
  focus,
  readOnly = false,
  modalOpen = false,
  theme,
}: Props) {
  const port = useShell();
  const flow = useReactFlow();
  const wrapper = useRef<HTMLDivElement>(null);
  const [measured, setMeasured] = useState<Record<string, { width?: number; height?: number }>>({});
  const [draggingNode, setDraggingNode] = useState(false);
  const [resizingNode, setResizingNode] = useState(false);
  const [regionPulseTaskId, setRegionPulseTaskId] = useState<string | null>(null);
  const pulseTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => { if (pulseTimer.current) clearTimeout(pulseTimer.current); }, []);
  const onRegionSaved = useCallback((taskId: string) => {
    if (pulseTimer.current) clearTimeout(pulseTimer.current);
    setRegionPulseTaskId(taskId);
    pulseTimer.current = setTimeout(() => setRegionPulseTaskId(null), 2400);
  }, []);
  const boardRef = useRef(board);
  boardRef.current = board;
  const lockedRef = useRef(locked);
  lockedRef.current = locked;

  const canvasSelection = useCanvasSelectionState(board);
  const {
    selectedNodes, selectedEdges, setSelectedNodes, setSelectedEdges, selectedRef, selection,
    expanded, setExpandOverrides, focusPrompt, focusPromptRef, requestPromptFocus, promptDrafts, setPromptDrafts,
  } = canvasSelection;
  const apply = useCanvasApply({ applyChange, toast, readOnly, setSelectedNodes, setSelectedEdges });
  const canvasData = useCanvasData({ board, boardFile, userRoot, table, locked, handled, runNodes, apiKeyConfigured, awaitingResume, sources, applyChange });
  const sourceStates = useMemo(
    () => (sources ? Object.fromEntries(sources.map((state) => [state.source.prefix, state])) : undefined),
    [sources],
  );
  const missingRef = useRef(canvasData.missing);
  missingRef.current = canvasData.missing;
  const overlays = useCanvasOverlaysState({ flow, selectedRef, setSelectedNodes, clearPromptFocus: () => requestPromptFocus(null) });
  const overlayBlocked = isOverlayBlocked(overlays.dialogOpen, modalOpen);
  const overlayBlockedRef = useRef(overlayBlocked);
  overlayBlockedRef.current = overlayBlocked;
  const startRegionEditRef = useRef<(nodeId: string) => void>(() => {});
  const nav = useCanvasInteraction({
    wrapper, boardRef, selection, dialogOpen: overlayBlockedRef, modalOpen, apply,
    isEditableTarget: port.ui.isEditableTarget,
    onStartRegionEdit: useCallback((nodeId: string) => startRegionEditRef.current(nodeId), []),
  });
  const hover = useHoverLayer();
  useEffect(() => {
    setMeasured((prev) => pruneMeasured(prev, board.nodes));
  }, [board.nodes]);

  const highlighted = useMemo(() => lineage(board, [...selectedNodes]), [board, selectedNodes]);
  const menuFacts = useCallback(
    (selected: ReadonlySet<string>): MenuFacts => ({ board, table, selected, locked, expanded, missing: canvasData.missing, undoLabel, redoLabel }),
    [board, table, locked, expanded, canvasData.missing, undoLabel, redoLabel],
  );
  const isValidConnection = useCallback((c: Edge | Connection) => connectionAllowed(board, table, locked, c), [board, table, locked]);
  const dragFrom = useConnection(dragFromOf);
  const drag = useMemo<DragState | null>(() => (dragFrom ? { from: dragFrom, ports: connectablePorts(board, dragFrom, isValidConnection) } : null), [dragFrom, board, isValidConnection]);
  const dragging = drag !== null;

  const nodes = useMemo<Node[]>(
    () =>
      canvasNodes({
        board, table, userRoot, selected: selectedNodes, measured,
        lineageNodes: highlighted.nodes, drag, focusPrompt, promptDrafts, missing: canvasData.missing,
        imageInfos: canvasData.imageInfos, alphaByNode: canvasData.alphaByNode, discovery, sources: sourceStates, concurrency, expanded, locked,
        readOnly, draggingNode, resizingNode, regionPulseTaskId,
        runStateOf: canvasData.runStateOf, statusOf: canvasData.statusOf, menuFacts,
      }),
    [board, table, userRoot, selectedNodes, measured, highlighted, drag, focusPrompt, promptDrafts, canvasData.missing, canvasData.imageInfos, canvasData.alphaByNode, discovery, sourceStates, concurrency, expanded, locked, readOnly, draggingNode, resizingNode, regionPulseTaskId, canvasData.runStateOf, canvasData.statusOf, menuFacts],
  );
  const edges = useMemo<Edge[]>(
    () => canvasEdges({ board, selectedEdges, selectedNodes, lineageEdges: highlighted.edges, dragging }),
    [board.edges, selectedEdges, selectedNodes, highlighted, dragging],
  );

  const bookkeeping = useRef(flowBookkeeping());
  const performDragCreateRef = useRef<DragCreate>(() => {});
  const handlers = flowHandlers({
    board, table, locked, apply, check, toast, ask: port.ui.ask, onCancelTask, nav, setMeasured, setSelectedNodes,
    onResizingChange: setResizingNode,
    performDragCreate: performDragCreateRef,
    screenToFlowPosition: (client) => flow.screenToFlowPosition(client),
    setCenter: (x, y, options) => flow.setCenter(x, y, options),
    getZoom: () => flow.getZoom(),
    wrapper, measured, refs: bookkeeping.current,
  });

  const performRef = useRef<BoardActions["perform"]>(() => {});
  const actions = useMemo(
    () =>
      canvasBoardActions({
        table, boardFile, userRoot, discovery, sources, concurrency, apply, boardRef, selectedRef, lockedRef,
        focusPromptRef, requestPromptFocus, setPromptDrafts, setExpandOverrides,
        showPreview: overlays.openPreview, primeImageInfo, onRegenerate, toast, performRef, port,
        readOnly, missingRef, onRegionSaved, favoriteModels, onToggleFavoriteModel,
      }),
    [table, boardFile, userRoot, discovery, sources, favoriteModels, onToggleFavoriteModel, concurrency, apply, requestPromptFocus, setPromptDrafts, setExpandOverrides, overlays.openPreview, onRegenerate, toast, port, readOnly, onRegionSaved],
  );
  startRegionEditRef.current = actions.startRegionEdit;

  const importLocalFiles = useCallback(
    async (files: File[], at: { x: number; y: number }, attach?: { taskId: string; place: "asIs" | "left" }) => {
      const images: ImportedImage[] = await importImages(files, { userRoot, toast, ports: imageImportPorts(port) });
      addImportedReferences(images, at, attach, apply);
    },
    [apply, userRoot, toast, port],
  );
  const pasteImages = useCallback(
    (files: File[], at: { x: number; y: number }) =>
      void importPastedImages(files, at, { board: boardRef.current, userRoot, toast, ports: imageImportPorts(port), apply }),
    [apply, userRoot, toast, port],
  );

  const center = handlers.centerPosition;
  const addPrompt = useCallback((at = center()) => void apply({ kind: "newPrompt", at: posOf(at) }), [apply, center]);
  const addTask = useCallback((at = center(), promptId?: string) => void apply({ kind: "newTask", at: posOf(at), promptId: promptId ?? null }), [apply, center]);
  const pickReferences = useCallback(
    (at?: { x: number; y: number }, attachTo?: string) =>
      void pickReferencesOf({ pickImages: (multiple) => port.media.pickImages(multiple), importFiles: importLocalFiles, centerPosition: center }, at, attachTo).catch((e) => {
        toast(`选择参考图失败：${errorText(e)}`);
      }),
    [center, importLocalFiles, port, toast],
  );
  const saveNodeAs = useCallback(
    (nodeId: string) =>
      saveNodeAsOf(nodeId, { board: boardRef.current, userRoot, toast, save: (absPath) => port.media.saveCopyAs(absPath) }).catch((e) => {
        toast(`另存失败：${errorText(e)}`);
      }),
    [userRoot, toast, port],
  );
  const openTaskDir = useCallback(
    (nodeId: string) =>
      openNodeTaskDirOf(nodeId, { board: boardRef.current, userRoot, toast, openTaskDir: (absPath) => port.media.openTaskDir(absPath) }),
    [userRoot, toast, port],
  );
  const copyPromptParams = useCallback(
    (nodeId: string) => {
      const node = boardRef.current.nodes.find((n) => n.id === nodeId);
      if (node?.type !== "result" || isVideoResult(node)) return;
      const modelName = findModel(table, node.record.model)?.display_name ?? node.record.model;
      return port.media.copyText(resultCopyText(node, modelName)).then(
        () => { toast("已复制提示词与参数"); },
        (e) => { toast(`复制失败：${errorText(e)}`); },
      );
    },
    [table, toast, port],
  );

  const commandDeps: CanvasCommandDeps = {
    apply, flow, selectedRef, lockedRef, actions, onUndo, onRedo, onRun, onCancelTask, onRegenerate, onViewSendText,
    addPrompt, addTask, pickReferences, saveNodeAs, openTaskDir, toast, readOnly, onCopyPromptParams: copyPromptParams,
    onCopy: (ids) => void executeCopySelection(boardRef.current, ids, port, toast),
    onPaste: (at) =>
      void executeCanvasPaste({
        at: posOf(at ?? center()),
        readOnly,
        modal: false,
        textFocus: false,
        explicit: true,
        readClipboard: port.media.readClipboard,
        apply,
        toast,
        importPastedImages: pasteImages,
      }),
    toggleExpand: (nodeId) => setExpandOverrides((o) => toggleExpanded(o, selectedRef.current, nodeId)),
  };
  const commands = canvasCommands(commandDeps);
  performRef.current = (action, target, at) => commands[action]?.(target, at);
  performDragCreateRef.current = canvasDragCreate(commandDeps);

  const openKeyboardMenu = useCallback(
    (client: { x: number; y: number }) => overlays.openMenu({ clientX: client.x, clientY: client.y, preventDefault: () => undefined }, { kind: "pane" }),
    [overlays.openMenu],
  );
  useBoardKeyboard({ wrapper, boardRef, selectedRef, dialogOpen: overlayBlockedRef, modalOpen, onUndo, onRedo, onOpenMenu: openKeyboardMenu, toast, port });
  useCanvasDrop({ wrapper, boardRef, screenToFlowPosition: (client) => flow.screenToFlowPosition(client), apply, toast, userRoot, readOnly, port });
  useCanvasPaste({
    wrapper,
    dialogOpen: overlayBlockedRef,
    modalOpen,
    readOnly,
    screenToFlowPosition: (client) => flow.screenToFlowPosition(client),
    centerPosition: center,
    apply,
    toast,
    importPastedImages: pasteImages,
    isEditableTarget: port.ui.isEditableTarget,
    readClipboard: port.media.readClipboard,
  });
  useEffect(() => handlers.focusNode(focus), [focus]);

  const menuView = menuViewFor(readOnly);
  const canvasTheme = canvasThemeProps(theme);
  const livePreview = useMemo(
    () => (overlays.preview ? { ...overlays.preview, req: livePreviewRequest(overlays.preview.req, board, table, userRoot, locked, readOnly) } : null),
    [overlays.preview, board, table, userRoot, locked, readOnly],
  );

  return (
    <BoardContext.Provider value={actions}>
      <HoverProvider value={hover.controller}>
        <DragContext.Provider value={drag}>
          <div
            className={canvasClassName(dragging)}
            ref={wrapper}
            tabIndex={-1}
            onContextMenu={(e) => blockNativeContextMenu(port.ui.isEditableTarget, e)}
            onPointerDownCapture={nav.onPointerDownCapture}
            onPointerUpCapture={nav.onPointerUpCapture}
          >
            <CanvasToolbar
              toolbarSlot={toolbarSlot}
              readOnly={readOnly}
              onUndo={onUndo}
              onRedo={onRedo}
              undoLabel={undoLabel}
              redoLabel={redoLabel}
              selectedCount={selectedNodes.size}
              onRun={() => onRun([...selectedNodes])}
            />
            <ReactFlow
              {...nav.flowProps}
              colorMode={canvasTheme.colorMode}
              nodes={nodes}
              edges={edges}
              nodeTypes={nodeTypes}
              edgeTypes={edgeTypes}
              proOptions={{ hideAttribution: true }}
              onlyRenderVisibleElements
              deleteKeyCode={deleteKeyCodeFor(overlayBlocked, readOnly)}
              nodesDraggable={!readOnly}
              nodesConnectable={!readOnly}
              defaultViewport={board.viewport}
              isValidConnection={isValidConnection}
              connectionLineStyle={connectionLineStyle(board, drag)}
              onNodesChange={handlers.onNodesChange}
              onEdgesChange={handlers.onEdgesChange}
              onConnect={handlers.onConnect}
              onConnectEnd={handlers.onConnectEnd}
              onBeforeDelete={handlers.onBeforeDelete}
              onDelete={handlers.onDelete}
              onMoveEnd={handlers.onMoveEnd}
              onNodeDragStart={(e, n, ns) => { setDraggingNode(true); handlers.onNodeDragStart(e, n, ns); }}
              onNodeDragStop={() => { setDraggingNode(false); handlers.onNodeDragStop(); }}
              onSelectionDragStart={(e, ns) => { setDraggingNode(true); handlers.onNodeDragStart(e, ns[0], ns); }}
              onSelectionDragStop={() => { setDraggingNode(false); handlers.onNodeDragStop(); }}
              onMoveStart={overlays.onMoveStart}
              onPaneContextMenu={(e) => openPaneContextMenu(overlays.openMenu, e)}
              onNodeContextMenu={(e, n) => openNodeContextMenu(overlays.openMenu, port.ui.isEditableTarget, e, n.id)}
              onSelectionContextMenu={(e, ns) => openSelectionContextMenu(overlays.openMenu, e, ns)}
              onEdgeContextMenu={(e, fe) => openEdgeMenu(overlays.openMenu, board, e, fe.id)}
              onEdgeMouseMove={(e, fe) => edgeHoverMove(e, fe, hover.controller)}
              onEdgeMouseLeave={(_, fe) => hover.controller.leave(`edge:${fe.id}`)}
              minZoom={0.1}
            >
              <Background {...canvasTheme.background} />
              <Controls />
              <MiniMap {...canvasTheme.minimap} />
            </ReactFlow>
            <CanvasOverlays
              menu={overlays.menu}
              menuEntries={menuEntriesOf(overlays.menu, menuFacts, selectedNodes, menuView)}
              onPickMenu={(action) => pickMenuAction(action, overlays.menu, commands)}
              onCloseMenu={overlays.closeMenu}
              preview={livePreview}
              onClosePreview={overlays.closePreview}
              toast={toast}
              hoverLayer={hover.layer}
            />
          </div>
        </DragContext.Provider>
      </HoverProvider>
    </BoardContext.Provider>
  );
}
