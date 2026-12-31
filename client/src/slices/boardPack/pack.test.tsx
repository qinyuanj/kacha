// @vitest-environment jsdom
import { act, createElement, StrictMode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type ResultNode, type ResultRecord } from "../../core/board";
import { IMPORTED_REFERENCES_DIR, PACK_FORMAT_VERSION, PACK_MANIFEST, type PackEntryFact } from "../../core/boardPack";
import { slotsRefusal } from "../../ui/boardText";
import { PortError } from "../../shell/port";
import { DataRootController } from "../dataRoot/controller";
import { createFakeDataRootStore } from "../dataRoot/testing/fakeDataRootStore";
import { BoardPackDialog } from "./BoardPackDialog";
import { BoardPackController } from "./controller";
import { BoardPackProvider, useBoardPack } from "./context";
import { BoardPackOverlay } from "./BoardPackOverlay";
import { BoardPackToolbarControl } from "./BoardPackToolbarControl";
import {
  buildExportSpec, buildManifest, byPath, exportSources, PACK_CANCELLED,
  planExport, planPackContents, runCancellable,
} from "./plan";
import type { BoardPackBoards, PackSlots } from "./ports";
import { createFakeBoardPackPort } from "./testing/fakeBoardPackPort";
import { dismissible, estimateText, exportButtonLabel, exportSummary, progressMax, progressText, type PackDialogState } from "./view";
import { importOutcome, IMPORT_PHASES, packImportOutcome } from "./ops";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
const withTimeout = async <T,>(promise: Promise<T>, ms = 3000): Promise<T> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("活动操作未在取消后收敛")), ms); }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
};

let container: HTMLDivElement;
let root: Root;
beforeEach(() => { container = document.createElement("div"); document.body.appendChild(container); root = createRoot(container); });
afterEach(async () => { await act(async () => root.unmount()); container.remove(); });

const REC = (layers?: ResultRecord["layers"]): ResultRecord => ({
  model: "m", prompt: "hi", negative_prompt: "", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
  submitted_at: "2026-01-01T00:00:00Z", ...(layers ? { layers } : {}),
});
const resNode = (id: string, task_id: string, path: string, layers?: ResultRecord["layers"]): ResultNode => ({
  id, type: "result", pos: [0, 0], size: [200, 200], extra: {}, task_id, file: "result.png", path, layer_count: layers?.length ?? 0, record: REC(layers),
});

function harness(portOptions: { slots?: PackSlots | null } = {}, overrides: Partial<BoardPackBoards> = {}) {
  const port = createFakeBoardPackPort({
    userRoot: "/root", version: "1.8.6", slots: { used: 1, total: 20 },
    fs: { isFile: vi.fn(async () => true), sha256: vi.fn(async () => "sha") },
    ...portOptions,
  });
  const board = newBoard("测试");
  const boards: BoardPackBoards = {
    flushAll: vi.fn(async () => undefined),
    getBoard: vi.fn(() => board),
    boardFileName: vi.fn(() => "a.ugcboard.json"),
    openImportedBoard: vi.fn(async () => undefined),
    ...overrides,
  };
  const controller = new BoardPackController(port, boards);
  return { port, board, boards, controller };
}

