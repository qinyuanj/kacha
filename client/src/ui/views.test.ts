// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { newBoard, type Board } from "../core/board";
import type { BoardListing } from "../shell/port";
import { boardGroups, boardRow, listDescription, listTitle, overSlots, runArchivedAction, runConfirm, slotsFull } from "./boardListView";
import { applyPasteEffect, decideClipboardPaste, pasteEffect, pastePosition } from "./canvasPasteApply";
import { canvasClassName, canvasEdges, canvasThemeProps, clientPointOf, dropTargetAt, edgeIdOf, posOf } from "./canvasPoint";
import { copyOutcome, imageCopyFailureText, imageFormatOf } from "./copySelection";
import { decideRegenerate, decideRun, modalOpenOf, packExportDisabled, readStartup, restorePlan, saveFailureNotice } from "./appHelpers";
import {
  baseImageAlt, baseImagePath, clearRects, dragPoint, editStateOf, exportAllImages, exportOneImage,
  initialEditTarget, layerName, layerOcrStyles, layerOcrText, layerStyleOf, overRegionLimit,
  pickedLayerIndex, pointAt, previewLayers, previewOutlines, previewTargets, rectsAfter, regionChange,
  removeSelected, shownRects, startDragAt, targetLabel, toggleChecked, toggleSolo,
} from "./previewLogic";
import { BUILTIN_TABLE } from "../core/capabilities";
import { settingsFileProblem } from "../slices/modelSources/controller";

