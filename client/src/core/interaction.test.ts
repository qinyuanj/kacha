// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type ReferenceNode, type ResultNode, type TaskNode } from "./board";
import { readOnlyMenu } from "./archive";
import { BUILTIN_TABLE } from "./capabilities";
import { dispatchClipboardPaste } from "./clipboardDispatch";
import { clampMenuPosition, menuItems, selectionForMenu } from "./contextMenu";
import { moveBlockedReason, moveMessageOf, remapPath, remapUiState } from "./dataRoot";
import { dragCreateItems } from "./dragCreate";
import { canConnect, nodeImages } from "./graph";
import { edgeHoverInfo, referenceHoverInfo, resultHoverInfo, taskHoverInfo, textHoverInfo } from "./hoverInfo";
import { blocksFileDrag, blocksKey, copyTarget, isNodeMarker, markerPaste, nodeMarker } from "./pageInput";
import { connectablePorts } from "./ports";
import { TEST_VIDEO_MODEL_ID as VIDEO_MODEL_ID, tableWithTestVideoModels } from "./testing/videoCapabilities";

const TABLE_WITH_VIDEO = tableWithTestVideoModels();
import { applyMirroredTheme, applyTheme, mirrorTheme, parseThemeChoice, readMirroredTheme } from "./theme";
import { canCheck, canInstall, emptySnapshot, nextCheckDelay, progressText, updateText } from "./update";
import { autoInstallText, autoInstallView, autoStep, createAutoInstall, idleBlocker, INITIAL_AUTO_STATE } from "./updateAutoInstall";
import { createUpdatePreparation } from "./updatePreparation";
import { createUpdateScheduler } from "./updateScheduler";