describe("画板包导出规划、去重与规格", () => {
  it("runCancellable 复位取消标记并区分成功/取消/失败", async () => {
    const cancel = vi.fn(async () => undefined);
    const onStage = vi.fn();
    expect(await runCancellable({ cancel }, onStage, async () => 42)).toEqual({ ok: true, value: 42 });
    expect(await runCancellable({ cancel }, onStage, async () => { throw new Error(PACK_CANCELLED); })).toEqual({ ok: false, result: "cancelled", error: PACK_CANCELLED });
    // 桌面导出取消按同形 PortError(kind=cancelled, message="已取消导出") 拒绝，必须归入取消而非失败
    expect(await runCancellable({ cancel }, onStage, async () => { throw new PortError({ kind: "cancelled", code: "cancelled", message: "已取消导出", status: 0 }); }))
      .toEqual({ ok: false, result: "cancelled", error: "已取消导出" });
    expect(await runCancellable({ cancel }, onStage, async () => { throw new Error("io"); })).toEqual({ ok: false, result: "failed", error: "io" });
    expect(cancel).toHaveBeenCalledWith(false);
    expect(onStage).toHaveBeenCalledWith("progress");
  });

  it("planExport 收集任务目录、图层、外部参考图并记录缺图", async () => {
    const taskId = "20260101T000000Z-aaaa1111";
    const taskDir = `2026-01-01/${taskId}`;
    const b: Board = {
      ...newBoard("测试"),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "hi" },
        { id: "t1", type: "task", pos: [0, 0], size: [200, 200], extra: {}, model: "qwen-image-3.0-pro", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: 0, layer_decomposition: false, transparent_background: false, last_submitted: { task_id: taskId, copy_task_ids: [taskId], model: "qwen-image-3.0-pro", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, positive_prompt: "hi", negative_prompt: "", references: [], layer_decomposition: false, transparent_background: false } },
        resNode("res1", taskId, `/root/${taskDir}/result.png`, [{ file: "layer_01.png", z_index: 1, bounding_box: [0, 0, 1, 1] }]),
        resNode("resMissing", taskId, `${taskDir}/missing.png`),
        { id: "ref1", type: "reference", pos: [0, 0], size: [200, 200], extra: {}, path: "/ext/cat.JPG", sha256: "old", display_name: "cat.JPG" },
        { id: "refDup", type: "reference", pos: [0, 0], size: [200, 200], extra: {}, path: "/ext/cat2.jpg", sha256: "old", display_name: "cat2.jpg" },
        { id: "refNoExt", type: "reference", pos: [0, 0], size: [200, 200], extra: {}, path: "/ext/noext", sha256: "old", display_name: "noext" },
        { id: "refMissing", type: "reference", pos: [0, 0], size: [200, 200], extra: {}, path: "/ext/gone.png", sha256: "old", display_name: "gone.png" },
        resNode("resExt", "x", "/ext/out.png"),
      ],
    };
    const fs = {
      isFile: vi.fn(async (p: string) => p.endsWith("result.png")),
      sha256: vi.fn(async (p: string) => {
        if (p.includes("gone")) throw new Error("ENOENT");
        if (p.includes("cat")) return "sha-cat";
        if (p.includes("noext")) return "sha-noext";
        return "sha-out";
      }),
    };
    const plan = await planExport(b, "/root", fs);
    expect(plan.taskDirs).toEqual([taskDir]);
    expect(plan.files.map((f) => f.entry)).toEqual([
      `${IMPORTED_REFERENCES_DIR}/sha-cat.jpg`,
      `${IMPORTED_REFERENCES_DIR}/sha-noext.png`,
      `${IMPORTED_REFERENCES_DIR}/sha-out.png`,
    ]);
    expect(plan.missing.map((m) => m.nodeId)).toEqual(["res1", "resMissing", "refMissing"]);
    expect(exportSources(plan)).toEqual({ task_dirs: plan.taskDirs, files: plan.files });

    const contents = planPackContents([
      { entry: `${taskDir}/b.png`, size: 100, sha256: "s1" },
      { entry: `${taskDir}/a.png`, size: 100, sha256: "s1" },
      { entry: `${IMPORTED_REFERENCES_DIR}/c.png`, size: 100, sha256: "s1" },
      { entry: "manifest.json", size: 50, sha256: "s1" },
    ]);
    expect(contents.duplicates).toEqual({
      [`${taskDir}/b.png`]: `${taskDir}/a.png`,
      [`${IMPORTED_REFERENCES_DIR}/c.png`]: `${taskDir}/a.png`,
    });
    expect(contents.bytes).toBe(150);
    expect(contents.totalBytes).toBe(350);

    const spec = buildExportSpec("1.8.6", "a.ugcboard.json", plan, contents);
    expect(spec.texts[0].entry).toBe(PACK_MANIFEST);
    expect(JSON.parse(buildManifest("1.8.6", ["画板/a.ugcboard.json"], contents.duplicates)).pack_format_version).toBe(PACK_FORMAT_VERSION);
    expect(spec.omitted).toEqual(Object.keys(contents.duplicates).sort(byPath));
  });

  it("视频任务目录、封面相对化、重定位外部视频与内容去重", async () => {
    const tid1 = "20261211T120000Z-vid00001";
    const tid2 = "20261211T120500Z-vid00002";
    const dir1 = `2026-12-11/${tid1}`;
    const dir2 = `2026-12-11/${tid2}`;
    const v1: ResultNode = {
      ...resNode("v1", tid1, `/root/${dir1}/result.mp4`),
      file: "result.mp4", media_type: "video", poster: `/root/${dir1}/poster.jpg`,
      video: { duration_sec: 5, resolution: "720P", has_poster: true },
    };
    const vRelocated: ResultNode = {
      ...resNode("v2", tid2, `/root/${IMPORTED_REFERENCES_DIR}/relocated.mp4`),
      file: "result.mp4", media_type: "video", poster: `/root/${dir2}/poster.jpg`,
    };
    const vMissing: ResultNode = {
      ...resNode("v3", tid2, `${dir2}/result.mp4`),
      file: "result.mp4", media_type: "video",
    };
    const b: Board = { ...newBoard("视频画板"), nodes: [v1, vRelocated, vMissing], edges: [] };
    const fs = {
      isFile: vi.fn(async (p: string) => p.endsWith(`${dir1}/result.mp4`)),
      sha256: vi.fn(async () => "sha-reloc-mp4"),
    };
    const plan = await planExport(b, "/root", fs);
    expect(plan.taskDirs).toEqual([dir1, dir2]);
    expect(plan.files).toEqual([{ source: `/root/${IMPORTED_REFERENCES_DIR}/relocated.mp4`, entry: `${IMPORTED_REFERENCES_DIR}/sha-reloc-mp4.mp4` }]);
    expect(plan.missing).toEqual([{ nodeId: "v3", path: `${dir2}/result.mp4` }]);
    const exportedV1 = plan.board.nodes.find((n) => n.id === "v1") as ResultNode;
    expect(exportedV1.path).toBe(`${dir1}/result.mp4`);
    expect(exportedV1.poster).toBe(`${dir1}/poster.jpg`);
    const exportedV2 = plan.board.nodes.find((n) => n.id === "v2") as ResultNode;
    expect(exportedV2.path).toBe(`${IMPORTED_REFERENCES_DIR}/sha-reloc-mp4.mp4`);
    expect(exportedV2.poster).toBe(`${dir2}/poster.jpg`);

    const contents = planPackContents([
      { entry: `${dir1}/result.mp4`, size: 5000, sha256: "vid-sha" },
      { entry: `${dir2}/result.mp4`, size: 5000, sha256: "vid-sha" },
      { entry: `${dir1}/reference-1.png`, size: 800, sha256: "ref-sha" },
      { entry: `${IMPORTED_REFERENCES_DIR}/ref.png`, size: 800, sha256: "ref-sha" },
    ]);
    expect(contents.duplicates).toEqual({
      [`${dir2}/result.mp4`]: `${dir1}/result.mp4`,
      [`${IMPORTED_REFERENCES_DIR}/ref.png`]: `${dir1}/reference-1.png`,
    });
    expect(contents.bytes).toBe(5800);
    expect(contents.totalBytes).toBe(11600);
  });

  it("进度与确认文案", () => {
    expect(progressText({ done: 0, total: 0 })).toBe("准备中…");
    expect(progressText({ done: 2048, total: 2 * 1024 * 1024 })).toContain("MB");
    expect(progressMax({ done: 0, total: 0 })).toBe(1);
    expect(estimateText(100, 200)).toContain("省去");
    expect(estimateText(100, 100)).not.toContain("省去");
    expect(exportSummary(1, 2)).toContain("2 张参考图");
    expect(exportSummary(1, 0)).not.toContain("参考图");
    expect(exportButtonLabel(1)).toBe("仍然导出…");
    expect(exportButtonLabel(0)).toBe("导出并下载…");
    expect(dismissible({ stage: "progress", title: "x" })).toBe(false);
  });
});

