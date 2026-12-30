import { describe, expect, it } from "vitest";
import { archiveDir, isArchivedPath, isReadOnlyAction, readOnlyMenu } from "./archive";
import { syncAutoRatios } from "./autoRatio";
import { base64Of, base64ToBytes } from "./base64";
import { BOARD_EXTENSION, newBoard, openBoard, parseBoard, runCopies, serializeBoard, uniqueBoardFileName, type Board, type PromptNode } from "./board";
import { bySizeDescending, sizeTier } from "./boardSize";
import { acceptsNegativePromptFor, BUILTIN_TABLE, effectiveTable, findModel, inputImageRuleOf, isRetiredModel, layerDecompositionSupportedOf, layerMaxImagesRuleOf, maxReferencesOf, mediaTypeOf, modelsByMediaAndTier, modelsByTier, negativePromptModeOf, parseCapabilityTable, QWEN_IMAGE_35_SHAPE, RETIRED_LITE_MODEL, sizeRuleOf, textRecognitionSupported, transparentRuleOf, transparentSizeError, type ModelCapability, type PixelRange, type SizeRule } from "./capabilities";
import { cardDropConnection, dragCreateItems } from "./dragCreate";
import { changeClass, continueEditingChange, editBoard, type BoardChange } from "./edit";
import { errorText } from "./errors";
import { expandedTasks, forgetOnSelectionChange, toggleExpanded } from "./expand";
import { canConnect, connect, forkPrompt, imageSources, moveImagePort, promptText, removeNodes, sourceLayerRecord, splitReferenceRefusal, taskPorts, workflowOf } from "./graph";
import { emptyHistory, recordChange, redo, redoLabel, undo, undoLabel } from "./history";
import { newId } from "./ids";
import { addAsReference, addAsReferenceTarget, continueEditing, copySelection, lineage, pasteClip } from "./iterate";
import { addResultNode, placeNear } from "./layout";
import { imageMinSize, renderedImageSize, sizeSpecAspect } from "./nodeSize";
import { basename, dirname, joinPath, resolveFromRoot, toRootRelative } from "./paths";
import { connectablePorts, edgeClassName, portDragClassName } from "./ports";
import { findReferenceFile, findResultFile } from "./relocate";
import { applySelection, duplicateNodes, isTrackpadPan, nudgeDelta, nudgeNodes, settleAltDrag } from "./selection";
import { sha256Hex } from "./sha256";
import { coordinateRegionAvailable, effectiveRegionRender } from "./region";
import { availableModels } from "./settings";
import { autoRatioLabel, autoSizeSpec, commitRatioInput, defaultSizeSpec, inferRatio, manualSizeSpec, resolveSize, ratioText, withSizeTier, withinPixelRange, type SizeSpec } from "./size";
import { parseUiState, serializeUiState } from "./uiState";

const MODEL = "qwen-image-3.0-pro";
const DISCOVERY = { source: "live" as const, ids: [MODEL], fetchedAt: "2026-01-01T00:00:00Z" };
// 来自 MOSS 官方接口文档（每边 256–2048、16 倍数、总像素 ≤ 2,097,152；1K 档 ≤ 1,048,576 px）的独立期望表
const MOSS_SIZE_RULE: SizeRule = {
  tiers: {
    "1K": {
      "1:1": [1024, 1024], "4:3": [1152, 864], "3:4": [864, 1152], "16:9": [1360, 768], "9:16": [768, 1360],
      "3:2": [1248, 832], "2:3": [832, 1248], "2:1": [1408, 704], "1:2": [704, 1408],
    },
    "2K": {
      "1:1": [1440, 1440], "4:3": [1664, 1248], "3:4": [1248, 1664], "16:9": [1920, 1088], "9:16": [1088, 1920],
      "3:2": [1728, 1152], "2:3": [1152, 1728], "2:1": [2048, 1024], "1:2": [1024, 2048],
    },
  },
  custom: { min_total_pixels: 65536, max_total_pixels: 2097152, min_edge: 256, max_edge: 2048, min_aspect_ratio: 0.125, max_aspect_ratio: 8 },
};

