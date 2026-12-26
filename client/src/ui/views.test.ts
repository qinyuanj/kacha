// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { newBoard, type Board } from "../core/board";
import { DEFAULT_SETTINGS } from "../core/settings";
import { emptySnapshot, type UpdatePhase } from "../core/update";
import { IDLE_AUTO_VIEW } from "../core/updateAutoInstall";
import type { BoardListing, Usage } from "../shell/port";
import { boardGroups, boardRow, listDescription, listTitle, overSlots, runArchivedAction, runConfirm, slotsFull } from "./boardListView";
import { slotsRefusal } from "./boardText";
import { confirmDialog, exportPackStep, exportPlanStep, importOutcome, packImportOutcome, progressDialog } from "./boardPackOps";
import { dismissible, estimateText, exportButtonLabel, exportSummary, progressMax, progressText } from "./boardPackView";
import { applyPasteEffect, decideClipboardPaste, pasteEffect, pastePosition } from "./canvasPasteApply";
import { canvasClassName, canvasEdges, canvasThemeProps, clientPointOf, dropTargetAt, edgeIdOf, posOf } from "./canvasPoint";
import { copyOutcome, imageCopyFailureText, imageFormatOf } from "./copySelection";
import { decideRegenerate, decideRun, modalOpenOf, packExportDisabled, readStartup, restorePlan, saveFailureNotice, shouldRecordVersion, uiStateOf, uiStateText, usageNoticeVisible } from "./appHelpers";
import {
  baseImageAlt, baseImagePath, clearRects, dragPoint, editStateOf, exportAllImages, exportOneImage,
  initialEditTarget, layerName, layerOcrStyles, layerOcrText, layerStyleOf, overRegionLimit,
  pickedLayerIndex, pointAt, previewLayers, previewOutlines, previewTargets, rectsAfter, regionChange,
  removeSelected, shownRects, startDragAt, targetLabel, toggleChecked, toggleSolo,
} from "./previewLogic";
import { BUILTIN_TABLE } from "../core/capabilities";
import { concurrencyOnBlur, connectionText, discoveryText, settingsFileProblem, sourceDraftView, sourcesDraftValid } from "./settingsPanelView";
import { manualDownloadUrl, updateButtonView, updateSectionView, updateStatusView, updateToolbarView } from "./updateView";
import { canClean, cleanUnreferenced, cleanupNote, limitDraftOf, parseLimitDraft, unreadableNotice, unreferencedSummary, usageBreakdown, usageByDate, usageNoticeOf } from "./usageView";

const snap = (phase: UpdatePhase, patch: Partial<ReturnType<typeof emptySnapshot>> = {}) => ({ ...emptySnapshot(), phase, ...patch });
const sampleUsage = (patch: Partial<Usage> = {}): Usage => ({
  total_bytes: 1024, boards_bytes: 512, meta_bytes: 256, last_access: 1700000000,
  by_date: [{ date: "2026-01-01", bytes: 512 }], unreferenced: [{ dir: "d1", bytes: 512, last_write: 1 }],
  unreadable_board: null, limit_bytes: 2048, limit_level: "warn", ...patch,
});

