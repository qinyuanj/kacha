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
import { concurrencyOnBlur, connectionText, discoveryText, settingsFileProblem, settingsPanelView, settingsToSave } from "./settingsPanelView";
import { updateButtonView, updateSectionView, updateStatusView } from "./updateView";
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
    expect(settingsFileProblem("unreadable")).toContain("无法读取");
    expect(settingsPanelView({ baseUrl: "http://127.0.0.1:8080", concurrencyDraft: "6", savedConcurrency: 3, file: "ok", apiKey: "k", testing: false, saving: false })).toMatchObject({ plainHttp: true, highConcurrency: true, canTest: true, canSave: true });
    expect(settingsPanelView({ baseUrl: "bad", concurrencyDraft: "1", savedConcurrency: 3, file: "newer", apiKey: "", testing: true, saving: true })).toMatchObject({ readOnly: true, canTest: false, canSave: false });
    expect(concurrencyOnBlur("99", 3)).toBe("10");
    expect(connectionText({ ok: true, count: 2 })).toContain("2");
    expect(connectionText({ ok: false, message: "err" })).toBe("err");
    expect(discoveryText({ source: "live", fetchedAt: "2026-01-01T00:00:00Z" })).toContain("已从网关获取");
    expect(discoveryText({ source: "cached" })).toContain("使用缓存");
    expect(discoveryText({ source: "none" })).toContain("尚未从网关获取");
    expect(settingsToSave(DEFAULT_SETTINGS, "https://gw.example", "4").concurrency).toBe(4);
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
});