describe("画板模型、编辑、连线、历史与基础工具契约", () => {
  it("board 序列化/解析/版本兼容/唯一文件名/份数钳制", () => {
    const b = newBoard("角色");
    const round = parseBoard(serializeBoard(b));
    expect(round.kind === "ok" && round.board.title).toBe("角色");
    expect(parseBoard('{"format_version":999}').kind).toBe("newer");
    expect(parseBoard("{bad").kind).toBe("corrupt");
    expect(openBoard("{bad", serializeBoard(b)).kind).toBe("ok");
    expect(uniqueBoardFileName("a", [`a${BOARD_EXTENSION}`])).toBe(`a (2)${BOARD_EXTENSION}`);
    const m = findModel(BUILTIN_TABLE, MODEL)!;
    const rule = m.workflows.text_to_image.size_rule;
    const task = { id: "t", type: "task" as const, pos: [0, 0] as [number, number], size: [200, 200] as [number, number], extra: {}, model: MODEL, size_spec: defaultSizeSpec(rule), image_ports: 0, layer_decomposition: false, transparent_background: false, count: 5, last_submitted: null };
    expect(runCopies(task, 3)).toEqual({ set: 5, actual: 3 });
  });

  it("editBoard / graph / history / iterate / layout / selection", () => {
    let b = newBoard("图");
    let h = emptyHistory();
    let seq = 0;
    const env = { table: BUILTIN_TABLE, discovery: DISCOVERY, locked: new Set<string>(), imageSize: () => undefined, newId: () => `id${++seq}` };
    const apply = (c: BoardChange) => {
      const r = editBoard(b, c, env);
      expect(r.board).toBeDefined();
      if (changeClass(c) === "user" && r.step) h = recordChange(h, b, r.step, 1000);
      b = r.board;
    };
    apply({ kind: "newPrompt", at: [0, 0] });
    const pId = b.nodes[0].id;
    apply({ kind: "editPrompt", promptId: pId, text: "橘猫" });
    apply({ kind: "newTask", at: [300, 0], promptId: pId });
    const tId = b.nodes[1].id;
    expect(promptText(b, tId, "positive")).toBe("橘猫");
    expect(workflowOf(b, tId)).toBe("text_to_image");
    expect(canConnect(b, BUILTIN_TABLE, { source: pId, sourceHandle: "out", target: tId, targetHandle: "positive" }).ok).toBe(false);
    expect(connect(b, { source: pId, sourceHandle: "out", target: tId, targetHandle: "negative" }).length).toBeGreaterThan(b.edges.length);
    expect(undoLabel(h)).toBeTruthy();
    const u = undo(h, b, new Set());
    expect(u).not.toBeNull();
    const rd = redo(u!.history, u!.board, new Set());
    expect(rd && redoLabel(u!.history)).toBeTruthy();

    const clip = copySelection(b, [pId, tId]);
    const pasted = pasteClip(b, clip, () => `cp${++seq}`);
    expect(pasted.board.nodes.length).toBe(4);
    expect(duplicateNodes(b, [pId], () => `dup${++seq}`, 24).ids).toHaveLength(1);
    expect(nudgeDelta("ArrowRight", true)).toEqual([10, 0]);
    expect((nudgeNodes(b, [pId], [5, 5]).nodes[0] as PromptNode).pos).toEqual([5, 5]);
    expect(applySelection(new Set(["a"]), [{ id: "b", selected: true }]).size).toBe(2);
    expect(settleAltDrag(b, [[pId, pId]], new Map([[pId, [0, 0]]])).nodes.length).toBe(b.nodes.length);
    expect(isTrackpadPan({ deltaX: 5, deltaY: 5, deltaMode: 0, ctrlKey: false, altKey: false })).toBe(true);

    const added = addResultNode(b, {
      id: "res1", taskId: tId, submittedTaskId: "t1", file: "result.png", path: "2026-01-01/t1/result.png",
      record: { model: MODEL, prompt: "橘猫", negative_prompt: "", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, submitted_at: "2026-01-01T00:00:00Z" },
    });
    expect(lineage(added, ["res1"]).nodes.has(tId)).toBe(true);
    const ce = continueEditing(added, BUILTIN_TABLE, DISCOVERY, ["res1"], "res1", { taskId: "ce_task", promptId: "ce_prompt" });
    expect(ce.ok && ce.board.nodes.length).toBeGreaterThan(added.nodes.length);
    const refRes = addAsReference(added, BUILTIN_TABLE, "res1", tId);
    expect(refRes.ok).toBe(false);
    expect(placeNear(b, [0, 0], [100, 100])).toHaveLength(2);
  });

  it("capabilities / size / autoRatio / nodeSize / dragCreate / ports / expand", () => {
    const m = findModel(BUILTIN_TABLE, MODEL)!;
    const rule = m.workflows.text_to_image.size_rule;
    expect(modelsByTier(BUILTIN_TABLE).length).toBeGreaterThan(0);
    expect(isRetiredModel(RETIRED_LITE_MODEL)).toBe(true);
    expect(effectiveTable("{bad").error).toBeTruthy();
    expect(resolveSize(rule, defaultSizeSpec(rule))?.width).toBeGreaterThan(0);
    expect(inferRatio(rule, "1K", [1600, 900]).ratio).toBe("16:9");
    expect(autoSizeSpec(rule, "1K", 0, [1600, 900]).ratio).toBe("16:9");
    expect(commitRatioInput(rule, "16:9")).toEqual({ ratio: "16:9", clamped: false });
    expect(renderedImageSize([240, 240], { width: 800, height: 400 })).toEqual([240, 120]);
    expect(imageMinSize(1).minWidth).toBe(80);
    expect(sizeSpecAspect({ tier: "1K", ratio: "16:9", width: null, height: null })).toBeCloseTo(9 / 16);

    const b: Board = {
      ...newBoard("t"),
      nodes: [
        { id: "r1", type: "reference", pos: [0, 0], size: [200, 100], extra: {}, path: "a.png", sha256: "s", display_name: "a.png" },
        { id: "t1", type: "task", pos: [300, 0], size: [200, 200], extra: {}, model: MODEL, size_spec: autoSizeSpec(rule, "1K", 0, [1600, 900]), image_ports: 1, layer_decomposition: false, transparent_background: false, last_submitted: null },
      ],
      edges: [{ from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null, region: null, system: false, extra: {} }],
    };
    const from = { nodeId: "r1", handleId: "out", type: "source" as const };
    expect(syncAutoRatios(b, BUILTIN_TABLE, () => [1600, 900])).toBeDefined();
    expect(dragCreateItems(b, from).length).toBeGreaterThan(0);
    expect(cardDropConnection(b, BUILTIN_TABLE, from, "t1", new Set())).toBeDefined();
    expect(connectablePorts(b, from, (c) => canConnect(b, BUILTIN_TABLE, c).ok).size).toBeGreaterThanOrEqual(0);
    expect(portDragClassName(null, "r1", "out")).toBe("");
    expect(edgeClassName(b.edges[0], { lineage: true, selecting: true, dragging: false })).toContain("lineage");
    const ov = toggleExpanded(new Map(), new Set(["t1"]), "t1");
    expect(expandedTasks(ov, new Set(["t1"]), ["t1"]).has("t1")).toBe(false);
    expect(forgetOnSelectionChange(ov, new Set(["t1"]), new Set()).size).toBe(0);
  });

  it("archive / boardSize / paths / uiState / relocate / base64 / sha256 / ids / errors", async () => {
    expect(isArchivedPath("/root", `${archiveDir("/root")}/a.ugcboard.json`)).toBe(true);
    expect(isReadOnlyAction("preview")).toBe(true);
    expect(readOnlyMenu([{ action: "delete", label: "删", disabledReason: null }, { action: "preview", label: "看", disabledReason: null, separatorBefore: true }])).toEqual([{ action: "preview", label: "看", disabledReason: null }]);
    expect(sizeTier(200, { warn: 100, alert: 150 })).toBe("alert");
    expect(bySizeDescending([{ name: "a", bytes: 1 }, { name: "b", bytes: 2 }])[0].name).toBe("b");
    expect(toRootRelative("/root", resolveFromRoot("/root", "a/b.png"))).toBe("a/b.png");
    expect(basename(joinPath(dirname("/root/a.png"), "b.png"))).toBe("b.png");
    expect(parseUiState(serializeUiState({ open_boards: ["/a"], active_board: "/a", last_seen_version: "1.8.6" }))).toEqual({ open_boards: ["/a"], active_board: "/a", last_seen_version: "1.8.6" });
    expect(parseUiState("{bad").open_boards).toEqual([]);
    const rfs = {
      listDir: async (d: string) => d.endsWith("/root") ? [{ name: "2026-01-01", is_dir: true }] : d.endsWith("2026-01-01") ? [{ name: "t1", is_dir: true }] : [{ name: "result.png", is_dir: false }],
      isFile: async (p: string) => p.endsWith("result.png"),
      sha256: async () => "sha1",
    };
    expect(await findResultFile(rfs, "/root", { task_id: "t1", file: "result.png" })).toContain("result.png");
    expect(await findReferenceFile(rfs, "/root", { sha256: "sha1", display_name: "a.png" })).toContain("result.png");
    expect(base64ToBytes(base64Of(new Uint8Array([1, 2, 3])))).toEqual(new Uint8Array([1, 2, 3]));
    expect(await sha256Hex(new Uint8Array())).toBe("e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855");
    expect(newId()).toMatch(/^[0-9a-f-]{36}$/);
    expect(errorText(new Error("x"))).toBe("x");
    expect(errorText(42)).toBe("42");
  });

  it("editBoard 全量用户/视图变更与 graph 端口重排、级联删除、分叉、拆分拦截与反序列化", () => {
    const seed5 = "doubao-seedream-5-0-pro-260628";
    const flash = "doubao-seedream-5-0-flash-260915";
    const rule = findModel(BUILTIN_TABLE, MODEL)!.workflows.text_to_image.size_rule;
    let seq = 0;
    const env = {
      table: BUILTIN_TABLE,
      discovery: { source: "live" as const, ids: [MODEL, seed5, flash], fetchedAt: "2026-01-01T00:00:00Z" },
      locked: new Set<string>(),
      imageSize: () => [1600, 900] as [number, number],
      newId: () => `e${++seq}`,
    };
    const resNode = {
      id: "res1",
      type: "result" as const,
      pos: [600, 0] as [number, number],
      size: [200, 200] as [number, number],
      extra: {},
      task_id: "t1",
      file: "result.png",
      path: "2026-01-01/t1/result.png",
      layer_count: 1,
      record: {
        model: MODEL,
        prompt: "cat",
        negative_prompt: "",
        size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
        submitted_at: "2026-01-01T00:00:00Z",
        layers: [{ index: 1, z_index: 1, label: "前景", file: "layers/01.png", bounding_box: [0, 0, 100, 100] }],
      },
    };
    let b: Board = {
      ...newBoard("编辑全量"),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "old" },
        { id: "r1", type: "reference", pos: [0, 140], size: [200, 100], extra: {}, path: "a.png", sha256: "s1", display_name: "a.png" },
        { id: "r2", type: "reference", pos: [0, 280], size: [200, 100], extra: {}, path: "b.png", sha256: "s2", display_name: "b.png" },
        {
          id: "t1",
          type: "task",
          pos: [300, 0],
          size: [220, 200],
          extra: {},
          model: seed5,
          size_spec: defaultSizeSpec(rule),
          image_ports: 2,
          layer_decomposition: false,
          transparent_background: false,
          output_options: { output_format: "png", response_format: "url", watermark: false },
          last_submitted: { task_id: "t1", model: seed5, prompt: "old", negative_prompt: "", size_spec: defaultSizeSpec(rule), layer_decomposition: false, transparent_background: false, images: [] },
        },
        resNode,
      ],
      edges: [
        { from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} },
        { from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null, region: null, system: false, extra: {} },
        { from: ["r2", "out"], to: ["t1", "image:1"], source_layer: null, region: null, system: false, extra: {} },
        { from: ["t1", "out"], to: ["res1", "in"], source_layer: null, region: null, system: true, extra: {} },
      ],
    };
    const parsed = parseBoard(serializeBoard(b));
    expect(parsed.kind === "ok" && (parsed.board.nodes[3] as { output_options?: { output_format: string } }).output_options?.output_format).toBe("png");
    expect(parseBoard(JSON.stringify({ ...b, nodes: b.nodes.map((n) => (n.id === "t1" ? { ...n, output_options: { output_format: "bmp" } } : n)) })).kind).toBe("corrupt");

    const runEdit = (c: BoardChange) => {
      const r = editBoard(b, c, env);
      b = r.board;
      return r;
    };
    // move / resize / duplicate / view
    expect(runEdit({ kind: "move", moves: [["p1", [10.4, 20.6]]], drag: { id: 1, copies: 0 } }).step?.label).toContain("移动");
    expect(runEdit({ kind: "move", moves: [["p1", [10, 21]]], drag: { id: 2, copies: 1 } }).step).toBeNull();
    expect(runEdit({ kind: "resize", resize: 1, boxes: [{ id: "r1", width: 260, height: 130, pos: [2, 142] }] }).step?.label).toContain("缩放");
    expect(runEdit({ kind: "resize", resize: 2, boxes: [{ id: "r1", width: 260, height: 130, pos: null }] }).step).toBeNull();
    expect(runEdit({ kind: "duplicate", ids: ["r1"], drag: null }).selection).toHaveLength(1);
    expect(runEdit({ kind: "duplicate", ids: ["r1"], drag: { id: 3, copies: 1 } }).selection).toBeUndefined();
    expect(runEdit({ kind: "duplicate", ids: ["missing"], drag: null }).step).toBeNull();
    expect(runEdit({ kind: "viewport", viewport: { x: 10, y: 20, zoom: 1.5 } }).step).toBeNull();
    expect(runEdit({ kind: "viewport", viewport: { x: 10, y: 20, zoom: 1.5 } }).board).toBe(b);
    expect(runEdit({ kind: "lastModel", model: MODEL }).board.last_model).toBe(MODEL);
    expect(runEdit({ kind: "lastModel", model: "happywan" }).board.last_model).toBe(MODEL);
    expect(runEdit({ kind: "title", title: "新标题" }).board.title).toBe("新标题");
    expect(runEdit({ kind: "title", title: "新标题" }).board).toBe(b);

    // sizeDraft / layerDraft / promptOptions / optimizePromptMode / edgeDraft
    expect(runEdit({ kind: "setTier", taskId: "t1", tier: "2K" }).step?.label).toBe("修改尺寸");
    expect(runEdit({ kind: "setRatio", taskId: "t1", ratio: "16:9" }).step?.label).toBe("修改尺寸");
    expect(runEdit({ kind: "setRatio", taskId: "t1", ratio: null }).step?.label).toBe("修改尺寸");
    expect(runEdit({ kind: "setLayerSize", taskId: "t1", size: "1K" }).step?.label).toBe("修改图层尺寸");
    expect(runEdit({ kind: "setLayerSize", taskId: "t1", size: "bad" as "auto" }).step).toBeNull();
    expect(runEdit({ kind: "setLayerMaxImages", taskId: "t1", count: 8 }).step?.label).toBe("修改图层数量");
    expect(runEdit({ kind: "setLayerMaxImages", taskId: "t1", count: 0 }).step).toBeNull();
    expect(runEdit({ kind: "setPromptOptions", taskId: "t1", options: { reference_note: false, chain_phrase: true, region_phrases: true, chained_opaque_background: true, normalize_image_ref: true } }).step?.label).toBe("修改提示词组装");
    expect(runEdit({ kind: "setPromptOptions", taskId: "t1", options: { reference_note: false, chain_phrase: true, region_phrases: true, chained_opaque_background: true, normalize_image_ref: true } }).step).toBeNull();
    expect(runEdit({ kind: "setPromptOptions", taskId: "t1", options: { reference_note: true, chain_phrase: true, region_phrases: true, chained_opaque_background: true, normalize_image_ref: true } }).step?.label).toBe("修改提示词组装");
    expect(runEdit({ kind: "setOptimizePromptMode", taskId: "t1", mode: "fast" }).step?.label).toBe("修改提示词优化");
    expect(runEdit({ kind: "setOptimizePromptMode", taskId: "t1", mode: "standard" }).step?.label).toBe("修改提示词优化");
    expect(runEdit({ kind: "setOptimizePromptMode", taskId: "t1", mode: "standard" }).step).toBeNull();
    expect(runEdit({ kind: "moveImagePort", taskId: "t1", from: 0, to: 1 }).step?.label).toBe("调整图片顺序");
    expect(moveImagePort(b, "t1", 0, 0)).toBe(b.edges);
    expect(moveImagePort(b, "t1", -1, 1)).toBe(b.edges);
    expect(runEdit({ kind: "setRegion", edge: { from: ["r1", "out"], to: ["t1", "image:1"] }, region: { rects: [[0.1, 0.1, 0.2, 0.2]], render: "highlight_overlay" } }).step?.label).toBe("框选修改区域");
    // 重复提交相同区域为无变化（无撤销步、无错误提示）
    const sameRegionRes = runEdit({ kind: "setRegion", edge: { from: ["r1", "out"], to: ["t1", "image:1"] }, region: { rects: [[0.1, 0.1, 0.2, 0.2]], render: "highlight_overlay" } });
    expect(sameRegionRes.step).toBeNull();
    expect(sameRegionRes.hint).toBeUndefined();
    expect(runEdit({ kind: "setRegion", edge: { from: ["r1", "out"], to: ["t1", "image:1"] }, region: null }).step?.label).toBe("清除修改区域");
    // 目标连线不存在时给出明确提示，与无变化区分
    const missingEdgeRes = runEdit({ kind: "setRegion", edge: { from: ["nope", "out"], to: ["t1", "image:9"] }, region: null });
    expect(missingEdgeRes.step).toBeNull();
    expect(missingEdgeRes.hint).toContain("目标连线已不存在");

    // continueEditingChange / continueEditingDraft / addAsReferenceTarget
    expect(continueEditingChange(new Set(["res1", "r1"]), "res1")).toMatchObject({ kind: "continueEditing", sources: ["res1", "r1"], trigger: "res1" });
    expect(continueEditingChange(new Set(["res1", "r1"]), "res1", 1, [400, 100])).toMatchObject({ sources: ["res1"], sourceLayer: 1 });
    expect(runEdit(continueEditingChange(new Set(["res1"]), "res1", 1, [800, 0])).step?.label).toBe("以此继续编辑");
    expect(addAsReferenceTarget(b, ["t1"]).ok).toBe(true);
    expect(addAsReferenceTarget(b, ["r1"]).ok).toBe(false);

    // sourceLayerRecord / imageSources (含图层与无效图层) / forkPrompt / removeNodes 级联
    expect(sourceLayerRecord(resNode.record, 1)?.file).toBe("layers/01.png");
    expect(sourceLayerRecord(resNode.record, 0)).toBeNull();
    expect(sourceLayerRecord(resNode.record, 99)).toBeNull();
    const withLayerEdge: Board = {
      ...b,
      edges: [
        ...b.edges,
        { from: ["res1", "out"], to: ["t1", "image:2"], source_layer: 1, region: null, system: false, extra: {} },
        { from: ["res1", "out"], to: ["t1", "image:3"], source_layer: 9, region: null, system: false, extra: {} },
      ],
    };
    const srcs = imageSources(withLayerEdge, "t1", "/root");
    expect(srcs.some((s) => s.sourceLayer === 1 && s.absPath?.includes("01.png"))).toBe(true);
    expect(srcs.some((s) => s.sourceLayer === 9 && s.absPath === null)).toBe(true);
    expect(forkPrompt(b, "p1", { newNodeId: "p_old", text: "new" }).nodes.some((n) => n.id === "p_old")).toBe(true);
    expect(forkPrompt(b, "missing", { newNodeId: "x", text: "y" })).toBe(b);
    const removed = removeNodes(b, ["t1"]);
    expect(removed.removedIds).toContain("res1");

    // splitReferenceRefusal & sourceRuleRefusal via canConnect
    const splitBoard: Board = {
      ...newBoard("拆分"),
      nodes: [
        { id: "r_bad", type: "reference", pos: [0, 0], size: [100, 100], extra: {}, path: "a.gif", sha256: "s", display_name: "a.gif" },
        { id: "r_ok", type: "reference", pos: [0, 120], size: [100, 100], extra: {}, path: "a.png", sha256: "s2", display_name: "a.png" },
        { id: "ts", type: "task", pos: [240, 0], size: [200, 200], extra: {}, model: flash, size_spec: defaultSizeSpec(findModel(BUILTIN_TABLE, flash)!.workflows.text_to_image.size_rule), image_ports: 0, layer_decomposition: true, transparent_background: false, last_submitted: null },
      ],
      edges: [],
    };
    expect(splitReferenceRefusal(splitBoard, BUILTIN_TABLE, "ts", [{ path: "a.gif", width: 100, height: 100 }])).toContain("不合规");
    expect(splitReferenceRefusal(splitBoard, BUILTIN_TABLE, "ts", [{ path: "a.png", width: 800, height: 800 }, { path: "b.png", width: 800, height: 800 }])).toContain("只接受");
    expect(splitReferenceRefusal(splitBoard, BUILTIN_TABLE, "ts", [{ path: "a.png", width: 800, height: 800 }])).toBeNull();
    expect(canConnect(splitBoard, BUILTIN_TABLE, { source: "r_bad", sourceHandle: "out", target: "ts", targetHandle: "image:0" }).ok).toBe(false);
    expect(canConnect(splitBoard, BUILTIN_TABLE, { source: "r_ok", sourceHandle: "out", target: "ts", targetHandle: "image:0" }).ok).toBe(true);

    // portDragClassName 全分支
    const drag = { from: { nodeId: "r1", handleId: "out", type: "source" as const }, ports: new Set(["t1|image:0"]) };
    expect(portDragClassName(drag, "r1", "out")).toBe("port-origin");
    expect(portDragClassName(drag, "t1", "image:0")).toBe("port-valid");
    expect(portDragClassName(drag, "t1", "positive")).toBe("port-invalid");
  });

  it("MOSS 双档文生图能力表上架、尺寸预设与参考图工作流边界（#300、#325）", () => {
    const mossBaseId = "moss-image-base-1.0";
    const mossSftId = "moss-image-sft-1.0";
    const base = findModel(BUILTIN_TABLE, mossBaseId);
    const sft = findModel(BUILTIN_TABLE, mossSftId);
    expect(base?.tier).toBe("economy");
    expect(sft?.tier).toBe("flagship");
    for (const m of [base!, sft!]) {
      expect(m).toBeDefined();
      expect(mediaTypeOf(m)).toBe("image");
      expect(m.request_shape).toBe("moss_images_generations");
      expect(parseCapabilityTable({ format_version: 1, models: [JSON.parse(JSON.stringify(m))] }).ok).toBe(true);
      expect(m.workflows.text_to_image).toMatchObject({
        min_references: 0, max_references: 0, layer_decomposition: "unsupported", supports_negative_prompt: "untested",
      });
      expect(m.workflows.image_edit).toMatchObject({
        min_references: 0, max_references: 0, layer_decomposition: "unsupported", supports_negative_prompt: "untested",
      });
      expect(m.workflows.text_to_image.size_rule).toEqual(MOSS_SIZE_RULE);
      expect(m.workflows.image_edit.size_rule).toEqual(MOSS_SIZE_RULE);
      expect(resolveSize(m.workflows.text_to_image.size_rule, defaultSizeSpec(m.workflows.text_to_image.size_rule))).toEqual({ width: 1024, height: 1024 });
      expect(m.transparent_background).toBe("unsupported");
      expect(m.native_mask).toBe("unsupported");
      expect(m.region_hint).toEqual({ highlight_overlay: "unsupported", marked_image: "unsupported", bbox_tag: "unsupported" });
      expect(effectiveRegionRender(m)).toBeNull();
    }

    // 上架清单分组：SFT 在图片·旗舰、Base 在图片·经济，绝不混入视频分区
    const groups = modelsByMediaAndTier(BUILTIN_TABLE);
    const idsInGroup = (label: string) => groups.find((g) => g.label === label)?.models.map((m) => m.model_id) ?? [];
    expect(idsInGroup("图片 · 经济")).toContain(mossBaseId);
    expect(idsInGroup("图片 · 经济")).not.toContain(mossSftId);
    expect(idsInGroup("图片 · 旗舰")).toContain(mossSftId);
    expect(idsInGroup("图片 · 旗舰")).not.toContain(mossBaseId);
    expect(groups.find((g) => g.mediaType === "video")?.models.some((m) => m.model_id.startsWith("moss-"))).toBe(false);

    // 去掉 tier 即退出上架清单，即使网关发现列表有该 ID 也不会出现
    const rawSft = JSON.parse(JSON.stringify(sft));
    rawSft.tier = null;
    const unshelvedParsed = parseCapabilityTable({ format_version: 1, models: [rawSft] });
    expect(unshelvedParsed.ok).toBe(true);
    const unshelvedTable = {
      format_version: BUILTIN_TABLE.format_version,
      models: [...BUILTIN_TABLE.models.filter((m) => m.model_id !== mossSftId), rawSft as ModelCapability],
    };
    expect(modelsByMediaAndTier(unshelvedTable).flatMap((g) => g.models).some((m) => m.model_id === mossSftId)).toBe(false);
    expect(availableModels(unshelvedTable, { source: "live", ids: [mossSftId], fetchedAt: "2026-12-23T00:00:00Z" })).toEqual([]);

    // 参考图与负向端口名额为 0：连线守卫与端口视图一致拒绝
    const mossBoard: Board = {
      ...newBoard("MOSS"),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "几何" },
        { id: "r1", type: "reference", pos: [0, 140], size: [200, 100], extra: {}, path: "ref.png", sha256: "s", display_name: "ref.png" },
        { id: "t1", type: "task", pos: [300, 0], size: [240, 240], extra: {}, model: mossBaseId, size_spec: defaultSizeSpec(base!.workflows.text_to_image.size_rule), image_ports: 0, layer_decomposition: false, transparent_background: false, last_submitted: null },
      ],
      edges: [{ from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} }],
    };
    expect(taskPorts(mossBoard, BUILTIN_TABLE, "t1")).toMatchObject({
      negative: false, imageSlots: 0, maxReferences: 0, keyframePorts: false, layerDecomposition: false, transparentBackground: false,
    });
    expect(canConnect(mossBoard, BUILTIN_TABLE, { source: "r1", sourceHandle: "out", target: "t1", targetHandle: "image:0" })).toEqual({
      ok: false, reason: "模型不支持图片编辑",
    });
    expect(canConnect(mossBoard, BUILTIN_TABLE, { source: "p1", sourceHandle: "out", target: "t1", targetHandle: "negative" }).ok).toBe(false);

    // 「以此继续编辑」：源结果来自 MOSS 且工具栏最近模型也是 MOSS 时，新编辑任务回落到支持参考图的图片模型
    const mossDiscovery = { source: "live" as const, ids: [mossBaseId, mossSftId, MODEL], fetchedAt: "2026-12-23T00:00:00Z" };
    const withMossResult: Board = {
      ...mossBoard,
      last_model: mossSftId,
      nodes: [
        ...mossBoard.nodes,
        {
          id: "res1", type: "result", pos: [600, 0], size: [200, 200], extra: {}, task_id: "sub1", file: "result.png", path: "2026-12-23/sub1/result.png", layer_count: 0,
          record: { model: mossBaseId, prompt: "几何", negative_prompt: "", size_spec: defaultSizeSpec(base!.workflows.text_to_image.size_rule), submitted_at: "2026-12-23T00:00:00Z" },
        },
      ],
    };
    const ce = continueEditing(withMossResult, BUILTIN_TABLE, mossDiscovery, ["res1"], "res1", { taskId: "ce_moss", promptId: "ce_p" });
    expect(ce.ok).toBe(true);
    if (ce.ok) {
      const ceTask = ce.board.nodes.find((n) => n.id === "ce_moss");
      expect(ceTask?.type).toBe("task");
      if (ceTask?.type === "task") {
        expect([mossBaseId, mossSftId]).not.toContain(ceTask.model);
        expect(findModel(BUILTIN_TABLE, ceTask.model)?.workflows.image_edit.max_references).toBeGreaterThan(0);
      }
    }
  });
});