describe("UI 视图与纯逻辑合集", () => {
  it("updateView / usageView / settingsPanelView", async () => {
    for (const p of ["available", "downloading", "ready", "installing"] as UpdatePhase[]) {
      expect(updateStatusView({ snapshot: snap(p), auto: IDLE_AUTO_VIEW }).visible).toBe(true);
      expect(updateButtonView(snap(p), "1.8.6", true).tone).toBe("action");
    }
    for (const p of ["disabled", "idle", "checking", "up_to_date", "error"] as UpdatePhase[]) {
      expect(updateStatusView({ snapshot: snap(p), auto: IDLE_AUTO_VIEW }).visible).toBe(false);
      expect(updateButtonView(snap(p), "1.8.6", true).tone).toBe("neutral");
    }
    expect(updateButtonView(snap("available"), "1.8.6", false)).toEqual({ label: "1.8.6", tone: "neutral", status: "自动更新尚不可用" });
    expect(updateStatusView({ snapshot: snap("ready"), auto: { ...IDLE_AUTO_VIEW, counting: true } }).canDefer).toBe(true);
    expect(updateSectionView({ snapshot: snap("ready", { verified: true, installable: true }), preparing: true, prepareError: "busy" })).toMatchObject({ canCheck: false, canInstall: false });
    const page = "http://lzxsvn:3000/qinyuanj/kacha-cd/releases/tag/v2.0.0";
    expect(manualDownloadUrl(snap("error", { error: "net", page_url: page }), "", false)).toBe(page);
    expect(manualDownloadUrl(snap("error", { error: "net", page_url: page }), "", true)).toBe("");
    expect(manualDownloadUrl(snap("error", { error: "net", page_url: "file:///C:/evil.exe" }), "", false)).toBe("");
    expect(manualDownloadUrl(snap("idle", { page_url: page }), "", false)).toBe("");
    expect(manualDownloadUrl(snap("ready", { page_url: page }), "替换失败", false)).toBe(page);
    expect(updateToolbarView({ snapshot: snap("ready", { verified: true, installable: true }), preparing: false, prepareError: "", installError: "", updateEnabled: true })).toMatchObject({
      showInstall: true, canInstall: true, manualUrl: "",
    });
    expect(updateToolbarView({ snapshot: snap("installing"), preparing: true, prepareError: "busy", installError: "", updateEnabled: true })).toMatchObject({
      canInstall: false, reason: "busy",
    });
    expect(updateToolbarView({ snapshot: snap("ready", { error: "安装失败，可重试", page_url: page }), preparing: false, prepareError: "", installError: "", updateEnabled: true })).toMatchObject({
      reason: "安装失败，可重试", manualUrl: page,
    });

    expect(usageNoticeOf(sampleUsage())).toEqual({ level: "warn", total: 1024, limit: 2048 });
    expect(usageNoticeOf(sampleUsage({ limit_level: null }))).toBeNull();
    expect(limitDraftOf(null)).toBe("");
    expect(limitDraftOf(1024 * 1024 * 1.5)).toBe("1.5");
    expect(parseLimitDraft("  ")).toEqual({ ok: true, bytes: 0 });
    expect(parseLimitDraft("2")).toEqual({ ok: true, bytes: 2 * 1024 * 1024 });
    expect(parseLimitDraft("-1").ok).toBe(false);
    expect(parseLimitDraft("1e20").ok).toBe(false);
    expect(unreferencedSummary([])).toBe("没有未引用任务目录");
    expect(unreferencedSummary([{ dir: "d1", bytes: 512, last_write: 1 }])).toContain("1 个未引用任务目录");
    expect(cleanupNote({ moved: [], skipped: [] })).toContain("0 个任务目录");
    expect(cleanupNote({ moved: [], skipped: ["a"] })).toContain("未动");
    expect(canClean(null, false)).toBe(false);
    expect(canClean(sampleUsage(), true)).toBe(false);
    expect(canClean(sampleUsage({ unreadable_board: "a" }), false)).toBe(false);
    expect(canClean(sampleUsage(), false)).toBe(true);
    expect(unreadableNotice("a")).toContain("a");
    expect(usageBreakdown(sampleUsage())).toContain("画板");
    expect(usageByDate(sampleUsage())).toContain("2026-01-01");
    expect(usageByDate(sampleUsage({ by_date: [] }))).toBe("还没有任务目录");
    const uport = { usage: { cleanupUnreferenced: vi.fn(async () => ({ moved: [{ dir: "d1", bytes: 1, last_write: 1 }], skipped: [] })) } };
    expect(await cleanUnreferenced(uport, null)).toEqual({ kind: "done", note: "" });
    expect(await cleanUnreferenced(uport, sampleUsage())).toMatchObject({ kind: "done" });
    uport.usage.cleanupUnreferenced.mockRejectedValueOnce(new Error("fail"));
    expect(await cleanUnreferenced(uport, sampleUsage())).toEqual({ kind: "failed", error: "fail" });

    expect(settingsFileProblem("ok")).toBeNull();
    expect(settingsFileProblem("newer")).toContain("更新版本");
    expect(settingsFileProblem("corrupt", 0, "bad")).toContain("bad");
    expect(settingsFileProblem("corrupt", 0, "bad")).toContain("保留原文件");
    expect(settingsFileProblem("corrupt", 0, "bad")).toContain("不会覆盖");
    expect(settingsFileProblem("unreadable")).toContain("无法读取");
    expect(settingsFileProblem("unreadable")).toContain("不会覆盖");
    const builtinDraft = { key: "d1", prefix: "lzxsvn", base_url: "http://127.0.0.1:8080", protocol: "openai-compatible" as const, apiKeyDraft: "k", originalPrefix: "lzxsvn" };
    expect(sourceDraftView({ draft: builtinDraft, sources: DEFAULT_SETTINGS.model_sources, keyConfigured: true, testing: false, saving: false })).toMatchObject({ plainHttp: true, canTest: true, canDelete: false });
    // 内置 lzxsvn 的旧团队网关主机名允许明文 HTTP；BYOK 使用同样地址仍报公网 HTTPS 错误。
    const legacyTeam = { ...builtinDraft, base_url: "http://team-gateway.example:3001" };
    expect(sourceDraftView({ draft: legacyTeam, sources: DEFAULT_SETTINGS.model_sources, keyConfigured: true, testing: false, saving: false })).toMatchObject({ urlError: null, plainHttp: true });
    const byokDraft = { key: "d2", prefix: "openai", base_url: "http://team-gateway.example:3001", protocol: "openai-compatible" as const, apiKeyDraft: "k", originalPrefix: null };
    expect(sourceDraftView({ draft: byokDraft, sources: DEFAULT_SETTINGS.model_sources, keyConfigured: false, testing: false, saving: false }).urlError).toContain("HTTPS");
    expect(sourcesDraftValid({ drafts: [builtinDraft], sources: DEFAULT_SETTINGS.model_sources, keyConfigured: { lzxsvn: true }, testing: false, saving: false })).toBe(true);
    // constructor 是合法新前缀；keyConfigured 只读自有键，原型上的同名属性不能被当成“已配置”。
    const ctorSource = { prefix: "constructor", base_url: "https://constructor.example/v1", protocol: "openai-compatible" as const };
    const ctorDraft = { key: "d3", prefix: "constructor", base_url: ctorSource.base_url, protocol: "openai-compatible" as const, apiKeyDraft: "", originalPrefix: "constructor" };
    expect(sourceDraftView({ draft: { ...byokDraft, prefix: "constructor", base_url: ctorSource.base_url }, sources: DEFAULT_SETTINGS.model_sources, keyConfigured: false, testing: false, saving: false }).prefixError).toBeNull();
    expect(sourceDraftView({ draft: ctorDraft, sources: [...DEFAULT_SETTINGS.model_sources, ctorSource], keyConfigured: false, testing: false, saving: false })).toMatchObject({ canClearKey: false, canTest: false, prefixLocked: true });
    expect(sourcesDraftValid({ drafts: [ctorDraft], sources: [...DEFAULT_SETTINGS.model_sources, ctorSource], keyConfigured: {}, testing: false, saving: false })).toBe(true);
    expect(concurrencyOnBlur("99", 3)).toBe("10");
    expect(connectionText({ ok: true, count: 2 })).toContain("2");
    expect(connectionText({ ok: false, message: "err" })).toBe("err");
    expect(discoveryText({ source: "live", fetchedAt: "2026-01-01T00:00:00Z" })).toContain("已从网关获取");
    expect(discoveryText({ source: "cached" })).toContain("使用缓存");
    expect(discoveryText({ source: "none" })).toContain("尚未从网关获取");
  });

  it("boardListView 与 boardPackView / boardPackOps", async () => {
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

    expect(progressText({ done: 0, total: 0 })).toBe("准备中…");
    expect(progressText({ done: 2048, total: 2 * 1024 * 1024 })).toContain("MB");
    expect(progressMax({ done: 0, total: 0 })).toBe(1);
    expect(estimateText(100, 200)).toContain("省去");
    expect(estimateText(100, 100)).not.toContain("省去");
    expect(exportSummary(1, 2)).toContain("2 张参考图");
    expect(exportSummary(1, 0)).not.toContain("参考图");
    expect(exportButtonLabel(1)).toBe("仍然导出…");
    expect(exportButtonLabel(0)).toBe("导出并下载…");
    expect(dismissible(progressDialog("x"))).toBe(false);

    const b = newBoard("t");
    const deps = {
      packFs: { isFile: vi.fn(async () => true), sha256: vi.fn(async () => "s") },
      io: { cancel: vi.fn(async () => undefined) },
      facts: vi.fn(async () => [{ entry: "a", size: 10, sha256: "s" }]),
      exportPack: vi.fn(async () => ({ task_dirs: 0, bytes: 10, target: "/out.ugcpack" })),
      version: async () => "1.8.6",
      log: vi.fn(),
    };
    const step = await exportPlanStep(deps, b, "a.ugcboard.json", "/root", () => () => undefined);
    expect(step.kind).toBe("confirm");
    if (step.kind === "confirm") {
      expect(confirmDialog(step.boardFile, step.plan, step.contents).stage).toBe("confirmExport");
      expect(await exportPackStep(deps, step.boardFile, step.plan, step.contents, () => () => undefined)).toMatchObject({ ok: true });
      deps.exportPack.mockRejectedValueOnce(new Error("已取消"));
      expect(await exportPackStep(deps, step.boardFile, step.plan, step.contents, () => () => undefined)).toMatchObject({ ok: false });
      deps.exportPack.mockRejectedValueOnce(new Error("io"));
      expect(await exportPackStep(deps, step.boardFile, step.plan, step.contents, () => () => undefined)).toMatchObject({ ok: false });
    }
    deps.facts.mockRejectedValueOnce(new Error("已取消"));
    expect((await exportPlanStep(deps, b, "a.ugcboard.json", "/root", () => () => undefined)).kind).toBe("failed");
    deps.facts.mockRejectedValueOnce(new Error("boom"));
    expect((await exportPlanStep(deps, b, "a.ugcboard.json", "/root", () => () => undefined)).kind).toBe("failed");

    expect(importOutcome({ kind: "newer", message: "v9" })).toEqual({ kind: "message", text: "v9" });
    expect(importOutcome({ kind: "corrupt", reason: "zip" })).toMatchObject({ kind: "toast" });
    expect(importOutcome({ kind: "cancelled" })).toMatchObject({ kind: "toast" });
    expect(importOutcome({ kind: "slotsFull", message: "full" })).toEqual({ kind: "toast", text: "full" });
    expect(importOutcome({ kind: "failed", error: "x" })).toMatchObject({ kind: "toast" });
    expect(importOutcome({ kind: "commitFailed", error: "x" })).toMatchObject({ kind: "dialog" });
    expect(importOutcome({ kind: "commitFailed", error: slotsRefusal({ used: 20, total: 20 }, 1)! })).toMatchObject({ kind: "toast" });
    expect(importOutcome({ kind: "done", summary: { imported: 1, skipped: 0, conflicts: [], message: "ok" }, written: [], writeError: null })).toEqual({ kind: "toast", text: "ok" });
    expect(importOutcome({ kind: "done", summary: { imported: 1, skipped: 0, conflicts: ["c"], message: "ok" }, written: [], writeError: "w" })).toMatchObject({ kind: "dialog" });

    const impDeps = {
      pickPackFile: vi.fn<() => Promise<File | null>>(async () => new File([], "a.ugcpack")),
      import: vi.fn(async (_f, o) => { await o.slotsRefusal?.(1); await o.openBoard("/a"); o.log("board_pack", {}); return { kind: "done", summary: { imported: 1, skipped: 0, conflicts: [], message: "ok" }, written: [], writeError: null }; }),
      listSlots: vi.fn(async () => ({ used: 1, total: 20 })),
      openBoard: vi.fn(async () => undefined),
      log: vi.fn(),
    };
    expect(await packImportOutcome(impDeps, () => () => undefined, vi.fn())).toEqual({ kind: "toast", text: "ok" });
    impDeps.pickPackFile.mockResolvedValueOnce(null);
    expect(await packImportOutcome(impDeps, () => () => undefined, vi.fn())).toEqual({ kind: "failed", text: "" });
    impDeps.pickPackFile.mockRejectedValueOnce(new Error("pick"));
    expect(await packImportOutcome(impDeps, () => () => undefined, vi.fn())).toMatchObject({ kind: "failed" });
    impDeps.import.mockRejectedValueOnce(new Error("imp"));
    expect(await packImportOutcome(impDeps, () => () => undefined, vi.fn())).toMatchObject({ kind: "failed" });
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
    expect(shouldRecordVersion("1.0", undefined, false)).toBe(true);
    expect(uiStateText(uiStateOf({ sessions: [{ key: "k", path: "/a" }], activeKey: "k" }, "1.0"))).toContain("/a");
    expect(usageNoticeVisible("warn", "warn")).toBe(false);
    expect(usageNoticeVisible("alert", "warn")).toBe(true);
    expect(modalOpenOf({ settingsOpen: false, changelogOpen: false, boardListOpen: false, confirmOpen: false, sendTextOpen: false, packDialogOpen: false })).toBe(false);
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