describe("UI 视图与纯逻辑合集", () => {
  it("settingsFileProblem", async () => {
    expect(settingsFileProblem("ok")).toBeNull();
    expect(settingsFileProblem("newer")).toContain("更新版本");
    expect(settingsFileProblem("corrupt", 0, "bad")).toContain("bad");
    expect(settingsFileProblem("corrupt", 0, "bad")).toContain("保留原文件");
    expect(settingsFileProblem("corrupt", 0, "bad")).toContain("不会覆盖");
    expect(settingsFileProblem("unreadable")).toContain("无法读取");
    expect(settingsFileProblem("unreadable")).toContain("不会覆盖");
  });

  it("boardListView", async () => {
    const entry = { name: "a.ugcboard.json", path: "/a.ugcboard.json", archived: false, bytes: 100 };
    const listing: BoardListing = { boards: [entry, { name: "b.ugcboard.json", path: "/b.ugcboard.json", archived: true, bytes: 200 }], slots: { used: 21, total: 20 }, size_lines: { warn: 50, alert: 150 } };
    expect(boardGroups(listing, true).editable).toHaveLength(1);
    expect(boardGroups(null, false)).toEqual({ editable: [], archived: [] });
    expect(boardRow(entry, ["/a.ugcboard.json"], listing)).toMatchObject({ title: "a", isOpen: true, tier: "warn" });
    expect(slotsFull(listing)).toBe(true);
    expect(overSlots(listing)).toBe(true);
    expect(slotsFull(null)).toBe(false);
    expect(overSlots(null)).toBe(false);
    expect(listTitle(true, "管理")).toBe("管理");
    expect(listTitle(false, "管理")).toBe("画板列表");
    expect(listDescription(true)).toContain("从大到小");
    expect(listDescription(false)).toContain("数据根");
    expect(await runConfirm(null, vi.fn())).toEqual({ ok: false, error: "" });
    expect(await runConfirm({ entry, busy: false, error: null }, async () => undefined)).toEqual({ ok: true });
    expect(await runConfirm({ entry, busy: false, error: null }, async () => { throw new Error("boom"); })).toEqual({ ok: false, error: "boom" });
    expect(await runArchivedAction(async () => null, entry)).toBeNull();
    expect(await runArchivedAction(async () => { throw new Error("err"); }, entry)).toBe("err");

  });

  it("copySelection / canvasPasteApply / canvasPoint", () => {
    expect(imageCopyFailureText("unsupported", "tiff")).toContain("TIFF");
    expect(imageCopyFailureText("busy", "x")).toContain("x");
    expect(imageCopyFailureText("unknown")).toContain("unknown");
    expect(imageFormatOf("a/b.JPG")).toBe("jpeg");
    expect(imageFormatOf("a/noext")).toBe("");
    const promptNode = { id: "p1", type: "prompt" as const, pos: [0, 0] as [number, number], size: [100, 100] as [number, number], extra: {}, text: "hi" };
    const b: Board = {
      ...newBoard("t"),
      nodes: [
        { id: "r1", type: "reference", pos: [0, 0], size: [100, 100], extra: {}, path: "a.png", sha256: "s", display_name: "a.png" },
        promptNode,
      ],
      edges: [{ from: ["r1", "out"], to: ["p1", "positive"], source_layer: null, region: { rects: [[0, 0, 1, 1]], render: "highlight_overlay" }, system: false, extra: {} }],
    };
    expect(copyOutcome(b, [])).toEqual({ kind: "nothing" });
    expect(copyOutcome(b, ["r1"])).toEqual({ kind: "image", path: "a.png", format: "png" });
    expect(copyOutcome(b, ["p1"])).toEqual({ kind: "nodes" });

    expect(pastePosition({ pointer: { x: 1.4, y: 2.6 }, center: () => ({ x: 9, y: 9 }), toFlow: (p) => p })).toEqual([1, 3]);
    expect(pastePosition({ pointer: null, center: () => ({ x: 9.2, y: 8.8 }), toFlow: (p) => p })).toEqual([9, 9]);
    expect(decideClipboardPaste({ kind: "empty", text: null, images: [], reason: null, readFailureCount: 0 }, { readOnly: false, modal: false, textFocus: false, hasNodeClip: false, at: [0, 0] }).kind).toBe("notice");

    const file = new File([], "a.png");
    const clip = { nodes: [promptNode], edges: [] };
    const pdeps = { images: () => [file], readClipboard: () => clip, refuseText: (r: string) => `r:${r}`, noticeText: (n: string) => `n:${n}` };
    expect(pasteEffect({ kind: "pass" }, pdeps)).toEqual({ kind: "pass" });
    expect(pasteEffect({ kind: "refuse", reason: "readOnly" }, pdeps)).toEqual({ kind: "toast", text: "r:readOnly" });
    expect(pasteEffect({ kind: "notice", notice: "empty" }, pdeps)).toEqual({ kind: "toast", text: "n:empty" });
    expect(pasteEffect({ kind: "importImages", at: [1, 2] }, pdeps)).toEqual({ kind: "importImages", files: [file], at: [1, 2] });
    expect(pasteEffect({ kind: "importImages", at: [1, 2] }, { ...pdeps, images: () => [] })).toEqual({ kind: "swallow" });
    expect(pasteEffect({ kind: "pasteNodes" }, pdeps)).toEqual({ kind: "pasteNodes", clip });
    expect(pasteEffect({ kind: "pasteNodes" }, { ...pdeps, readClipboard: () => null })).toEqual({ kind: "swallow" });

    const sinks = { toast: vi.fn(), importPastedImages: vi.fn(), apply: vi.fn(), writeClipboard: vi.fn() };
    expect(applyPasteEffect({ kind: "pass" }, sinks)).toBe(false);
    expect(applyPasteEffect({ kind: "toast", text: "hi" }, sinks)).toBe(true);
    expect(applyPasteEffect({ kind: "importImages", files: [file], at: [1, 2] }, sinks)).toBe(true);
    expect(applyPasteEffect({ kind: "pasteNodes", clip }, sinks)).toBe(true);
    expect(sinks.toast).toHaveBeenCalledWith("hi");
    expect(sinks.importPastedImages).toHaveBeenCalled();
    expect(sinks.apply).toHaveBeenCalled();

    expect(edgeIdOf(b.edges[0])).toBe("r1:out->p1:positive");
    expect(posOf({ x: 1.6, y: -2.4 })).toEqual([2, -2]);
    expect(canvasClassName(true)).toBe("canvas connecting");
    expect(canvasClassName(false)).toBe("canvas");
    expect(clientPointOf({ clientX: 5, clientY: 6 } as MouseEvent)).toEqual({ x: 5, y: 6 });
    expect(clientPointOf({ changedTouches: [{ clientX: 7, clientY: 8 }] } as unknown as TouchEvent)).toEqual({ x: 7, y: 8 });
    expect(canvasEdges({ board: b, selectedEdges: new Set([edgeIdOf(b.edges[0])]), selectedNodes: new Set(), lineageEdges: new Set(), dragging: false })[0]).toMatchObject({ selected: true, label: "1 区域" });
    expect(canvasThemeProps("dark").colorMode).toBe("dark");
    const rf = document.createElement("div");
    rf.className = "react-flow";
    const node = document.createElement("div");
    node.className = "react-flow__node";
    node.setAttribute("data-id", "n1");
    const panel = document.createElement("div");
    panel.className = "react-flow__panel";
    rf.append(node, panel);
    document.body.append(rf);
    document.elementFromPoint = vi.fn(() => node);
    expect(dropTargetAt({ x: 0, y: 0 })).toEqual({ kind: "node", nodeId: "n1" });
    document.elementFromPoint = vi.fn(() => rf);
    expect(dropTargetAt({ x: 0, y: 0 })).toEqual({ kind: "pane" });
    document.elementFromPoint = vi.fn(() => panel);
    expect(dropTargetAt({ x: 0, y: 0 })).toBeNull();
    rf.remove();
  });

  it("previewLogic 与 appHelpers", async () => {
    const target = { label: "图1", edgeRef: { from: ["r1", "out"] as [string, string], to: ["t1", "image:0"] as [string, string] }, rects: [[0.1, 0.1, 0.5, 0.5] as [number, number, number, number]], render: "bbox_tag" as const, coordinateKind: "point" as const, firstRegion: 0 };
    const st = editStateOf(target);
    expect(st.regionMode).toBe("point");
    expect(initialEditTarget({}).editing).toBeNull();
    expect(initialEditTarget({ edit: target }).editing).toBe(target);
    expect(targetLabel(target)).toContain("1 区域");
    expect(targetLabel({ ...target, rects: [] })).toBe("图1");
    expect(overRegionLimit(99)).toBe(true);
    expect(regionChange(target.edgeRef, [], "overlay").region).toBeNull();
    expect(regionChange(target.edgeRef, [[0, 0, 1, 1]], "overlay").region?.render).toBe("highlight_overlay");
    expect(regionChange(target.edgeRef, [[0, 0, 1, 1]], "bbox").region?.render).toBe("bbox_tag");
    expect(clearRects()).toEqual([]);
    expect(removeSelected([[0, 0, 1, 1]], null)).toHaveLength(1);
    expect(removeSelected([[0, 0, 1, 1]], 0)).toHaveLength(0);
    expect(toggleChecked(new Set([0]), 0).size).toBe(0);
    expect(toggleSolo(1, 1)).toBeNull();
    expect(toggleSolo(null, 1)).toBe(1);
    expect(pickedLayerIndex(0, 2)).toBeNull();
    expect(pickedLayerIndex(1, 2)).toBe(1);
    expect(previewLayers(undefined)).toEqual([]);
    expect(previewTargets(undefined)).toEqual([]);
    expect(previewOutlines(undefined)).toEqual([]);

    const el = document.createElement("div");
    el.dataset.rectIndex = "0";
    const cornerEl = document.createElement("div");
    cornerEl.dataset.rectIndex = "0";
    cornerEl.dataset.corner = "nw";
    const fullState = { ...st, drag: null };
    const drawD = startDragAt(fullState, null, { x: 0.2, y: 0.2 }).drag;
    const moveD = startDragAt(fullState, el, { x: 0.2, y: 0.2 }).drag;
    const resD = startDragAt(fullState, cornerEl, { x: 0.2, y: 0.2 }).drag;
    expect(shownRects(dragPoint(drawD, { x: 0.4, y: 0.4 }), st.rects)).toHaveLength(2);
    expect(shownRects(dragPoint(moveD, { x: 0.3, y: 0.3 }), st.rects)).toHaveLength(1);
    expect(shownRects(dragPoint(resD, { x: 0.05, y: 0.05 }), st.rects)).toHaveLength(1);
    expect(rectsAfter(drawD, st.rects, { x: 0.4, y: 0.4 })).toHaveLength(2);
    expect(rectsAfter(drawD, st.rects, { x: 0.2, y: 0.2 })).toHaveLength(1);
    expect(rectsAfter(moveD, st.rects, { x: 0.3, y: 0.3 })).toHaveLength(1);
    expect(rectsAfter(resD, st.rects, { x: 0.05, y: 0.05 })).toHaveLength(1);
    const img = { getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }) } as unknown as HTMLImageElement;
    expect(pointAt({ current: img }, { clientX: 50, clientY: 50 })).toEqual({ x: 0.5, y: 0.5 });

    const layer = { index: 1, file: "l1.png", z_index: 2, has_alpha: true, bounding_box: { absolute: [10, 20, 50, 60] as [number, number, number, number], normalized: [0, 0, 1, 1] as [number, number, number, number] }, text_recognition: { text: " Hi ", lines: [{ text: "Hi", runs: [{ text: "Hi", style: { bold: true } }] }] } };
    expect(layerStyleOf({ ...layer, bounding_box: [0, 0, 1, 1] }, null)).toBeUndefined();
    expect(layerStyleOf(layer, null)).toEqual({ visibility: "hidden" });
    expect(layerStyleOf(layer, { sha256: "s", bytes: 1, width: 100, height: 100, format: "png", has_alpha: true })?.left).toBe("10%");
    expect(layerName(layer, 0)).toBe("图层1");
    expect(layerOcrText(layer)).toBe("Hi");
    expect(layerOcrStyles(layer)).toEqual(["粗体"]);
    expect(baseImagePath({ absPath: "/base.png" }, [{ absPath: "/l1.png" }], null)).toBe("/base.png");
    expect(baseImagePath({ absPath: "/base.png" }, [{ absPath: "/l1.png" }], 0)).toBe("/l1.png");
    expect(baseImageAlt({ title: "T" }, [{ record: layer }], null)).toBe("T");
    expect(baseImageAlt({ title: "T" }, [{ record: layer }], 0)).toBe("l1.png");

    const toasts: string[] = [];
    const eport = { saveCopyAs: vi.fn(async () => ({ kind: "saved" as const })), downloadImage: vi.fn(async () => ({ kind: "cancelled" as const })) };
    await exportOneImage(eport, (m) => toasts.push(m), vi.fn(), "/a.png");
    await exportAllImages(eport, (m) => toasts.push(m), vi.fn(), "/a.png");
    eport.saveCopyAs.mockRejectedValueOnce(new Error("io"));
    await exportOneImage(eport, (m) => toasts.push(m), vi.fn(), "/a.png");
    expect(toasts).toEqual(["已开始下载", "导出失败：io"]);

    // appHelpers
    const sr = await readStartup({ capabilityOverride: async () => { throw new Error("nope"); }, uiState: async () => { throw new Error("nope"); } });
    expect(sr.tableError).toContain("nope");
    expect(sr.uiReadFailed).toBe(true);
    expect(restorePlan({ open_boards: ["/a", "/b", "/c"], active_board: "/b" }, ["/a"], ["/c"])).toEqual({ opened: ["/a"], notices: ["找不到画板文件：/b"], activate: "/a" });
    expect(modalOpenOf({ settingsOpen: false, boardListOpen: false, confirmOpen: false, sendTextOpen: false, packDialogOpen: false })).toBe(false);
    expect(packExportDisabled(undefined)).toBe("没有打开的画板");
    expect(packExportDisabled({ status: "corrupt" })).toContain("不能导出");
    expect(packExportDisabled({ status: "ok" })).toBeNull();
    expect(saveFailureNotice({ saveError: "e", missing: true, conflicted: false }).actions).toContain("close");
    expect(saveFailureNotice({ saveError: "e", missing: false, conflicted: true }).actions).toContain("reload");
    expect(saveFailureNotice({ saveError: "e", missing: false, conflicted: false }).actions).toContain("retry");
    expect(decideRun([], 0, true).kind).toBe("toast");
    const cleanItem = { taskId: "t1", modelName: "m", firstLine: "p", refCount: 0, sizeText: "1K", copies: 1, reasons: [], warnings: [], notes: [], send: null } as never;
    expect(decideRun([cleanItem], 0, false)).toEqual({ kind: "needKey" });
    expect(decideRun([cleanItem], 0, true)).toEqual({ kind: "submit", taskId: "t1" });
    expect(decideRun([cleanItem, { ...(cleanItem as object), taskId: "t2" } as never], 1, true)).toMatchObject({ kind: "confirm", scope: "selection" });
    const taskBoard: Board = {
      ...newBoard("t"),
      nodes: [{ id: "t1", type: "task", pos: [0, 0], size: [200, 200], extra: {}, model: "qwen-image-3.0-pro", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: 0, layer_decomposition: false, transparent_background: false, count: 2, last_submitted: null }],
    };
    expect(decideRegenerate(taskBoard, BUILTIN_TABLE, "t1", 3, "from1")).toEqual({ kind: "regenerate", copies: 1 });
    expect(decideRegenerate(taskBoard, BUILTIN_TABLE, "t1", 3).kind).toBe("confirm");
    expect(decideRegenerate(taskBoard, BUILTIN_TABLE, "t1", 1)).toEqual({ kind: "regenerate", copies: 1 });
  });
});