describe("自动宽高比回落与单边像素边界契约（#325）", () => {
  const taskSpecOf = (board: Board, id: string): SizeSpec => {
    const node = board.nodes.find((n) => n.id === id);
    if (!node || node.type !== "task") throw new Error(`未找到任务节点 ${id}`);
    return node.size_spec;
  };

  it("无参考图且当前档不支持 1:1 时，inferRatio / autoSizeSpec / withSizeTier / syncAutoRatios / editBoard 均落到可解析预设", () => {
    const rule: SizeRule = {
      tiers: { "1K": { "1:1": [1024, 1024] }, "2K": { "2:1": [2048, 1024] } },
      custom: null,
    };
    expect(inferRatio(rule, "1K", null)).toEqual({ ratio: "1:1", limited: false });
    expect(inferRatio(rule, "2K", null)).toEqual({ ratio: "2:1", limited: false });
    expect(inferRatio(rule, "2K", [0, 800])).toEqual({ ratio: "2:1", limited: false });

    const auto2k = autoSizeSpec(rule, "2K", null, null);
    expect(auto2k).toMatchObject({ tier: "2K", ratio: "2:1", auto_ratio: { ratio: "2:1", image: null, source: null } });
    expect(resolveSize(rule, auto2k)).toEqual({ width: 2048, height: 1024 });
    const default2k = defaultSizeSpec(rule, "2K");
    expect(default2k).toMatchObject({ tier: "2K", ratio: "2:1" });
    expect(resolveSize(rule, default2k)).toEqual({ width: 2048, height: 1024 });

    const switched = withSizeTier(rule, defaultSizeSpec(rule), "2K");
    expect(switched).toMatchObject({ tier: "2K", ratio: "2:1", auto_ratio: { ratio: "2:1" } });
    expect(resolveSize(rule, switched)).toEqual({ width: 2048, height: 1024 });

    // 有参考图时仍按跟随规则（吸附当前/全部预设），不被无参考图回落覆盖
    expect(inferRatio(rule, "1K", [1000, 1000]).ratio).toBe("1:1");
    expect(inferRatio(rule, "2K", [2000, 1000]).ratio).toBe("2:1");

    const table = {
      ...BUILTIN_TABLE,
      models: BUILTIN_TABLE.models.map((m) =>
        m.model_id === MODEL
          ? { ...m, workflows: { ...m.workflows, text_to_image: { ...m.workflows.text_to_image, size_rule: rule } } }
          : m,
      ),
    };
    const boardWith = (sizeSpec: SizeSpec): Board => ({
      ...newBoard("合成尺寸"),
      nodes: [
        {
          id: "t1", type: "task", pos: [0, 0], size: [200, 200], extra: {}, model: MODEL,
          size_spec: sizeSpec, image_ports: 0, layer_decomposition: false, transparent_background: false, last_submitted: null,
        },
      ],
    });
    // 旧客户端留下的 2K · 1:1 自动状态：syncAutoRatios 当场纠正为可解析尺寸
    const stale = boardWith({ tier: "2K", ratio: "1:1", width: null, height: null, auto_ratio: { ratio: "1:1", image: null, source: null } });
    const synced = syncAutoRatios(stale, table, () => undefined);
    expect(taskSpecOf(synced, "t1")).toMatchObject({ tier: "2K", ratio: "2:1", auto_ratio: { ratio: "2:1" } });
    expect(resolveSize(rule, taskSpecOf(synced, "t1"))).toEqual({ width: 2048, height: 1024 });

    // editBoard setTier：换档动作直接产出新档可解析的自动 size_spec
    let seq = 0;
    const env = {
      table, discovery: DISCOVERY, locked: new Set<string>(),
      imageSize: () => undefined, newId: () => `n${++seq}`,
    };
    const edited = editBoard(boardWith(defaultSizeSpec(rule)), { kind: "setTier", taskId: "t1", tier: "2K" }, env).board;
    expect(taskSpecOf(edited, "t1")).toMatchObject({ tier: "2K", ratio: "2:1", auto_ratio: { ratio: "2:1" } });
    expect(resolveSize(rule, taskSpecOf(edited, "t1"))).toEqual({ width: 2048, height: 1024 });
  });

  it("PixelRange 支持可选 min_edge / max_edge：schema 校验正整数与大小关系，withinPixelRange 检查两边且不干扰旧范围", () => {
    const parsedWithCustom = (custom: Record<string, unknown>) => {
      const raw = JSON.parse(JSON.stringify(findModel(BUILTIN_TABLE, MODEL)!)) as ModelCapability;
      raw.workflows.text_to_image.size_rule.custom = custom as unknown as PixelRange;
      return parseCapabilityTable({ format_version: 1, models: [raw] });
    };
    const baseCustom = {
      min_total_pixels: 65536, max_total_pixels: 2097152, min_aspect_ratio: 0.125, max_aspect_ratio: 8,
      min_edge: 256, max_edge: 2048,
    };
    expect(parsedWithCustom(baseCustom).ok).toBe(true);
    expect(parsedWithCustom({ ...baseCustom, min_edge: null, max_edge: null }).ok).toBe(true);
    expect(parsedWithCustom({ min_total_pixels: 65536, max_total_pixels: 2097152, min_aspect_ratio: 0.125, max_aspect_ratio: 8 }).ok).toBe(true);
    expect(parsedWithCustom({ ...baseCustom, min_edge: 0 }).ok).toBe(false);
    expect(parsedWithCustom({ ...baseCustom, min_edge: 256.5 }).ok).toBe(false);
    expect(parsedWithCustom({ ...baseCustom, max_edge: 0 }).ok).toBe(false);
    expect(parsedWithCustom({ ...baseCustom, max_edge: 2048.5 }).ok).toBe(false);
    expect(parsedWithCustom({ ...baseCustom, min_edge: 2048, max_edge: 256 }).ok).toBe(false);

    const edgeRange: PixelRange = {
      min_total_pixels: 1, max_total_pixels: 100_000_000, min_aspect_ratio: 0.1, max_aspect_ratio: 10,
      min_edge: 256, max_edge: 2048,
    };
    expect(withinPixelRange(edgeRange, 256, 256)).toBe(true);
    expect(withinPixelRange(edgeRange, 2048, 1024)).toBe(true);
    expect(withinPixelRange(edgeRange, 240, 1024)).toBe(false);
    expect(withinPixelRange(edgeRange, 1024, 240)).toBe(false);
    expect(withinPixelRange(edgeRange, 2064, 512)).toBe(false);
    expect(withinPixelRange(edgeRange, 512, 2064)).toBe(false);
    expect(withinPixelRange({ ...edgeRange, max_total_pixels: 2_097_152 }, 2048, 2048)).toBe(false);

    const legacy: PixelRange = { min_total_pixels: null, max_total_pixels: 2_097_152, min_aspect_ratio: 0.125, max_aspect_ratio: 8 };
    expect(withinPixelRange(legacy, 16, 16)).toBe(true);
    expect(withinPixelRange(legacy, 4096, 512)).toBe(true);
    expect(withinPixelRange(legacy, 2048, 1024)).toBe(true);
    expect(withinPixelRange({ ...legacy, min_edge: null, max_edge: null }, 4096, 512)).toBe(true);
    expect(withinPixelRange(legacy, 2048, 0)).toBe(false);
    expect(withinPixelRange(legacy, 20.5, 20)).toBe(false);

    // 未声明 min_edge/max_edge 的既有 custom 模型（Qwen）手填非预设比例行为不变：仍按总像素范围换算
    const qwenRule = findModel(BUILTIN_TABLE, MODEL)!.workflows.text_to_image.size_rule;
    const qwenCustom = resolveSize(qwenRule, { tier: "1K", ratio: "5:4", width: null, height: null });
    expect(qwenCustom).not.toBeNull();
    expect(qwenCustom!.width * qwenCustom!.height).toBeGreaterThanOrEqual(qwenRule.custom!.min_total_pixels!);
    expect(qwenCustom!.width * qwenCustom!.height).toBeLessThanOrEqual(qwenRule.custom!.max_total_pixels!);
  });

  it("MOSS 两个模型按官方支持预设分档：默认 1K·1:1=1024×1024，切 2K 自动解析 1440×1440，手动 2:1 两档均可解析且像素满足计费档与边长约束", () => {
    for (const id of ["moss-image-base-1.0", "moss-image-sft-1.0"]) {
      const model = findModel(BUILTIN_TABLE, id)!;
      const rule = model.workflows.text_to_image.size_rule;
      expect(model.workflows.image_edit.size_rule).toEqual(rule);
      expect(Object.keys(rule.tiers["1K"])[0]).toBe("1:1");
      expect(Object.keys(rule.tiers["2K"])[0]).toBe("1:1");

      const def = defaultSizeSpec(rule);
      expect(def).toMatchObject({ tier: "1K", ratio: "1:1" });
      expect(resolveSize(rule, def)).toEqual({ width: 1024, height: 1024 });

      const to2kAuto = withSizeTier(rule, def, "2K");
      expect(to2kAuto.ratio).toBe("1:1");
      expect(to2kAuto.auto_ratio?.ratio).toBe("1:1");
      expect(resolveSize(rule, to2kAuto)).toEqual({ width: 1440, height: 1440 });
      const directAuto2k = autoSizeSpec(rule, "2K", null, null);
      expect(resolveSize(rule, directAuto2k)).toEqual({ width: 1440, height: 1440 });

      const manual21 = manualSizeSpec(def, "2:1");
      expect(resolveSize(rule, manual21)).toEqual({ width: 1408, height: 704 });
      const manual21In2k = withSizeTier(rule, manual21, "2K");
      expect(manual21In2k.ratio).toBe("2:1");
      expect(manual21In2k.auto_ratio).toBeUndefined();
      expect(resolveSize(rule, manual21In2k)).toEqual({ width: 2048, height: 1024 });

      for (const [w, h] of Object.values(rule.tiers["1K"])) {
        expect(w % 16).toBe(0);
        expect(h % 16).toBe(0);
        expect(w).toBeGreaterThanOrEqual(256);
        expect(h).toBeGreaterThanOrEqual(256);
        expect(w).toBeLessThanOrEqual(2048);
        expect(h).toBeLessThanOrEqual(2048);
        expect(w * h).toBeLessThanOrEqual(1_048_576);
      }
      for (const [w, h] of Object.values(rule.tiers["2K"])) {
        expect(w % 16).toBe(0);
        expect(h % 16).toBe(0);
        expect(w).toBeGreaterThanOrEqual(256);
        expect(h).toBeGreaterThanOrEqual(256);
        expect(w).toBeLessThanOrEqual(2048);
        expect(h).toBeLessThanOrEqual(2048);
        expect(w * h).toBeGreaterThan(1_048_576);
        expect(w * h).toBeLessThanOrEqual(2_097_152);
      }
    }
  });

  it("MOSS custom 手填比例与极端比例钳制后均解析出 16 倍数、256–2048 边长、≤2,097,152 总像素，且 editBoard 换档与 taskView 一致", () => {
    const rule = findModel(BUILTIN_TABLE, "moss-image-base-1.0")!.workflows.text_to_image.size_rule;
    const expectLegalMoss = (px: { width: number; height: number } | null) => {
      expect(px).not.toBeNull();
      const { width, height } = px!;
      expect(width % 16).toBe(0);
      expect(height % 16).toBe(0);
      expect(width).toBeGreaterThanOrEqual(256);
      expect(height).toBeGreaterThanOrEqual(256);
      expect(width).toBeLessThanOrEqual(2048);
      expect(height).toBeLessThanOrEqual(2048);
      expect(width * height).toBeGreaterThanOrEqual(65536);
      expect(width * height).toBeLessThanOrEqual(2_097_152);
    };

    for (const text of ["16:9", "9:16", "2:1", "4:3", "5:4", "7:5", "7:3", "3:1", "1:3"]) {
      const committed = commitRatioInput(rule, text);
      expect(committed).toEqual({ ratio: text, clamped: false });
      for (const tier of ["1K", "2K"]) {
        expectLegalMoss(resolveSize(rule, { tier, ratio: committed!.ratio, width: null, height: null }));
      }
    }

    expect(commitRatioInput(rule, "20:1")).toEqual({ ratio: "8:1", clamped: true });
    expect(commitRatioInput(rule, "1:20")).toEqual({ ratio: "1:8", clamped: true });
    for (const tier of ["1K", "2K"]) {
      expect(resolveSize(rule, { tier, ratio: "8:1", width: null, height: null })).toEqual({ width: 2048, height: 256 });
      expect(resolveSize(rule, { tier, ratio: "1:8", width: null, height: null })).toEqual({ width: 256, height: 2048 });
    }
    // 越界 custom 比例或越界旧画板像素仍返回 null
    expect(resolveSize(rule, { tier: "1K", ratio: "9:1", width: null, height: null })).toBeNull();
    expect(resolveSize(rule, { tier: null, ratio: null, width: 128, height: 1024 })).toBeNull();
    expect(resolveSize(rule, { tier: null, ratio: null, width: 2048, height: 512 })).toEqual({ width: 2048, height: 512 });

    // editBoard 换档端到端：MOSS 无参考图自动档切到 2K 立即可解析，提交视图不报尺寸原因
    const mossId = "moss-image-base-1.0";
    let seq = 0;
    const env = {
      table: BUILTIN_TABLE,
      discovery: { source: "live" as const, ids: [mossId], fetchedAt: "2026-12-24T00:00:00Z" },
      locked: new Set<string>(),
      imageSize: () => undefined,
      newId: () => `m${++seq}`,
    };
    const b0: Board = {
      ...newBoard("MOSS 换档"),
      nodes: [
        {
          id: "t1", type: "task", pos: [0, 0], size: [200, 200], extra: {}, model: mossId,
          size_spec: defaultSizeSpec(rule), image_ports: 0, layer_decomposition: false, transparent_background: false, last_submitted: null,
        },
      ],
    };
    const b1 = editBoard(b0, { kind: "setTier", taskId: "t1", tier: "2K" }, env).board;
    expect(taskSpecOf(b1, "t1")).toMatchObject({ tier: "2K", ratio: "1:1" });
    expect(resolveSize(rule, taskSpecOf(b1, "t1"))).toEqual({ width: 1440, height: 1440 });
  });

  it("支持参考图的模型有参考图时自动宽高比仍跟随参考图（不触发无参考图回落）", () => {
    const rule = findModel(BUILTIN_TABLE, MODEL)!.workflows.text_to_image.size_rule;
    const b: Board = {
      ...newBoard("有参考图跟随"),
      nodes: [
        { id: "r1", type: "reference", pos: [0, 0], size: [200, 100], extra: {}, path: "ref.png", sha256: "s", display_name: "ref.png" },
        {
          id: "t1", type: "task", pos: [300, 0], size: [200, 200], extra: {}, model: MODEL,
          size_spec: defaultSizeSpec(rule), image_ports: 1, layer_decomposition: false, transparent_background: false, last_submitted: null,
        },
      ],
      edges: [{ from: ["r1", "out"], to: ["t1", "image:0"], source_layer: null, region: null, system: false, extra: {} }],
    };
    const synced = syncAutoRatios(b, BUILTIN_TABLE, () => [1600, 900]);
    expect(taskSpecOf(synced, "t1")).toMatchObject({ ratio: "16:9", auto_ratio: { ratio: "16:9", image: 1, source: [1600, 900] } });
  });

  it("inferRatio 非吸附分支（钳制极值与非预设原比例）与自动标签文本符合契约", () => {
    const mossRule = findModel(BUILTIN_TABLE, "moss-image-base-1.0")!.workflows.text_to_image.size_rule;
    // 参考图比例超出 custom 8:1 上限且吸附不到预设：按钳制后极值返回并标记 limited
    expect(inferRatio(mossRule, "1K", [8000, 800])).toEqual({ ratio: "8:1", limited: true });
    expect(inferRatio(mossRule, "1K", [800, 8000])).toEqual({ ratio: "1:8", limited: true });
    // 在 custom 范围内但不接近任何预设：保留约分后的 W:H，不标记 limited
    expect(inferRatio(mossRule, "1K", [1200, 1000])).toEqual({ ratio: "6:5", limited: false });
    // 空档位无预设可吸附：不报错地回落到约分原比例
    const emptyTierRule: SizeRule = { tiers: {}, custom: mossRule.custom };
    expect(inferRatio(emptyTierRule, "1K", [1200, 1000])).toEqual({ ratio: "6:5", limited: false });

    // autoRatioLabel：手动 spec、无参考图自动、带图自动（含 limited 与 tier=null）文本
    expect(autoRatioLabel(mossRule, { tier: "1K", ratio: "16:9", width: null, height: null })).toBe("自动（16:9）");
    expect(autoRatioLabel(mossRule, autoSizeSpec(mossRule, "2K", null, null))).toBe("自动（1:1）");
    expect(autoRatioLabel(mossRule, autoSizeSpec(mossRule, "1K", 1, [1600, 900]))).toBe("自动（16:9 · 图1）");
    expect(autoRatioLabel(mossRule, autoSizeSpec(mossRule, "1K", 1, [8000, 800]))).toBe("自动（8:1 · 图1，已限制）");
    expect(autoRatioLabel(mossRule, autoSizeSpec(mossRule, null, 1, [8000, 800]))).toBe("自动（1:1 · 图1）");
    expect(ratioText(mossRule, "16:9")).toBe("16:9");
    expect(ratioText(mossRule, "6:5")).toBe("≈1.2:1");
    expect(ratioText(mossRule, "bad")).toBe("bad");
  });
});

