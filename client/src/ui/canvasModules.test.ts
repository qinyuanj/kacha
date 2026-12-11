// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type ResultNode } from "../core/board";
import { TEST_VIDEO_MODEL_ID as VIDEO_MODEL_ID, tableWithTestVideoModels } from "../core/testing/videoCapabilities";

const TABLE_WITH_VIDEO = tableWithTestVideoModels();
import { PortError } from "../shell/port";
import { createFakePort } from "../shell/testing/fakePort";
import { altDragPending, altDragSettle, altDragStart } from "./altDrag";
import { archiveBlockedText, deleteBlockedText, deleteFailureState, isConflict, isMissing, isReadOnly, isSlotsFull, samePath, saveErrorFlags, saveErrorText } from "./boardSessions";
import { formatBytes, slotsRefusal } from "./boardText";
import { canvasBoardActions } from "./canvasBoardActions";
import { isImageFile } from "./canvasDrop";
import { imageNodeOf, nodePreviewRequest } from "./canvasPreview";
import { confirmTextOf, performMove } from "./dataRootMove";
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
    await performMove(port, { guard: () => ({ pending: 0, packBusy: false, moving: false }), prepare: async () => undefined, finish: vi.fn() }, (m) => msgs.push(m));
    expect(msgs.some((m) => m.includes("D:/new"))).toBe(true);
  });

  it("视频结果重定位旁路 inspectImage 且不弹图片选择器，nodePreviewRequest 构造视频审片元数据", async () => {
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
      poster: "2026-12-11/20261211T120000Z-vid00001/poster.jpg",
      video: { duration_sec: 5, resolution: "720P", has_poster: true },
      record: {
        model: VIDEO_MODEL_ID,
        prompt: "海鸥掠过海面",
        negative_prompt: "",
        size_spec: { tier: "1K", ratio: "16:9", width: null, height: null },
        submitted_at: "2026-12-11T12:00:00Z",
      },
    };
    const board: Board = { ...newBoard("v"), nodes: [videoNode], edges: [] };
    const foundPath = "/root/2026-12-11/20261211T120000Z-vid00001/result.mp4";
    const port = createFakePort({
      userRoot: "/root",
      files: { [foundPath]: new Uint8Array([0, 0, 0, 24, 102, 116, 121, 112]) },
    });
    const apply = vi.fn(() => ({ board, step: null }));
    const toast = vi.fn();
    const actions = canvasBoardActions({
      table: TABLE_WITH_VIDEO,
      boardFile: "b.ugcboard.json",
      userRoot: "/root",
      discovery: { source: "live", ids: [VIDEO_MODEL_ID], fetchedAt: "0" },
      concurrency: 2,
      apply,
      boardRef: { current: board },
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

    actions.relocate("v1", "pick");
    await new Promise((r) => setTimeout(r, 20));
    expect(port.calls.pickImages).toEqual([]);
    expect(port.calls.inspectImage).toEqual([]);
    expect(apply).toHaveBeenCalledWith(expect.objectContaining({
      kind: "relocate",
      nodeId: "v1",
      path: "2026-12-11/20261211T120000Z-vid00001/result.mp4",
      picked: false,
    }));

    const previewReq = nodePreviewRequest(board, TABLE_WITH_VIDEO, "/root", "v1");
    expect(previewReq?.mediaType).toBe("video");
    expect(previewReq?.posterPath).toBe("/root/2026-12-11/20261211T120000Z-vid00001/poster.jpg");
    expect(previewReq?.videoMeta).toMatchObject({ durationSec: 5, resolution: "720P", prompt: "海鸥掠过海面" });
  });
});