describe("画板包切片控制器、编排与界面", () => {
  it("导出预览 → 确认导出 → 忙碌态阻断数据根迁移 → 完成提示", async () => {
    const h = harness();
    let release!: (value: PackEntryFact[]) => void;
    const gate = new Promise<PackEntryFact[]>((resolve) => { release = resolve; });
    h.port.store.facts = () => gate;
    const running = h.controller.prepareExport("k1");
    await vi.waitFor(() => expect(h.controller.getView().packBusy).toBe(true));
    expect(h.controller.getView().dialog?.stage).toBe("progress");
    expect(h.controller.getView().modalOpen).toBe(true);
    const storeHarness = createFakeDataRootStore({ root: "C:/old", status: { root: "C:/old", moving: false, done: 0, total: 0 } });
    const dataRoot = new DataRootController({
      store: storeHarness.port,
      confirm: vi.fn(async () => true),
      reload: vi.fn(),
      notify: vi.fn(),
      preferences: { remapDataRoot: vi.fn(async () => undefined) },
      workbench: {
        pendingTasks: () => 0,
        packBusy: () => h.controller.getView().packBusy,
        flushBoards: async () => undefined,
        hasUnsavedChanges: () => false,
        setSubmissionGuard: () => undefined,
      },
    });
    await dataRoot.move();
    expect(dataRoot.getView().message).toContain("画板包");
    expect(storeHarness.calls().pick).toBe(0);
    release([{ entry: "a", size: 10, sha256: "s" }]);
    await running;
    expect(h.boards.flushAll).toHaveBeenCalled();
    expect(h.controller.getView().dialog?.stage).toBe("confirmExport");
    expect(h.controller.getView().packBusy).toBe(false);
    h.port.queueExport({ task_dirs: 0, bytes: 10, target: "/out.ugcpack" });
    await h.controller.confirmExport();
    expect(h.controller.getView().dialog).toBeNull();
    expect(h.controller.getView().notice).toContain("已导出画板包 /out.ugcpack");
    expect(h.port.logs()).toContainEqual(expect.objectContaining({ action: "export", result: "ok" }));
  });

  it("导出失败、取消与确认阶段失败都以提示收场", async () => {
    const h = harness();
    h.port.queueFacts(new Error("已取消"));
    await h.controller.prepareExport("k1");
    expect(h.controller.getView().dialog).toBeNull();
    expect(h.controller.getView().notice).toBe("已取消导出画板包");
    h.port.queueFacts(new Error("boom"));
    await h.controller.prepareExport("k1");
    expect(h.controller.getView().notice).toBe("无法导出画板包：boom");
    h.port.queueFacts([]);
    await h.controller.prepareExport("k1");
    expect(h.controller.getView().dialog?.stage).toBe("confirmExport");
    h.port.queueExport(new Error("已取消"));
    await h.controller.confirmExport();
    expect(h.controller.getView().notice).toBe("已取消导出画板包");
    h.port.queueFacts([]);
    await h.controller.prepareExport("k1");
    h.port.queueExport(new Error("io"));
    await h.controller.confirmExport();
    expect(h.controller.getView().notice).toBe("导出画板包失败：io");
  });

  it("导入进度忙碌态：从取消入口触发后活动导入落到取消提示、关闭进度弹窗并恢复 packBusy", async () => {
    const h = harness();
    h.port.queuePick("a.ugcpack");
    h.port.queueImport({ kind: "done", summary: { imported: 1, skipped: 0, conflicts: [], message: "导入完成" }, written: ["a.ugcboard.json"], writeError: null }, ["/root/画板/a.ugcboard.json"], ["extract", "boards"], true);
    const running = h.controller.importPack();
    await vi.waitFor(() => { expect(h.controller.getView().packBusy).toBe(true); expect(h.port.calls().imports).toBe(1); });
    expect(h.controller.getView().dialog?.stage).toBe("progress");
    h.controller.cancelProgress();
    await withTimeout(running);
    expect(h.port.calls().cancel).toBe(1);
    expect(h.controller.getView().dialog).toBeNull();
    expect(h.controller.getView().packBusy).toBe(false);
    expect(h.controller.getView().notice).toBe("已取消导入；已移入的任务目录保留");
    expect(h.boards.openImportedBoard).not.toHaveBeenCalled();

    // 取消不会残留到下一次导入：再次导入正常完成
    h.port.queuePick("b.ugcpack");
    h.port.queueImport({ kind: "done", summary: { imported: 1, skipped: 0, conflicts: [], message: "再次导入完成" }, written: ["b.ugcboard.json"], writeError: null }, ["/root/画板/b.ugcboard.json"]);
    await h.controller.importPack();
    expect(h.controller.getView().notice).toBe("再次导入完成");
    expect(h.boards.openImportedBoard).toHaveBeenCalledWith("/root/画板/b.ugcboard.json");
  });

  it("切片弹窗取消按钮端到端：活动导入与活动导出取消后落到取消提示、关闭弹窗且 packBusy=false", async () => {
    const hImport = harness();
    hImport.port.queuePick("a.ugcpack");
    hImport.port.queueImport({ kind: "done", summary: { imported: 1, skipped: 0, conflicts: [], message: "导入完成" }, written: ["a.ugcboard.json"], writeError: null }, ["/root/画板/a.ugcboard.json"], undefined, true);
    await act(async () => root.render(createElement(BoardPackProvider, { controller: hImport.controller, children: createElement(BoardPackOverlay) })));
    const importRun = hImport.controller.importPack();
    await act(async () => { await vi.waitFor(() => expect(hImport.controller.getView().packBusy).toBe(true)); });
    expect(container.querySelector(".modal")).not.toBeNull();
    const importCancelBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "取消")!;
    expect(importCancelBtn).toBeTruthy();
    await act(async () => { importCancelBtn.click(); await withTimeout(importRun); });
    expect(hImport.port.calls().cancel).toBe(1);
    expect(hImport.controller.getView().dialog).toBeNull();
    expect(hImport.controller.getView().packBusy).toBe(false);
    expect(container.querySelector(".modal")).toBeNull();
    expect(container.textContent).toContain("已取消导入；已移入的任务目录保留");
    expect(hImport.boards.openImportedBoard).not.toHaveBeenCalled();

    const hExport = harness();
    hExport.port.queueFacts([]);
    await hExport.controller.prepareExport("k1");
    expect(hExport.controller.getView().dialog?.stage).toBe("confirmExport");
    hExport.port.queueExport({ task_dirs: 0, bytes: 10, target: "/out.ugcpack" }, true);
    await act(async () => root.render(createElement(BoardPackProvider, { controller: hExport.controller, children: createElement(BoardPackOverlay) })));
    const exportRun = hExport.controller.confirmExport();
    await act(async () => { await vi.waitFor(() => { expect(hExport.controller.getView().packBusy).toBe(true); expect(hExport.port.calls().exports).toBe(1); }); });
    const exportCancelBtn = [...container.querySelectorAll("button")].find((b) => b.textContent === "取消")!;
    expect(exportCancelBtn).toBeTruthy();
    await act(async () => { exportCancelBtn.click(); await withTimeout(exportRun); });
    expect(hExport.port.calls().cancel).toBe(1);
    expect(hExport.controller.getView().dialog).toBeNull();
    expect(hExport.controller.getView().packBusy).toBe(false);
    expect(container.querySelector(".modal")).toBeNull();
    expect(container.textContent).toContain("已取消导出画板包");
    expect(hExport.port.logs()).toContainEqual(expect.objectContaining({ action: "export", result: "cancelled" }));
  });

  it("导入结局：冲突弹窗、更高版本阻塞提示、损坏/取消/槽位满与失败提示", async () => {
    const h = harness();
    h.port.queuePick("a.ugcpack");
    h.port.queueImport({ kind: "done", summary: { imported: 1, skipped: 1, conflicts: ["2026-12-12/t1"], message: "导入完成（部分跳过）" }, written: ["a.ugcboard.json"], writeError: null }, ["/root/画板/a.ugcboard.json"]);
    await h.controller.importPack();
    expect(h.boards.openImportedBoard).toHaveBeenCalledWith("/root/画板/a.ugcboard.json");
    expect(h.controller.getView().dialog).toMatchObject({ stage: "importDone", conflicts: ["2026-12-12/t1"] });
    expect(h.controller.getView().packBusy).toBe(false);

    const h2 = harness();
    h2.port.queuePick("a.ugcpack");
    h2.port.queueImport({ kind: "newer", message: "画板包由更新版本创建" });
    await h2.controller.importPack();
    expect(h2.port.messages()).toContain("画板包由更新版本创建");
    expect(h2.controller.getView().dialog).toBeNull();

    const h3 = harness();
    h3.port.queuePick("a.ugcpack");
    h3.port.queueImport({ kind: "corrupt", reason: "bad zip" });
    await h3.controller.importPack();
    expect(h3.controller.getView().notice).toContain("bad zip");

    const h4 = harness();
    h4.port.queuePick("a.ugcpack");
    h4.port.queueImport({ kind: "cancelled" });
    await h4.controller.importPack();
    expect(h4.controller.getView().notice).toBe("已取消导入；已移入的任务目录保留");

    const h5 = harness();
    h5.port.queuePick("a.ugcpack");
    h5.port.queueImport({ kind: "slotsFull", message: "画板位已满" });
    await h5.controller.importPack();
    expect(h5.controller.getView().notice).toBe("画板位已满");

    const h6 = harness();
    h6.port.queuePick("a.ugcpack");
    h6.port.queueImport({ kind: "commitFailed", error: "clash" });
    await h6.controller.importPack();
    expect(h6.controller.getView().dialog).toMatchObject({ stage: "importDone", message: "导入画板包失败：clash" });

    const h7 = harness();
    h7.port.queuePick("a.ugcpack");
    h7.port.queueImport({ kind: "failed", error: "err" });
    await h7.controller.importPack();
    expect(h7.controller.getView().notice).toBe("导入画板包失败：err");

    const h8 = harness();
    h8.port.queuePick(new Error("pick"));
    await h8.controller.importPack();
    expect(h8.controller.getView().notice).toBe("导入画板包失败：pick");

    const h9 = harness();
    h9.port.queuePick("a.ugcpack");
    h9.port.store.import = async () => { throw new Error("imp"); };
    await h9.controller.importPack();
    expect(h9.controller.getView().notice).toBe("导入画板包失败：imp");

    const h10 = harness();
    h10.port.queuePick(null);
    await h10.controller.importPack();
    expect(h10.controller.getView().notice).toBeNull();
    expect(h10.controller.getView().dialog).toBeNull();
  });

  it("画板位上限经端口查询并由槽位满文案短路失败", async () => {
    const h = harness({ slots: { used: 20, total: 20 } });
    h.port.queuePick("a.ugcpack");
    let refusal: string | null = null;
    h.port.store.import = async (_file, options) => {
      refusal = await options.slotsRefusal?.(1) ?? null;
      return { kind: "failed", error: refusal ?? "none" };
    };
    await h.controller.importPack();
    expect(refusal).toBeTruthy();
    expect(h.controller.getView().notice).toBe(refusal);
    expect(h.port.calls().slots).toBe(1);
  });

  it("规划阶段异常与导入打开失败、失败编排文本", async () => {
    const h = harness();
    h.port.fs.isFile = async () => true;
    h.port.fs.sha256 = async () => "s";
    const board = { ...h.board, nodes: [{ id: "x", type: "reference" as const, pos: [0, 0] as [number, number], size: [10, 10] as [number, number], extra: {}, path: "/ext/a.png", sha256: "old", display_name: "a.png" }] };
    h.boards.getBoard = () => board;
    h.port.fs.sha256 = async () => { throw new Error("hash fail"); };
    await h.controller.prepareExport("k1");
    const dialog = h.controller.getView().dialog;
    expect(dialog?.stage).toBe("confirmExport");
    if (dialog?.stage === "confirmExport") expect(dialog.plan.missing).toHaveLength(1);
    h.port.fs.isFile = async () => { throw new Error("fs fail"); };
    h.port.fs.sha256 = async () => { throw new Error("hash fail"); };
    const h2 = harness();
    h2.boards.getBoard = () => { throw new Error("board fail"); };
    await h2.controller.prepareExport("k1");
    expect(h2.controller.getView().notice).toBe("无法导出画板包：board fail");

    const h3 = harness();
    h3.port.queuePick("a.ugcpack");
    h3.port.queueImport({ kind: "done", summary: { imported: 1, skipped: 0, conflicts: [], message: "ok" }, written: ["a.ugcboard.json"], writeError: null }, ["/root/画板/a.ugcboard.json"]);
    h3.boards.openImportedBoard = vi.fn(async () => { throw new Error("open err"); });
    await h3.controller.importPack();
    expect(h3.controller.getView().dialog).toMatchObject({ stage: "importDone", notice: "画板已导入，但打开失败：open err。可从画板列表打开。" });
  });

  it("importOutcome 与 packImportOutcome 的文案和端口接线", async () => {
    expect(importOutcome({ kind: "newer", message: "v9" })).toEqual({ kind: "message", text: "v9" });
    expect(importOutcome({ kind: "corrupt", reason: "zip" })).toMatchObject({ kind: "toast" });
    expect(importOutcome({ kind: "cancelled" })).toMatchObject({ kind: "toast" });
    expect(importOutcome({ kind: "slotsFull", message: "full" })).toEqual({ kind: "toast", text: "full" });
    expect(importOutcome({ kind: "failed", error: "x" })).toMatchObject({ kind: "toast" });
    expect(importOutcome({ kind: "commitFailed", error: "x" })).toMatchObject({ kind: "dialog" });
    expect(importOutcome({ kind: "commitFailed", error: slotsRefusal({ used: 20, total: 20 }, 1)! })).toMatchObject({ kind: "toast" });
    expect(importOutcome({ kind: "done", summary: { imported: 1, skipped: 0, conflicts: [], message: "ok" }, written: [], writeError: null })).toEqual({ kind: "toast", text: "ok" });
    expect(importOutcome({ kind: "done", summary: { imported: 1, skipped: 0, conflicts: ["c"], message: "ok" }, written: [], writeError: "w" })).toMatchObject({ kind: "dialog" });

    const port = createFakeBoardPackPort({ userRoot: "/root", slots: { used: 1, total: 20 }, fs: { isFile: vi.fn(async () => true), sha256: vi.fn(async () => "s") } });
    port.queuePick("a.ugcpack");
    port.queueImport({ kind: "done", summary: { imported: 1, skipped: 0, conflicts: [], message: "ok" }, written: [], writeError: null });
    const boards: BoardPackBoards = { flushAll: async () => undefined, getBoard: () => null, boardFileName: () => null, openImportedBoard: vi.fn(async () => undefined) };
    const phases: string[] = [];
    expect(await packImportOutcome(port, boards, () => undefined, (p) => phases.push(p))).toEqual({ kind: "toast", text: "ok" });
    expect(phases).toEqual(["extract", "boards"]);
    expect(IMPORT_PHASES.check).toContain("检查");
  });

  it("菜单状态由切片控制器维护，选择动作后关闭", () => {
    const h = harness();
    h.controller.toggleMenu({ x: 1, y: 2 });
    expect(h.controller.getView()).toMatchObject({ menu: { x: 1, y: 2 }, modalOpen: true });
    h.controller.toggleMenu({ x: 3, y: 4 });
    expect(h.controller.getView().menu).toBeNull();
    const importSpy = vi.spyOn(h.controller, "importPack").mockResolvedValue(undefined);
    const exportSpy = vi.spyOn(h.controller, "prepareExport").mockResolvedValue(undefined);
    h.controller.toggleMenu({ x: 1, y: 2 });
    h.controller.pickMenu("importPack", null);
    expect(h.controller.getView().menu).toBeNull();
    expect(importSpy).toHaveBeenCalled();
    h.controller.pickMenu("exportPack", "k1");
    expect(exportSpy).toHaveBeenCalledWith("k1");
    h.controller.pickMenu("exportPack", null);
    expect(exportSpy).toHaveBeenCalledTimes(1);
  });

  it("BoardPackDialog 导出确认、进度取消与导入冲突清单", async () => {
    const baseConfirm: Extract<PackDialogState, { stage: "confirmExport" }> = {
      stage: "confirmExport",
      boardFile: "demo.ugcboard.json",
      plan: {
        board: newBoard("demo"),
        taskDirs: ["2026-12-12/t1"],
        files: [{ source: "/root/references/a.png", entry: "references/a.png" }],
        missing: [{ nodeId: "r1", path: "references/missing.png" }],
      },
      contents: { duplicates: {}, bytes: 1024, totalBytes: 2048 },
    };
    const onExport = vi.fn(), onCancel = vi.fn(), onClose = vi.fn();
    await act(async () => root.render(createElement(BoardPackDialog, { state: baseConfirm, progress: { done: 0, total: 0 }, onExport, onCancelProgress: onCancel, onClose })));
    expect(container.textContent).toContain("张图片缺失");
    await act(async () => container.querySelector("button.primary")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onExport).toHaveBeenCalledTimes(1);
    const videoMissing: Extract<PackDialogState, { stage: "confirmExport" }> = {
      ...baseConfirm,
      plan: { ...baseConfirm.plan, missing: [{ nodeId: "v1", path: "2026-12-12/t1/result.mp4" }] },
    };
    await act(async () => root.render(createElement(BoardPackDialog, { state: videoMissing, progress: { done: 0, total: 0 }, onExport, onCancelProgress: onCancel, onClose })));
    expect(container.textContent).toContain("个文件缺失");
    await act(async () => root.render(createElement(BoardPackDialog, {
      state: { stage: "progress", title: "正在导出", detail: "打包媒体文件" },
      progress: { done: 2 * 1024 * 1024, total: 4 * 1024 * 1024 },
      onExport, onCancelProgress: onCancel, onClose,
    })));
    expect(container.textContent).toContain("打包媒体文件");
    expect(container.textContent).toContain("2.0 MB / 4.0 MB");
    const cancelBtn = container.querySelector("button")!;
    await act(async () => cancelBtn.click());
    expect(onCancel).toHaveBeenCalledTimes(1);
    expect(cancelBtn.disabled).toBe(true);
    await act(async () => root.render(createElement(BoardPackDialog, {
      state: { stage: "importDone", message: "导入完成（部分跳过）", conflicts: ["2026-12-12/t1"], notice: "请核对版本" },
      progress: { done: 0, total: 0 }, onExport, onCancelProgress: onCancel, onClose,
    })));
    expect(container.textContent).toContain("请核对版本");
    expect(container.textContent).toContain("2026-12-12/t1");
    await act(async () => container.querySelector("button.primary")!.dispatchEvent(new MouseEvent("click", { bubbles: true })));
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("StrictMode 重挂载后控制器仍接收进度与视图状态", async () => {
    const h = harness();
    function Probe() { useBoardPack(); return null; }
    await act(async () => root.render(createElement(StrictMode, null, createElement(BoardPackProvider, {
      controller: h.controller,
      children: createElement(Probe),
    }))));
    await act(async () => { h.port.emitProgress({ done: 3, total: 7 }); });
    expect(h.controller.getView().progress).toEqual({ done: 3, total: 7 });
  });

  it("切片自包含顶栏菜单与弹窗浮层", async () => {
    const h = harness();
    const exportSpy = vi.spyOn(h.controller, "prepareExport").mockResolvedValue(undefined);
    await act(async () => root.render(createElement(BoardPackProvider, {
      controller: h.controller,
      children: createElement(BoardPackToolbarControl, { activeKey: "k1", exportDisabledReason: null }),
    })));
    const button = [...container.querySelectorAll("button")].find((b) => b.textContent?.includes("画板包"))!;
    await act(async () => button.click());
    const exportItem = [...container.querySelectorAll('[role="menuitem"]')].find((el) => el.textContent?.includes("导出画板包")) as HTMLElement;
    await act(async () => exportItem.click());
    expect(exportSpy).toHaveBeenCalledWith("k1");

    const h2 = harness();
    h2.port.queueFacts([]);
    await h2.controller.prepareExport("k1");
    await act(async () => root.render(createElement(BoardPackProvider, {
      controller: h2.controller,
      children: createElement(BoardPackOverlay),
    })));
    expect(container.textContent).toContain("导出画板包：a.ugcboard.json");
  });
});
