// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type ResultNode } from "../core/board";
import { TEST_VIDEO_MODEL_ID as VIDEO_MODEL_ID, tableWithTestVideoModels } from "../core/testing/videoCapabilities";

const TABLE_WITH_VIDEO = tableWithTestVideoModels();
import { editBoard } from "../core/edit";
import { PortError } from "../shell/port";
import { createFakePort } from "../shell/testing/fakePort";
import { altDragPending, altDragSettle, altDragStart } from "./altDrag";
import { archiveBlockedText, deleteBlockedText, deleteFailureState, isConflict, isMissing, isReadOnly, isSlotsFull, samePath, saveErrorFlags, saveErrorText } from "./boardSessions";
import { SAVE_TEXT, slotsRefusal } from "./boardText";
import { formatBytes } from "../core/formatBytes";
import { canvasBoardActions } from "./canvasBoardActions";
import { isImageFile } from "./canvasDrop";
import { saveNodeAsOf } from "./canvasFrame";
import { allRegionTargetsOf, imageNodeOf, nodePreviewRequest, regionEditRequest } from "./canvasPreview";
import { confirmTextOf, createDataRootActions, performMove } from "./dataRootMove";
import { createImageInfoCache } from "./imageInfoCache";

describe("画布与会话辅助模块契约", () => {
  it("boardSessions 冲突/丢失/只读判定与错误文案", () => {
    const conflict = new PortError({ kind: "conflict", code: "c", message: "clash", status: 409 });
    const missing = new PortError({ kind: "missing", code: "m", message: "gone", status: 0 });
    const full = new PortError({ kind: "slotsFull", code: "s", message: "full", status: 0 });
    expect(isConflict(conflict)).toBe(true);
    expect(isMissing(missing)).toBe(true);
    expect(isSlotsFull(full)).toBe(true);
    expect(isReadOnly("/root", "/root/画板/归档/a.ugcboard.json")).toBe(true);
    expect(samePath("C:\\A\\b", "c:/a/B")).toBe(true);
    expect(saveErrorText("/a", "err", true)).toContain("未能保存");
    expect(saveErrorFlags(missing)).toEqual({ conflicted: true, missing: true });
    expect(deleteBlockedText({ missing: true, conflicted: false, saveError: "e" })).toContain("未删除");
    expect(archiveBlockedText({ missing: false, conflicted: true, saveError: "e" })).toContain("重新载入");
    expect(deleteFailureState(missing).missing).toBe(true);
    expect(deleteFailureState(conflict).conflicted).toBe(true);
  });

  it("altDrag / boardText / canvasDrop / canvasPreview / imageInfoCache / dataRootMove", async () => {
    const p1 = { id: "p1", type: "prompt" as const, pos: [10, 20] as [number, number], size: [200, 100] as [number, number], extra: {}, text: "hi" };
    const b = { ...newBoard("t"), nodes: [p1] };
    const start = altDragStart(true, ["p1"], b, 1);
    expect(start.change?.kind).toBe("duplicate");
    const pending = altDragPending(b, start.originals, { board: { ...b, nodes: [p1, { ...p1, id: "p2" }] }, step: { label: "复制" } });
    expect(altDragSettle(pending, 1)?.pairs).toEqual([["p1", "p2"]]);

    expect(formatBytes(2048)).toBe("2.0 KiB");
    expect(slotsRefusal({ used: 20, total: 20 }, 1)).toBeTruthy();
    expect(isImageFile(new File([], "a.png", { type: "image/png" }))).toBe(true);
    expect(isImageFile(new File([], "a.txt", { type: "text/plain" }))).toBe(false);
    expect(imageNodeOf(b, "p1")).toBeUndefined();

    const cache = createImageInfoCache(2);
    const info = { sha256: "s", bytes: 1, width: 10, height: 10, format: "png", has_alpha: false };
    cache.prime("a", info);
    cache.prime("b", info);
    cache.prime("c", info);
    expect(cache.known("a")).toBeUndefined();
    expect(cache.known("c")).toEqual(info);

    expect(confirmTextOf("D:/new")).toContain("D:/new");
    const port = createFakePort({ pickTargets: ["D:/new"], moveFiles: 3 });
    const msgs: string[] = [];
    const rebase = vi.fn(async () => undefined);
    await performMove(port, { guard: () => ({ pending: 0, packBusy: false, moving: false }), prepare: async () => undefined, finish: vi.fn(), rebaseUiState: rebase }, (m) => msgs.push(m));
    expect(msgs.some((m) => m.includes("D:/new"))).toBe(true);
    expect(rebase).toHaveBeenCalledWith("/~", "D:/new");
  });

  it("dataRootMove 组装准备、守卫、失败释放与迁移收尾", async () => {
    const movingRef = { current: false };
    let unsaved = false;
    const setSubmissionGuard = vi.fn();
    const toast = vi.fn();
    const reload = vi.fn();
    const rebase = vi.fn(async () => undefined);
    const actions = createDataRootActions({
      movingRef,
      flushAll: async () => undefined,
      hasUnsavedChanges: () => unsaved,
      pendingCount: () => 2,
      packBusy: true,
      setSubmissionGuard,
      toast,
      reload,
      rebaseUiState: rebase,
    });

    expect(actions.guard()).toEqual({ pending: 2, packBusy: true, moving: false });
    await actions.prepare();
    expect(actions.guard()).toEqual({ pending: 2, packBusy: true, moving: true });
    const guard = setSubmissionGuard.mock.calls.at(-1)![0] as () => void;
    guard();
    expect(toast).toHaveBeenCalledWith("正在迁移数据位置，请等它结束");
    actions.finish(false);
    expect(movingRef.current).toBe(false);
    expect(setSubmissionGuard).toHaveBeenLastCalledWith(null);
    expect(reload).not.toHaveBeenCalled();

    await actions.prepare();
    actions.finish(true);
    expect(reload).toHaveBeenCalledTimes(1);

    unsaved = true;
    await expect(actions.prepare()).rejects.toThrow("仍有未保存的画板改动");
    expect(movingRef.current).toBe(false);
    expect(setSubmissionGuard).toHaveBeenLastCalledWith(null);

    await actions.rebaseUiState("/old", "/new");
    expect(rebase).toHaveBeenCalledWith("/old", "/new");
  });

  it("视频结果重定位支持按身份找回与选本机视频文件，恢复后可预览和另存且不调用 inspectImage", async () => {
    const videoNode: ResultNode = {
      id: "v1",
      type: "result",
      pos: [0, 0],
      size: [240, 160],
      extra: {},
      task_id: "20261211T120000Z-vid00001",
      file: "result.mp4",
      path: "old/result.mp4",
      layer_count: 0,
      media_type: "video",
      video: { duration_sec: 5, resolution: "720P", has_poster: true },
      record: {
        model: VIDEO_MODEL_ID,
        prompt: "海鸥掠过海面",
        negative_prompt: "",
        size_spec: { tier: "1K", ratio: "16:9", width: null, height: null },
        submitted_at: "2026-12-11T12:00:00Z",
      },
    };
    const boardRef = { current: { ...newBoard("v"), nodes: [videoNode], edges: [] } as Board };
    const foundPath = "/root/2026-12-11/20261211T120000Z-vid00001/result.mp4";
    const foundPoster = "/root/2026-12-11/20261211T120000Z-vid00001/poster.jpg";
    const pickedRel = "导入参考图/abc123.mp4";
    const pickedAbs = `/root/${pickedRel}`;
    const mp4Bytes = new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]);
    const port = createFakePort({
      userRoot: "/root",
      files: {
        [foundPath]: mp4Bytes,
        [foundPoster]: new Uint8Array([0xff, 0xd8, 0xff]),
        [pickedAbs]: mp4Bytes,
      },
      pickVideos: [
        { path: pickedRel, name: "manual.mp4", sha256: "abc123" },
        null,
        { path: "导入参考图/unreadable.mp4", name: "unreadable.mp4", sha256: "bad" },
      ],
    });
    const applySpy = vi.fn((change) => {
      const res = editBoard(boardRef.current, change, {
        table: TABLE_WITH_VIDEO,
        discovery: { source: "live", ids: [VIDEO_MODEL_ID], fetchedAt: "0" },
        locked: new Set(),
        imageSize: () => undefined,
        newId: () => "new-id",
      });
      boardRef.current = res.board;
      return res;
    });
    const toast = vi.fn();
    const actions = canvasBoardActions({
      table: TABLE_WITH_VIDEO,
      boardFile: "b.ugcboard.json",
      userRoot: "/root",
      discovery: { source: "live", ids: [VIDEO_MODEL_ID], fetchedAt: "0" },
      apply: applySpy,
      boardRef,
      selectedRef: { current: new Set() },
      lockedRef: { current: new Set() },
      focusPromptRef: { current: null },
      requestPromptFocus: vi.fn(),
      setPromptDrafts: vi.fn(),
      setExpandOverrides: vi.fn(),
      showPreview: vi.fn(),
      primeImageInfo: vi.fn(),
      onRegenerate: vi.fn(),
      toast,
      performRef: { current: vi.fn() },
      port,
    });

    // 1. 按身份搜索找回任务目录内的视频与同目录 poster.jpg
    actions.relocate("v1", "search");
    await new Promise((r) => setTimeout(r, 20));
    expect(port.calls.pickImages).toEqual([]);
    expect(port.calls.inspectImage).toEqual([]);
    expect(applySpy).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: "relocate",
      nodeId: "v1",
      path: "2026-12-11/20261211T120000Z-vid00001/result.mp4",
      poster: "2026-12-11/20261211T120000Z-vid00001/poster.jpg",
      picked: false,
    }));
    const searchPreview = nodePreviewRequest(boardRef.current, TABLE_WITH_VIDEO, "/root", "v1");
    expect(searchPreview?.mediaType).toBe("video");
    expect(searchPreview?.absPath).toBe(foundPath);
    expect(searchPreview?.posterPath).toBe(foundPoster);
    expect(searchPreview?.videoMeta).toMatchObject({ durationSec: 5, resolution: "720P", prompt: "海鸥掠过海面" });

    // 2. 手动选择本机视频文件重定位（调用 port.media.pickVideo，不调用 pickImages/inspectImage）
    actions.relocate("v1", "pick");
    await new Promise((r) => setTimeout(r, 20));
    expect(port.calls.pickImages).toEqual([]);
    expect(port.calls.inspectImage).toEqual([]);
    expect(port.calls.pickVideo).toHaveLength(1);
    expect(applySpy).toHaveBeenLastCalledWith(expect.objectContaining({
      kind: "relocate",
      nodeId: "v1",
      path: pickedRel,
      sha256: "abc123",
      picked: true,
    }));
    // 恢复后预览请求指向新路径，且另存为走视频路径并给出视频文案
    const pickedPreview = nodePreviewRequest(boardRef.current, TABLE_WITH_VIDEO, "/root", "v1");
    expect(pickedPreview?.absPath).toBe(pickedAbs);
    await saveNodeAsOf("v1", { board: boardRef.current, userRoot: "/root", toast, save: (p) => port.media.saveCopyAs(p) });
    expect(port.calls.saveCopyAs).toEqual([pickedAbs]);
    expect(toast).toHaveBeenLastCalledWith(SAVE_TEXT.videoStarted);

    // 3. 选文件取消静默，不可读时 toast 报错
    const prevApplyCount = applySpy.mock.calls.length;
    actions.relocate("v1", "pick");
    await new Promise((r) => setTimeout(r, 20));
    expect(applySpy).toHaveBeenCalledTimes(prevApplyCount);

    actions.relocate("v1", "pick");
    await new Promise((r) => setTimeout(r, 20));
    expect(applySpy).toHaveBeenCalledTimes(prevApplyCount);
    expect(toast.mock.calls.at(-1)?.[0]).toContain("无法读取 unreadable.mp4");
  });

  it("canvasPreview 与 canvasBoardActions：区域编辑、继续编辑、草稿聚焦与图片重定位契约", async () => {
    const port = createFakePort();
    const refPath = "references/ref.png";
    const refAbs = "/root/references/ref.png";
    const imgInfo = { sha256: "sha-ref", bytes: 100, width: 512, height: 512, format: "png", has_alpha: false };
    port.files.inspectImage = async () => imgInfo;
    port.media.pickImages = async () => [new File(["x"], "picked.png", { type: "image/png" })];
    port.media.uploadReference = async () => ({ path: "references/picked.png", sha256: "sha-ref" });

    const imgModel = TABLE_WITH_VIDEO.models.find((m) => m.model_id === "doubao-seedream-5-0-pro-260628")!.model_id;
    let current: Board = {
      ...newBoard("区域与动作"),
      nodes: [
        { id: "r1", type: "reference", pos: [0, 0], size: [120, 120], extra: {}, path: refPath, sha256: "sha-ref", display_name: "ref.png" },
        { id: "p1", type: "prompt", pos: [0, 180], size: [120, 80], extra: {}, text: "hello" },
        { id: "t1", type: "task", pos: [260, 0], size: [220, 200], extra: {}, model: imgModel, size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: 1, layer_decomposition: false, transparent_background: false, count: 1, last_submitted: null },
        { id: "t_vid", type: "task", pos: [260, 260], size: [220, 200], extra: {}, model: VIDEO_MODEL_ID, size_spec: { tier: "720P", ratio: "16:9", width: null, height: null }, image_ports: 1, layer_decomposition: false, transparent_background: false, count: 1, last_submitted: null },
        {
          id: "res1", type: "result", pos: [540, 0], size: [140, 140], extra: {},
          task_id: "task-img-1", file: "out.png", path: "2026-12-12/task-img-1/out.png", layer_count: 0,
          record: { model: imgModel, prompt: "p", negative_prompt: "", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, submitted_at: "2026-12-12T00:00:00Z", layers: [] },
        },
      ],
      edges: [
        { from: ["r1", "out"], to: ["t1", "image:1"], source_layer: null, region: { rects: [[0.1, 0.2, 0.3, 0.4]], render: "highlight_overlay" }, system: false, extra: {} },
        { from: ["r1", "out"], to: ["t_vid", "image:1"], source_layer: null, region: null, system: false, extra: {} },
        { from: ["t1", "out"], to: ["res1", "in"], source_layer: null, region: null, system: true, extra: {} },
      ],
    };

    // canvasPreview: allRegionTargetsOf 返回全量下游目标并区分 editable / unsupported；regionEditRequest 区分 preview / refuse
    const targets = allRegionTargetsOf(current, TABLE_WITH_VIDEO, "r1");
    expect(targets).toHaveLength(2);
    expect(targets[0].status).toBe("editable");
    expect(targets[0].rects).toEqual([[0.1, 0.2, 0.3, 0.4]]);
    expect(targets[1].status).toBe("unsupported");
    const previewReq = regionEditRequest(current, TABLE_WITH_VIDEO, "/root", "t1", { from: ["r1", "out"], to: ["t1", "image:1"] });
    expect(previewReq.kind).toBe("preview");
    expect(regionEditRequest(current, TABLE_WITH_VIDEO, "/root", "t_vid", { from: ["r1", "out"], to: ["t_vid", "image:1"] }).kind).toBe("refuse");

    // canvasBoardActions: editRegion / continueEditing / setPromptDraft / relocate(image search & pick)
    const boardRef = { current };
    const selectedRef = { current: new Set<string>(["res1"]) };
    const lockedRef = { current: new Set<string>() };
    let drafts: ReadonlyMap<string, string> = new Map();
    const focusPromptRef = { current: null as string | null };
    const toast = vi.fn();
    const showPreview = vi.fn();
    const onRegenerate = vi.fn();
    const primeImageInfo = vi.fn();
    let seq = 0;
    const apply = vi.fn((change) => {
      const res = editBoard(boardRef.current, change, {
        table: TABLE_WITH_VIDEO,
        discovery: { source: "live", ids: [imgModel, VIDEO_MODEL_ID], fetchedAt: "0" },
        locked: lockedRef.current,
        imageSize: () => [512, 512],
        newId: () => `n${++seq}`,
      });
      boardRef.current = res.board;
      return res;
    });
    const actions = canvasBoardActions({
      port, table: TABLE_WITH_VIDEO, discovery: { source: "live", ids: [imgModel, VIDEO_MODEL_ID], fetchedAt: "0" },
      userRoot: "/root", boardFile: "a.ugcboard.json",
      boardRef, selectedRef, lockedRef, focusPromptRef,
      requestPromptFocus: (id) => { focusPromptRef.current = id; },
      setPromptDrafts: (next) => { drafts = typeof next === "function" ? next(drafts) : next; },
      setExpandOverrides: vi.fn(),
      performRef: { current: vi.fn() }, apply, toast, showPreview, onRegenerate, primeImageInfo,
    });

    // editRegion: 正常弹窗、锁定拒绝、模型不支持拒绝
    actions.editRegion("t1", { from: ["r1", "out"], to: ["t1", "image:1"] });
    expect(showPreview).toHaveBeenCalledTimes(1);
    lockedRef.current = new Set(["t1"]);
    actions.editRegion("t1", { from: ["r1", "out"], to: ["t1", "image:1"] });
    expect(toast).toHaveBeenLastCalledWith(expect.stringContaining("执行中"));
    lockedRef.current = new Set();
    actions.editRegion("t_vid", { from: ["r1", "out"], to: ["t_vid", "image:1"] });
    expect(toast).toHaveBeenLastCalledWith(expect.stringContaining("区域"));

    // setPromptDraft 与 continueEditing + takePromptFocus
    actions.setPromptDraft("p1", "edited");
    expect(drafts.get("p1")).toBe("edited");
    actions.setPromptDraft("p1", null);
    expect(drafts.has("p1")).toBe(false);
    actions.continueEditing("res1");
    expect(focusPromptRef.current).toBeTruthy();
    expect(actions.takePromptFocus(focusPromptRef.current!)).toBe(true);
    expect(actions.takePromptFocus("other")).toBe(false);

    // relocate: 图片按身份查找（先找不到提示缺图文案，再找到并更新）+ 选文件上传重定位
    port.core.relocateFs.listDir = async () => [];
    actions.relocate("r1", "search");
    await new Promise((r) => setTimeout(r, 20));
    expect(toast.mock.calls.at(-1)?.[0]).toContain("ref.png");

    port.core.relocateFs.listDir = async (dir) => {
      if (dir === "/root") return [{ name: "references", is_dir: true }];
      if (dir === "/root/references") return [{ name: "ref.png", is_dir: false }];
      return [];
    };
    port.core.relocateFs.sha256 = async () => "sha-ref";
    actions.relocate("r1", "search");
    await new Promise((r) => setTimeout(r, 20));
    expect(primeImageInfo).toHaveBeenCalledWith(refAbs, imgInfo);
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ kind: "relocate", nodeId: "r1", picked: false }));

    actions.relocate("r1", "pick");
    await new Promise((r) => setTimeout(r, 20));
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({ kind: "relocate", nodeId: "r1", path: "references/picked.png", picked: true }));
  });
});