describe("交互、菜单、剪贴板、悬浮提示、主题与自动更新契约", () => {
  it("contextMenu / pageInput / clipboardDispatch / hoverInfo", () => {
    const b: Board = {
      ...newBoard("交互"),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "hi" },
        { id: "r1", type: "reference", pos: [0, 0], size: [200, 100], extra: {}, path: "a.png", sha256: "s", display_name: "a.png" },
      ],
      edges: [],
    };
    expect(menuItems({ kind: "pane" }, { board: b, table: BUILTIN_TABLE, selected: new Set(), locked: new Set(), expanded: new Set(), undoLabel: null, redoLabel: null }).length).toBeGreaterThan(0);
    expect(selectionForMenu(new Set(["r1"]), "p1").has("p1")).toBe(true);
    expect(clampMenuPosition({ x: 999, y: 999 }, { width: 200, height: 200 }, { width: 800, height: 600 }).x).toBeLessThan(800);

    expect(copyTarget(b, ["r1"]).mode).toBe("image");
    expect(isNodeMarker(nodeMarker(2))).toBe(true);
    expect(markerPaste({ board: true, readOnly: false, modal: false, textFocus: false, hasNodeClip: true, at: [0, 0] }).kind).toBe("pasteNodes");
    expect(blocksKey({ key: "ArrowDown", ctrlKey: false, metaKey: false, altKey: false, editable: false })).toBe(true);
    expect(blocksFileDrag({ types: ["Files"] })).toBe(true);
    expect(dispatchClipboardPaste({ kind: "images", text: null, images: [new File([], "a.png")], reason: null, readFailureCount: 0 }, { board: true, readOnly: false, modal: false, textFocus: false, hasNodeClip: false, at: [0, 0] }).kind).toBe("importImages");
    expect(dispatchClipboardPaste({ kind: "images", text: null, images: [new File([], "a.png")], reason: null, readFailureCount: 0 }, { board: true, readOnly: true, modal: false, textFocus: false, hasNodeClip: false, at: [0, 0] }).kind).toBe("refuse");

    expect(textHoverInfo("说明")[0].text).toBe("说明");
    expect(referenceHoverInfo({ node: b.nodes[1] as ReferenceNode, image: null, missing: true, warnings: [] })).toBeTruthy();
    expect(resultHoverInfo({ node: { id: "x", type: "result", pos: [0, 0], size: [100, 100], extra: {}, task_id: "t", file: "a.png", path: "a.png", layer_count: 0, record: { model: "m", prompt: "p", negative_prompt: "", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, submitted_at: "2026-01-01T00:00:00Z" } }, modelName: "m", image: undefined, missing: false })).toBeTruthy();
    expect(taskHoverInfo({ modelName: "m", sizeSpec: { tier: "1K", ratio: "1:1", width: null, height: null }, reasons: [], warnings: [], status: null })).toBeTruthy();
    expect(edgeHoverInfo({ from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} })).toBeTruthy();
  });

  it("theme / dataRoot", () => {
    expect(parseThemeChoice("dark")).toBe("dark");
    expect(parseThemeChoice("system")).toBe("light");
    const store = new Map<string, string>();
    const storage = { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => { store.set(k, v); } };
    mirrorTheme(storage, "dark");
    expect(readMirroredTheme(storage)).toBe("dark");
    applyMirroredTheme(document.documentElement, storage);
    expect(document.documentElement.dataset.theme).toBe("dark");
    applyTheme(document.documentElement, "light");
    expect(document.documentElement.dataset.theme).toBe("light");

    expect(moveBlockedReason({ pending: 1, packBusy: false, moving: false })).toBeTruthy();
    expect(remapPath("C:/old/a.png", "C:/old", "D:/new").replace(/\\/g, "/")).toBe("D:/new/a.png");
    expect(remapUiState({ open_boards: ["C:/old/b.ugcboard.json"], active_board: "C:/old/b.ugcboard.json" }, "C:/old", "D:/new").active_board?.replace(/\\/g, "/")).toBe("D:/new/b.ugcboard.json");
    expect(moveMessageOf({ kind: "cancelled" })).toContain("取消");
  });

  it("update / updateAutoInstall / updatePreparation / updateScheduler", async () => {
    const ready = { ...emptySnapshot(), current: "1.8.6", phase: "ready" as const, version: "1.9.0", verified: true, installable: true };
    expect(canCheck(emptySnapshot())).toBe(true);
    expect(canInstall(ready)).toBe(true);
    expect(updateText(ready)).toContain("1.9.0");
    expect(progressText({ ...ready, phase: "downloading", downloaded: 50, total: 100 })).toContain("50%");
    expect(nextCheckDelay(emptySnapshot(), 1000, true)).toBeGreaterThan(0);

    expect(idleBlocker({ boardsReady: true, settingsLoaded: true, pendingTasks: 1, unsavedChanges: false })).toBeTruthy();
    const step = autoStep(INITIAL_AUTO_STATE, { snapshot: ready, loaded: true, boardsReady: true, settingsLoaded: true, pendingTasks: 0, unsavedChanges: false }, 1000);
    expect(step.install).toBe(true);
    expect(autoInstallText(autoInstallView(step.state, 1000), ready)).toContain("1.9.0");
    const auto = createAutoInstall({ install: vi.fn(async () => ({ ok: true as const })), now: () => 0, changed: vi.fn() });
    auto.defer();
    expect(auto.view().deferred).toBe(true);

    const prep = createUpdatePreparation({
      queue: { pending: () => 0, setSubmissionGuard: vi.fn() },
      saveBoards: async () => undefined,
      saveUi: async () => undefined,
      unsavedChanges: () => false,
    });
    expect((await prep.prepare()).ok).toBe(true);

    const sched = createUpdateScheduler({ check: vi.fn(), snapshot: () => emptySnapshot(), schedule: () => () => undefined, now: () => 0 });
    const stop = sched.start();
    stop();
  });

  it("视频结果节点边界：拒绝作为图片来源连线/拖线、屏蔽图片动作、旁路 nodeImages、保留审片动作与悬浮元信息", () => {
    const task: TaskNode = {
      id: "t1",
      type: "task",
      pos: [0, 0],
      size: [260, 200],
      extra: {},
      model: VIDEO_MODEL_ID,
      size_spec: { tier: "1K", ratio: "16:9", width: null, height: null },
      image_ports: 0,
      layer_decomposition: false,
      transparent_background: false,
      last_submitted: null,
    };
    const editTask: TaskNode = {
      ...task,
      id: "t2",
      model: BUILTIN_TABLE.models[0].model_id,
    };
    const videoResult: ResultNode = {
      id: "v1",
      type: "result",
      pos: [320, 0],
      size: [220, 160],
      extra: {},
      task_id: "20261211T120000Z-vid00001",
      file: "result.mp4",
      path: "2026-12-11/20261211T120000Z-vid00001/result.mp4",
      layer_count: 0,
      media_type: "video",
      poster: "2026-12-11/20261211T120000Z-vid00001/poster.jpg",
      video: { duration_sec: 5, resolution: "720P", has_poster: true },
      record: {
        model: VIDEO_MODEL_ID,
        prompt: "一只橘猫跳上木桌",
        negative_prompt: "",
        size_spec: { tier: "1K", ratio: "16:9", width: null, height: null },
        submitted_at: "2026-12-11T12:00:00Z",
      },
    };
    const board: Board = {
      ...newBoard("视频边界"),
      nodes: [task, editTask, videoResult],
      edges: [{ from: ["t1", "out"], to: ["v1", "in"], source_layer: null, region: null, system: true, extra: {} }],
    };

    // nodeImages 旁路视频节点，不把 .mp4 送进 inspectImage
    expect(nodeImages(videoResult, "C:/data")).toEqual([]);

    // 拒绝任何连线（含多参考图片端口、关键帧端口、提示词端口）与拖线建节点
    expect(canConnect(board, TABLE_WITH_VIDEO, { source: "v1", sourceHandle: "out", target: "t2", targetHandle: "image:0" })).toMatchObject({ ok: false });
    expect(canConnect(board, TABLE_WITH_VIDEO, { source: "v1", sourceHandle: "out", target: "t1", targetHandle: "first_frame" })).toMatchObject({ ok: false });
    expect(canConnect(board, TABLE_WITH_VIDEO, { source: "v1", sourceHandle: "out", target: "t2", targetHandle: "positive" })).toMatchObject({ ok: false });
    expect(connectablePorts(board, { nodeId: "t2", handleId: "image:0", type: "target" }, (c) => canConnect(board, TABLE_WITH_VIDEO, c).ok).has("v1|out")).toBe(false);
    expect(connectablePorts(board, { nodeId: "t1", handleId: "first_frame", type: "target" }, (c) => canConnect(board, TABLE_WITH_VIDEO, c).ok).has("v1|out")).toBe(false);
    expect(dragCreateItems(board, { nodeId: "v1", handleId: "out", type: "source" })).toEqual([]);

    // Ctrl+C 不把视频结果交给 copyImage
    expect(copyTarget(board, ["v1"])).toEqual({ mode: "nodes" });

    // 单选右键菜单：无 copy/continueEditing/addAsReference，有 generateVariant/preview/saveAs/openTaskDir/relocate/delete
    const single = menuItems({ kind: "node", nodeId: "v1" }, {
      board, table: TABLE_WITH_VIDEO, selected: new Set(["v1"]), locked: new Set(), expanded: new Set(), undoLabel: null, redoLabel: null,
    });
    const singleActions = single.map((m) => m.action);
    expect(singleActions).toEqual(["generateVariant", "preview", "saveAs", "openTaskDir", "relocate", "delete"]);
    expect(single.find((m) => m.action === "preview")?.label).toBe("播放预览");

    // 归档只读菜单仍保留 preview/saveAs/openTaskDir
    expect(readOnlyMenu(single).map((m) => m.action)).toEqual(["preview", "saveAs", "openTaskDir"]);

    // 多选视频结果 + 任务：不出现 continueEditing 或 addAsReference
    const multi = menuItems({ kind: "node", nodeId: "v1" }, {
      board, table: TABLE_WITH_VIDEO, selected: new Set(["v1", "t2"]), locked: new Set(), expanded: new Set(), undoLabel: null, redoLabel: null,
    });
    expect(multi.map((m) => m.action)).not.toContain("continueEditing");
    expect(multi.map((m) => m.action)).not.toContain("addAsReference");

    // 悬浮信息展示视频时长/分辨率与视频缺失提示
    const hoverOk = resultHoverInfo({ node: videoResult, modelName: "HappyWan", image: undefined, missing: false });
    expect(hoverOk.some((l) => l.label === "时长" && l.text === "5s")).toBe(true);
    expect(hoverOk.some((l) => l.label === "分辨率" && l.text === "720P")).toBe(true);
    expect(hoverOk.some((l) => l.label === "尺寸")).toBe(false);
    const hoverMissing = resultHoverInfo({ node: videoResult, modelName: "HappyWan", image: undefined, missing: true });
    expect(hoverMissing[0].text).toContain("视频缺失");
  });
});
