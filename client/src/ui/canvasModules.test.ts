// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { newBoard } from "../core/board";
import { PortError } from "../shell/port";
import { createFakePort } from "../shell/testing/fakePort";
import { altDragPending, altDragSettle, altDragStart } from "./altDrag";
import { archiveBlockedText, deleteBlockedText, deleteFailureState, isConflict, isMissing, isReadOnly, isSlotsFull, samePath, saveErrorFlags, saveErrorText } from "./boardSessions";
import { formatBytes, slotsRefusal } from "./boardText";
import { isImageFile } from "./canvasDrop";
import { imageNodeOf } from "./canvasPreview";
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
});
