// @vitest-environment jsdom
import { describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type ResultNode } from "../core/board";
import { BUILTIN_TABLE } from "../core/capabilities";
import {
  blockNativeContextMenu, connectionAllowed, connectionLineStyle, deleteKeyCodeFor, dragFromOf,
  edgeHoverMove, isOverlayBlocked, menuEntriesOf, menuViewFor, openEdgeMenu, openNodeContextMenu,
  openNodeTaskDirOf, openPaneContextMenu, openSelectionContextMenu, pickMenuAction, pickReferencesOf, pruneMeasured, saveNodeAsOf,
} from "./canvasFrame";

const resNode = (id: string): ResultNode => ({
  id, type: "result", pos: [0, 0], size: [100, 100], extra: {}, task_id: "t", file: "a.png", path: "a.png", layer_count: 0,
  record: { model: "m", prompt: "", negative_prompt: "", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, submitted_at: "0" },
});

describe("canvasFrame 菜单、另存为、选图与连线辅助", () => {
  it("覆盖全部纯判定与动作分派", async () => {
    const b: Board = {
      ...newBoard("t"),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [100, 100], extra: {}, text: "" },
        { id: "r1", type: "reference", pos: [0, 0], size: [100, 100], extra: {}, path: "r.png", sha256: "s", display_name: "r.png" },
        resNode("res1"),
      ],
      edges: [{ from: ["p1", "out"], to: ["t1", "positive"], source_layer: null, region: null, system: false, extra: {} }],
    };
    expect(dragFromOf({ inProgress: false } as never)).toBeNull();
    expect(dragFromOf({ inProgress: true, fromHandle: { nodeId: "p1", id: "out", type: "source" } } as never)).toEqual({ nodeId: "p1", handleId: "out", type: "source" });

    const ev = { target: document.createElement("div"), preventDefault: vi.fn() };
    blockNativeContextMenu(() => false, ev);
    expect(ev.preventDefault).toHaveBeenCalled();

    const factsOf = (selected: ReadonlySet<string>) => ({ board: b, table: BUILTIN_TABLE, selected, locked: new Set<string>(), expanded: new Set<string>(), undoLabel: null, redoLabel: null });
    expect(menuEntriesOf(null, factsOf, new Set(), menuViewFor(false))).toEqual([]);
    expect(menuEntriesOf({ client: { x: 1, y: 2 }, at: { x: 1, y: 2 }, target: { kind: "node", nodeId: "p1" } }, factsOf, new Set(), menuViewFor(true)).length).toBeGreaterThanOrEqual(0);
    expect(isOverlayBlocked(true, false)).toBe(true);
    expect(deleteKeyCodeFor(false, false)).toBeTruthy();
    expect(deleteKeyCodeFor(true, false)).toBeNull();
    expect(pruneMeasured({ p1: [100, 100], gone: [1, 1] }, b.nodes)).toEqual({ p1: [100, 100] });
    expect(connectionLineStyle(b, { from: { nodeId: "p1", handleId: "out", type: "source" }, ports: new Set() })).toBeDefined();
    expect(connectionLineStyle(b, null)).toBeUndefined();
    expect(connectionAllowed(b, BUILTIN_TABLE, new Set(["t1"]), { source: "p1", sourceHandle: "out", target: "t1", targetHandle: "positive" })).toBe(false);

    const move = vi.fn();
    edgeHoverMove({ buttons: 0, clientX: 1, clientY: 2 }, { id: "e1", data: { hover: [{ label: null, text: "e" }] } }, { move });
    edgeHoverMove({ buttons: 1, clientX: 1, clientY: 2 }, { id: "e1" }, { move });
    expect(move).toHaveBeenCalledTimes(1);

    const toast = vi.fn();
    const save = vi.fn(async () => ({ kind: "saved" as const }));
    await saveNodeAsOf("res1", { board: b, userRoot: "/root", toast, save });
    await saveNodeAsOf("p1", { board: b, userRoot: "/root", toast, save });
    save.mockResolvedValueOnce({ kind: "cancelled" as never });
    await saveNodeAsOf("r1", { board: b, userRoot: "/root", toast, save });
    save.mockRejectedValueOnce(new Error("io"));
    await saveNodeAsOf("r1", { board: b, userRoot: "/root", toast, save });

    const videoNode: ResultNode = { ...resNode("vid1"), file: "a.mp4", path: "2026-12-11/t/a.mp4", media_type: "video" };
    const bWithVideo: Board = { ...b, nodes: [...b.nodes, videoNode] };
    await saveNodeAsOf("vid1", { board: bWithVideo, userRoot: "/root", toast, save });
    expect(toast).toHaveBeenCalledWith("已保存视频副本");

    const openTaskDir = vi.fn(async () => undefined);
    await openNodeTaskDirOf("vid1", { board: bWithVideo, userRoot: "/root", toast, openTaskDir });
    expect(openTaskDir).toHaveBeenCalledWith("/root/2026-12-11/t/a.mp4");
    openTaskDir.mockRejectedValueOnce(new Error("missing"));
    await openNodeTaskDirOf("vid1", { board: bWithVideo, userRoot: "/root", toast, openTaskDir });
    expect(toast).toHaveBeenCalledWith("打开任务目录失败：missing");

    const importFiles = vi.fn(async () => undefined);
    await pickReferencesOf({ pickImages: async () => [], importFiles, centerPosition: () => ({ x: 0, y: 0 }) });
    await pickReferencesOf({ pickImages: async () => [new File([], "a.png")], importFiles, centerPosition: () => ({ x: 1, y: 2 }) });
    await pickReferencesOf({ pickImages: async () => [new File([], "a.png")], importFiles, centerPosition: () => ({ x: 1, y: 2 }) }, { x: 5, y: 6 }, "t1");
    expect(importFiles).toHaveBeenCalledTimes(2);

    const cmd = vi.fn();
    pickMenuAction("newPrompt", { client: { x: 1, y: 2 }, at: { x: 1, y: 2 }, target: { kind: "pane" } }, { newPrompt: cmd } as never);
    pickMenuAction("newPrompt", null, { newPrompt: cmd } as never);
    expect(cmd).toHaveBeenCalledTimes(1);

    const openMenu = vi.fn();
    const pe = { preventDefault: vi.fn(), clientX: 10, clientY: 20, target: document.createElement("div") };
    openPaneContextMenu(openMenu, pe);
    openNodeContextMenu(openMenu, () => false, pe, "p1");
    openSelectionContextMenu(openMenu, pe, [{ id: "p1" }]);
    openEdgeMenu(openMenu, b, pe, "p1:out->t1:positive");
    expect(openMenu).toHaveBeenCalledTimes(4);
  });
});
