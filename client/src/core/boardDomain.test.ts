import { describe, expect, it } from "vitest";
import { archiveDir, isArchivedPath, isReadOnlyAction, readOnlyMenu } from "./archive";
import { syncAutoRatios } from "./autoRatio";
import { base64Of, base64ToBytes } from "./base64";
import { BOARD_EXTENSION, newBoard, openBoard, parseBoard, runCopies, serializeBoard, uniqueBoardFileName, type Board, type PromptNode } from "./board";
import { bySizeDescending, sizeTier } from "./boardSize";
import { BUILTIN_TABLE, effectiveTable, findModel, isRetiredModel, mediaTypeOf, modelsByMediaAndTier, modelsByTier, parseCapabilityTable, RETIRED_LITE_MODEL, type ModelCapability } from "./capabilities";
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
import { effectiveRegionRender } from "./region";
import { availableModels } from "./settings";
import { autoSizeSpec, commitRatioInput, defaultSizeSpec, inferRatio, resolveSize } from "./size";
import { parseUiState, serializeUiState } from "./uiState";

const MODEL = "qwen-image-3.0-pro";
const DISCOVERY = { source: "live" as const, ids: [MODEL], fetchedAt: "2026-01-01T00:00:00Z" };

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
    expect(runEdit({ kind: "setRegion", edge: { from: ["r1", "out"], to: ["t1", "image:1"] }, region: null }).step?.label).toBe("清除修改区域");
    expect(runEdit({ kind: "setRegion", edge: { from: ["nope", "out"], to: ["t1", "image:9"] }, region: null }).step).toBeNull();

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

  it("MOSS 双档文生图能力表上架、实测尺寸预设与参考图工作流边界（#300）", () => {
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
      expect(m.workflows.text_to_image.size_rule).toEqual({
        tiers: { "1K": { "1:1": [1024, 1024] }, "2K": { "2:1": [2048, 1024] } },
        custom: null,
      });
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