describe("Qwen-Image-3.5 能力表、尺寸与参考图规则（#375）", () => {
  const ID = "qwen-image-3.5";

  it("能力表字段与未实测边界；3.0 系列保持原样", () => {
    const m = findModel(BUILTIN_TABLE, ID)!;
    expect(m).toBeDefined();
    expect(m.display_name).toBe("Qwen-Image-3.5");
    expect(m.request_shape).toBe("qwen_image_35_generations");
    expect(parseCapabilityTable({ format_version: 1, models: [JSON.parse(JSON.stringify(m))] }).ok).toBe(true);
    expect(m.transparent_background).toBe("supported");
    expect(m.native_mask).toBe("untested");
    expect(m.region_hint).toEqual({ highlight_overlay: "untested", marked_image: "untested", bbox_tag: "unsupported" });
    expect(m.reference_phrasing.en_verified).toBe("untested");
    expect(m.workflows.text_to_image).toMatchObject({
      supports_negative_prompt: "unsupported",
      min_references: 0,
      max_references: 0,
      layer_decomposition: "unsupported",
      transparent_rule: "native",
    });
    expect(m.workflows.image_edit).toMatchObject({
      supports_negative_prompt: "unsupported",
      min_references: 1,
      max_references: 10,
      layer_decomposition: "unsupported",
      transparent_rule: "unsupported",
    });
    expect(m.workflows.text_to_image.inline_negative_prompt).toBeUndefined();
    expect(m.workflows.image_edit.inline_negative_prompt).toBeUndefined();
    expect(m.workflows.text_to_image.transparent_max_edge).toBe(1024);
    expect(m.workflows.image_edit.transparent_max_edge).toBeUndefined();

    // 3.0 / 3.0 Pro 的请求形态、能力与参考图上限不变
    for (const id of ["qwen-image-3.0", "qwen-image-3.0-pro"]) {
      const old = findModel(BUILTIN_TABLE, id)!;
      expect(old.request_shape).toBe("qwen_images_edits");
      expect(old.transparent_background).toBe("unsupported");
      expect(old.workflows.text_to_image.supports_negative_prompt).toBe("supported");
      expect(old.workflows.image_edit.max_references).toBe(3);
    }
  });

  it("只开放实测尺寸与 PNG 参考图规则：custom 关闭，单边 8000 独立约束", () => {
    const m = findModel(BUILTIN_TABLE, ID)!;
    expect(m.input_image_rule).toEqual({
      formats: ["png"],
      max_bytes: 10485760,
      min_total_pixels: null,
      max_total_pixels: 64000000,
      min_short_edge: null,
      min_aspect_ratio: 0.1,
      max_aspect_ratio: 10,
      min_edge: 1,
      max_edge: 8000,
    });
    expect(m.workflows.text_to_image.size_rule).toEqual({
      tiers: { "1K": { "1:1": [1024, 1024] }, "2K": { "1:1": [1536, 1536] } },
      custom: null,
    });
    expect(m.workflows.image_edit.size_rule).toEqual({
      tiers: { "1K": { "1:1": [1024, 1024] } },
      custom: null,
    });
    expect(resolveSize(m.workflows.text_to_image.size_rule, defaultSizeSpec(m.workflows.text_to_image.size_rule))).toEqual({ width: 1024, height: 1024 });
    expect(resolveSize(m.workflows.text_to_image.size_rule, { tier: "2K", ratio: "1:1", width: null, height: null })).toEqual({ width: 1536, height: 1536 });
    expect(resolveSize(m.workflows.image_edit.size_rule, defaultSizeSpec(m.workflows.image_edit.size_rule))).toEqual({ width: 1024, height: 1024 });
    // 非实测档位 / 比例（编辑 2K、文生图 4:3）未开放
    expect(resolveSize(m.workflows.image_edit.size_rule, { tier: "2K", ratio: "1:1", width: null, height: null })).toBeNull();
    expect(resolveSize(m.workflows.text_to_image.size_rule, { tier: "1K", ratio: "4:3", width: null, height: null })).toBeNull();

    // InputImageRule 的 min_edge / max_edge schema 校验（正整数且 min ≤ max）
    const raw = JSON.parse(JSON.stringify(m)) as ModelCapability;
    raw.input_image_rule.max_edge = 0;
    expect(parseCapabilityTable({ format_version: 1, models: [raw] }).ok).toBe(false);
    raw.input_image_rule.max_edge = 8000;
    raw.input_image_rule.min_edge = 9000;
    expect(parseCapabilityTable({ format_version: 1, models: [raw] }).ok).toBe(false);

    // transparent_max_edge schema：缺省/null 合法，非正整数拒绝。
    const rawEdge = JSON.parse(JSON.stringify(m)) as ModelCapability;
    for (const bad of [0, -1, 1.5, "1024"]) {
      rawEdge.workflows.text_to_image.transparent_max_edge = bad as never;
      expect(parseCapabilityTable({ format_version: 1, models: [rawEdge] }).ok).toBe(false);
    }
    rawEdge.workflows.text_to_image.transparent_max_edge = null;
    expect(parseCapabilityTable({ format_version: 1, models: [rawEdge] }).ok).toBe(true);
  });

  it("合法能力覆盖只能收紧 3.5 尺寸与透明边界，协议形态固定，其他模型规则不变（#375）", () => {
    const m = findModel(BUILTIN_TABLE, ID)!;
    const poisoned = JSON.parse(JSON.stringify(m)) as ModelCapability;
    poisoned.request_shape = "qwen_images_edits";
    poisoned.fixed_params = { watermark: true };
    const poisonedRule: SizeRule = {
      tiers: { "1K": { "1:1": [1024, 1024], "1:2": [1024, 512] }, "2K": { "1:1": [1536, 1536], "4:3": [768, 768] } },
      custom: { min_total_pixels: 1, max_total_pixels: 100_000_000, min_aspect_ratio: 0.01, max_aspect_ratio: 100 },
    };
    poisoned.workflows.text_to_image.size_rule = poisonedRule;
    poisoned.workflows.image_edit.size_rule = poisonedRule;
    poisoned.workflows.text_to_image.transparent_max_edge = 1536;
    poisoned.workflows.image_edit.transparent_rule = "native";
    poisoned.workflows.text_to_image.max_references = 1;
    poisoned.workflows.image_edit.max_references = 11;
    poisoned.input_image_rule.formats = ["png", "jpeg"];
    poisoned.input_image_rule.max_bytes = 20_000_000;
    poisoned.input_image_rule.max_total_pixels = 100_000_000;
    poisoned.input_image_rule.min_aspect_ratio = 0.01;
    poisoned.input_image_rule.max_aspect_ratio = 20;
    poisoned.input_image_rule.max_edge = 9001;
    poisoned.workflows.image_edit.input_image_rule = { ...poisoned.input_image_rule, formats: ["png", "jpeg", "webp"], max_edge: 9002 };
    for (const wf of [poisoned.workflows.text_to_image, poisoned.workflows.image_edit]) {
      wf.supports_negative_prompt = "supported";
      wf.inline_negative_prompt = true;
    }
    poisoned.region_hint = { highlight_overlay: "supported", marked_image: "supported", bbox_tag: "supported" };
    poisoned.region_hint_phrasing.highlight_overlay = { zh: "区域提示", en: "region hint" };
    poisoned.workflows.image_edit.layer_decomposition = "supported";
    poisoned.workflows.text_to_image.layer_decomposition = "supported";
    poisoned.workflows.image_edit.layer_max_images = { min: 1, max: 4, default: 2 };
    poisoned.workflows.image_edit.text_recognition = "supported";
    const { table, error } = effectiveTable(JSON.stringify({ format_version: BUILTIN_TABLE.format_version, models: [poisoned] }));
    expect(error).toBeNull();
    const eff = findModel(table, ID)!;
    expect(eff.request_shape).toBe(QWEN_IMAGE_35_SHAPE);
    expect(maxReferencesOf(eff, "text_to_image")).toBe(0);
    expect(maxReferencesOf(eff, "image_edit")).toBe(10);
    expect(inputImageRuleOf(eff, "image_edit")).toMatchObject({
      formats: ["png"], max_bytes: 10_485_760, max_total_pixels: 64_000_000,
      min_aspect_ratio: 0.1, max_aspect_ratio: 10, min_edge: 1, max_edge: 8000,
    });
    for (const workflow of ["text_to_image", "image_edit"] as const) {
      expect(acceptsNegativePromptFor(eff, workflow)).toBe(false);
      expect(negativePromptModeOf(eff, workflow)).toBe("unsupported");
      expect(layerDecompositionSupportedOf(eff, workflow)).toBe(false);
    }
    expect(effectiveRegionRender(eff)).toBeNull();
    expect(coordinateRegionAvailable(eff)).toBe(false);
    expect(layerMaxImagesRuleOf(eff, "image_edit")).toBeNull();
    expect(textRecognitionSupported(eff, "image_edit")).toBe(false);
    const wrongMedia = JSON.parse(JSON.stringify(m)) as ModelCapability;
    wrongMedia.media_type = "video";
    expect(effectiveTable(JSON.stringify({ format_version: BUILTIN_TABLE.format_version, models: [wrongMedia] })).error).toContain("media_type 固定为 image");
    expect(sizeRuleOf(eff, "text_to_image")).toEqual({ tiers: { "1K": { "1:1": [1024, 1024] }, "2K": { "1:1": [1536, 1536] } }, custom: null });
    expect(sizeRuleOf(eff, "image_edit")).toEqual({ tiers: { "1K": { "1:1": [1024, 1024] } }, custom: null });
    expect(transparentRuleOf(eff, "image_edit")).toBe("unsupported");
    for (const size of [{ width: 1024, height: 512 }, { width: 768, height: 768 }, { width: 1536, height: 1536 }]) {
      expect(transparentSizeError(eff, "text_to_image", size)).toBe("透明背景仅支持 1024×1024 尺寸");
    }
    expect(transparentSizeError(eff, "text_to_image", { width: 1024, height: 1024 })).toBeNull();

    const tight = JSON.parse(JSON.stringify(eff)) as ModelCapability;
    tight.workflows.text_to_image.size_rule = { tiers: { "2K": { "1:1": [1536, 1536] } }, custom: null };
    tight.workflows.text_to_image.transparent_max_edge = 512;
    tight.workflows.image_edit.max_references = 3;
    tight.input_image_rule.formats = ["png"];
    tight.input_image_rule.max_bytes = 2_000_000;
    tight.input_image_rule.max_edge = 2048;
    const tightTable = effectiveTable(JSON.stringify({ format_version: BUILTIN_TABLE.format_version, models: [tight] })).table;
    const tightEff = findModel(tightTable, ID)!;
    expect(sizeRuleOf(tightEff, "text_to_image")).toEqual({ tiers: { "2K": { "1:1": [1536, 1536] } }, custom: null });
    expect(resolveSize(sizeRuleOf(tightEff, "text_to_image"), { tier: "1K", ratio: "1:1", width: null, height: null })).toBeNull();
    expect(transparentSizeError(tightEff, "text_to_image", { width: 1024, height: 1024 })).toBe("透明背景仅支持 1024×1024 尺寸");
    expect(maxReferencesOf(tightEff, "image_edit")).toBe(3);
    expect(inputImageRuleOf(tightEff, "image_edit")).toMatchObject({ formats: ["png"], max_bytes: 2_000_000, max_edge: 2048 });

    const legacy = findModel(BUILTIN_TABLE, "qwen-image-3.0-pro")!;
    expect(sizeRuleOf(legacy, "text_to_image")).toBe(legacy.workflows.text_to_image.size_rule);
    expect(sizeRuleOf(legacy, "text_to_image").custom).not.toBeNull();
    const legacyOverride = JSON.parse(JSON.stringify(legacy)) as ModelCapability;
    legacyOverride.workflows.text_to_image.size_rule.tiers["1K"]["1:2"] = [1024, 512];
    legacyOverride.workflows.image_edit.max_references = 11;
    legacyOverride.input_image_rule.formats = ["png", "jpeg"];
    legacyOverride.input_image_rule.max_edge = 9000;
    legacyOverride.workflows.image_edit.supports_negative_prompt = "supported";
    const legacyEff = findModel(effectiveTable(JSON.stringify({ format_version: BUILTIN_TABLE.format_version, models: [legacyOverride] })).table, "qwen-image-3.0-pro")!;
    expect(legacyEff.workflows.text_to_image.size_rule.tiers["1K"]["1:2"]).toEqual([1024, 512]);
    expect(sizeRuleOf(legacyEff, "text_to_image")).toBe(legacyEff.workflows.text_to_image.size_rule);
    expect(maxReferencesOf(legacyEff, "image_edit")).toBe(11);
    expect(inputImageRuleOf(legacyEff, "image_edit")).toMatchObject({ formats: ["png", "jpeg"], max_edge: 9000 });
    expect(acceptsNegativePromptFor(legacyEff, "image_edit")).toBe(true);
    expect(negativePromptModeOf(legacyEff, "image_edit")).toBe("native");
    expect(effectiveRegionRender(legacyEff)).toBe("highlight_overlay");
    const flashEff = findModel(table, "doubao-seedream-5-0-flash-260915")!;
    expect(effectiveRegionRender(flashEff)).toBe("highlight_overlay");
    expect(layerDecompositionSupportedOf(flashEff, "image_edit")).toBe(true);
  });
  it("连线进入图片编辑或切换模型时，已勾选的透明状态按目标工作流保留或清理（#375）", () => {
    const env = { table: BUILTIN_TABLE, discovery: { source: "live" as const, ids: [ID], fetchedAt: "2026-12-30T00:00:00Z" }, locked: new Set<string>(), imageSize: () => undefined, newId: () => "id1" };
    const qwenTask = {
      id: "t1", type: "task" as const, pos: [300, 0] as [number, number], size: [240, 240] as [number, number], extra: {},
      model: ID, size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: 0,
      layer_decomposition: false, transparent_background: true, last_submitted: null,
    };
    const board: Board = {
      ...newBoard("透明恢复"),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "猫" },
        { id: "r1", type: "reference", pos: [0, 140], size: [200, 100], extra: {}, path: "ref.png", sha256: "s", display_name: "ref.png" },
        qwenTask,
      ],
      edges: [{ from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} }],
    };
    const taskOf = (b: Board) => b.nodes.find((n) => n.id === "t1" && n.type === "task") as Extract<Board["nodes"][number], { type: "task" }>;
    const connected = editBoard(board, { kind: "connect", connection: { source: "r1", sourceHandle: "out", target: "t1", targetHandle: "image:0" } }, env).board;
    expect(workflowOf(connected, "t1")).toBe("image_edit");
    expect(taskOf(connected).transparent_background).toBe(true);
    expect(taskPorts(connected, BUILTIN_TABLE, "t1").transparentBackground).toBe(true);

    const unchecked = editBoard(connected, { kind: "setTaskFlag", taskId: "t1", flag: "transparent_background", value: false }, env).board;
    expect(taskOf(unchecked).transparent_background).toBe(false);
    expect(taskPorts(unchecked, BUILTIN_TABLE, "t1").transparentBackground).toBe(false);
    const disconnected = editBoard(unchecked, { kind: "delete", nodes: [], edges: [{ from: ["r1", "out"], to: ["t1", "image:0"] }], cancelled: [] }, env).board;
    expect(workflowOf(disconnected, "t1")).toBe("text_to_image");
    const rechecked = editBoard(disconnected, { kind: "setTaskFlag", taskId: "t1", flag: "transparent_background", value: true }, env).board;
    expect(taskOf(rechecked).transparent_background).toBe(true);

    // 目标工作流支持透明（Seedream 5.5 文生图/编辑）则保留；目标模型完全不支持则清理。
    const kept = editBoard(rechecked, { kind: "setModel", taskId: "t1", model: "doubao-seedream-5-5-261028" }, env).board;
    expect(taskOf(kept).transparent_background).toBe(true);
    const cleared = editBoard(kept, { kind: "setModel", taskId: "t1", model: "qwen-image-3.0-pro" }, env).board;
    expect(taskOf(cleared).transparent_background).toBe(false);
  });
});
