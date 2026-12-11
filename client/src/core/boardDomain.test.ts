import { describe, expect, it } from "vitest";
import { archiveDir, isArchivedPath, isReadOnlyAction, readOnlyMenu } from "./archive";
import { syncAutoRatios } from "./autoRatio";
import { base64Of, base64ToBytes } from "./base64";
import { BOARD_EXTENSION, newBoard, openBoard, parseBoard, runCopies, serializeBoard, uniqueBoardFileName, type Board, type PromptNode } from "./board";
import { bySizeDescending, sizeTier } from "./boardSize";
import { BUILTIN_TABLE, effectiveTable, findModel, isRetiredModel, modelsByTier, RETIRED_LITE_MODEL } from "./capabilities";
import { cardDropConnection, dragCreateItems } from "./dragCreate";
import { changeClass, editBoard, type BoardChange } from "./edit";
import { errorText } from "./errors";
import { expandedTasks, forgetOnSelectionChange, toggleExpanded } from "./expand";
import { canConnect, connect, promptText, workflowOf } from "./graph";
import { emptyHistory, recordChange, redo, redoLabel, undo, undoLabel } from "./history";
import { newId } from "./ids";
import { addAsReference, continueEditing, copySelection, lineage, pasteClip } from "./iterate";
import { addResultNode, placeNear } from "./layout";
import { imageMinSize, renderedImageSize, sizeSpecAspect } from "./nodeSize";
import { basename, dirname, joinPath, resolveFromRoot, toRootRelative } from "./paths";
import { connectablePorts, edgeClassName, portDragClassName } from "./ports";
import { findReferenceFile, findResultFile } from "./relocate";
import { applySelection, duplicateNodes, isTrackpadPan, nudgeDelta, nudgeNodes, settleAltDrag } from "./selection";
import { sha256Hex } from "./sha256";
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
});
