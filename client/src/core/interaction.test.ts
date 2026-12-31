// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { newBoard, type Board, type ReferenceNode, type ResultNode, type ResultRecord, type TaskNode } from "./board";
import { readOnlyMenu } from "./archive";
import { BUILTIN_TABLE, type CapabilityTable } from "./capabilities";
import { dispatchClipboardPaste, type ClipboardContent } from "./clipboardDispatch";
import { clampMenuPosition, menuItems, selectionForMenu } from "./contextMenu";
import { attachReferences, dragCreateItems } from "./dragCreate";
import { canConnect, nodeImages } from "./graph";
import { editBoard, type EditEnv } from "./edit";
import { emptyHistory, recordChange, undo } from "./history";
import { edgeHoverInfo, referenceHoverInfo, resultCopyText, resultHoverInfo, taskHoverInfo, textHoverInfo } from "./hoverInfo";
import { blocksFileDrag, blocksKey, copyTarget, isNodeMarker, markerPaste, nodeMarker, pasteDisplayNames } from "./pageInput";
import { connectablePorts } from "./ports";
import { DEFAULT_PROMPT_OPTIONS, resolvePromptOptions } from "./sendPlan";
import type { SourceState } from "./settings";
import { TEST_VIDEO_MODEL_ID as VIDEO_MODEL_ID, tableWithTestVideoModels } from "./testing/videoCapabilities";

const TABLE_WITH_VIDEO = tableWithTestVideoModels();
import { applyMirroredTheme, applyTheme, mirrorTheme, parseThemeChoice, readMirroredTheme } from "./theme";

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

  it("「复制提示词与参数」文本分派：标记 > 图片 > 文本、输入框放行、只读拒绝、格式守卫", () => {
    const src: ResultNode = {
      id: "res-src", type: "result", pos: [0, 0], size: [200, 200], extra: {},
      task_id: "task-src", file: "result.png", path: "2026-01-01/task-src/result.png", layer_count: 0,
      record: {
        model: "lzxsvn/qwen-image-3.0",
        prompt: "一只橘猫坐在窗台\n阳光洒在毛发上",
        negative_prompt: "模糊，低画质",
        size_spec: { tier: "2K", ratio: "16:9", width: null, height: null },
        output_options: { output_format: "png", response_format: "url", watermark: true },
        prompt_options: { reference_note: false, chain_phrase: true, region_phrases: true, chained_opaque_background: true, normalize_image_ref: true },
        submitted_at: "2026-01-01T00:00:00Z",
      },
    };
    const copyText = resultCopyText(src, "qwen-image-3.0");
    const ctx = { board: true, readOnly: false, modal: false, textFocus: false, hasNodeClip: false, at: [120, 80] as [number, number] };
    const textSnap = (text: string | null, kind: ClipboardContent["kind"] = "text"): ClipboardContent =>
      ({ kind, text, images: [], reason: null, readFailureCount: 0 });

    expect(dispatchClipboardPaste(textSnap(copyText), ctx)).toEqual({ kind: "pastePromptParams", text: copyText, at: [120, 80] });
    expect(dispatchClipboardPaste(textSnap(copyText.replace(/\n/g, "\r\n")), ctx)).toMatchObject({ kind: "pastePromptParams" });
    expect(dispatchClipboardPaste(textSnap(`${copyText}\n`), ctx)).toMatchObject({ kind: "pastePromptParams" });

    expect(dispatchClipboardPaste(textSnap(copyText), { ...ctx, textFocus: true }).kind).toBe("pass");
    expect(dispatchClipboardPaste(textSnap(copyText), { ...ctx, board: false }).kind).toBe("pass");
    expect(dispatchClipboardPaste(textSnap(copyText), { ...ctx, modal: true }).kind).toBe("pass");
    expect(dispatchClipboardPaste(textSnap(nodeMarker(1), "mark"), { ...ctx, hasNodeClip: true }).kind).toBe("pasteNodes");
    expect(dispatchClipboardPaste({ ...textSnap(copyText), images: [new File([], "a.png")] }, ctx).kind).toBe("importImages");
    expect(dispatchClipboardPaste(textSnap(copyText), { ...ctx, readOnly: true })).toEqual({ kind: "refuse", reason: "readOnly" });

    const noParamsText = copyText.split("\n").slice(0, -1).join("\n");
    expect(dispatchClipboardPaste(textSnap(noParamsText), ctx)).toMatchObject({ kind: "pastePromptParams" });
    expect(dispatchClipboardPaste(textSnap("模型：qwen-image-3.0\n提示词：只有前两行"), ctx)).toEqual({ kind: "pass" });
    expect(dispatchClipboardPaste(textSnap("模型名称：qwen-image-3.0\n提示词：猫\n尺寸：2K · 1:1"), ctx)).toEqual({ kind: "pass" });
    expect(dispatchClipboardPaste(textSnap("模型：qwen-image-3.0\n说明：猫\n尺寸：2K · 1:1"), ctx)).toEqual({ kind: "pass" });
    expect(dispatchClipboardPaste(textSnap("模型：qwen-image-3.0\n提示词：猫\n负向提示词：狗"), ctx)).toEqual({ kind: "pass" });
    expect(dispatchClipboardPaste(textSnap(`${copyText}\n备注：额外行`), ctx)).toEqual({ kind: "pass" });
    expect(dispatchClipboardPaste(textSnap(`${copyText}\n额外多出来的一行`), ctx)).toEqual({ kind: "pass" });
    expect(dispatchClipboardPaste(textSnap(null), { ...ctx, textFocus: true })).toEqual({ kind: "pass" });
    expect(dispatchClipboardPaste(textSnap("普通文本"), ctx)).toEqual({ kind: "pass" });
    expect(dispatchClipboardPaste(textSnap(null, "text"), ctx)).toEqual({ kind: "pass" });
    expect(dispatchClipboardPaste(textSnap(null, "empty"), ctx).kind).toBe("notice");
  });

  it("theme", () => {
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

  it("contextMenu 全目标分支、dragCreate 反向拖线与附加参考图、pasteDisplayNames 冲突编号与 taskHoverInfo 状态行", () => {
    const model = BUILTIN_TABLE.models[0].model_id;
    const task: TaskNode = {
      id: "t1", type: "task", pos: [300, 0], size: [220, 200], extra: {},
      model, size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
      image_ports: 0, layer_decomposition: false, transparent_background: false,
      last_submitted: { task_id: "t0", model, prompt: "p", negative_prompt: "", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, layer_decomposition: false, transparent_background: false, images: [] },
    };
    const prompt = { id: "p1", type: "prompt" as const, pos: [0, 0] as [number, number], size: [200, 100] as [number, number], extra: {}, text: "hi" };
    const ref: ReferenceNode = { id: "r1", type: "reference", pos: [0, 140], size: [200, 100], extra: {}, path: "a.png", sha256: "s1", display_name: "a.png" };
    const res: ResultNode = {
      id: "res1", type: "result", pos: [560, 0], size: [200, 200], extra: {},
      task_id: "t0", file: "result.png", path: "2026-01-01/t0/result.png", layer_count: 0,
      record: { model, prompt: "p", negative_prompt: "", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, submitted_at: "2026-01-01T00:00:00Z" },
    };
    const imgEdge = { from: ["r1", "out"] as [string, string], to: ["t1", "image:0"] as [string, string], source_layer: null, region: null, system: false, extra: {} };
    const sysEdge = { from: ["t1", "out"] as [string, string], to: ["res1", "in"] as [string, string], source_layer: null, region: null, system: true, extra: {} };
    const board: Board = { ...newBoard("菜单"), nodes: [prompt, ref, task, res], edges: [imgEdge, sysEdge] };
    const baseFacts = { board, table: BUILTIN_TABLE, selected: new Set<string>(), locked: new Set<string>(), expanded: new Set<string>(), undoLabel: null, redoLabel: null };

    // 节点右键：reference / image result / prompt / task (idle & busy) / unknown / 多选带 addAsReference
    expect(menuItems({ kind: "node", nodeId: "r1" }, baseFacts).map((i) => i.action)).toContain("preview");
    expect(menuItems({ kind: "node", nodeId: "res1" }, baseFacts).map((i) => i.action)).toContain("generateVariant");
    expect(menuItems({ kind: "node", nodeId: "p1" }, baseFacts).map((i) => i.action)).toEqual(["copy", "delete"]);
    expect(menuItems({ kind: "node", nodeId: "t1" }, baseFacts).map((i) => i.action)).toContain("regenerate");
    expect(menuItems({ kind: "node", nodeId: "t1" }, { ...baseFacts, locked: new Set(["t1"]) }).map((i) => i.action)).toContain("cancel");
    expect(menuItems({ kind: "node", nodeId: "missing" }, baseFacts)).toEqual([]);
    const multiRef = menuItems({ kind: "node", nodeId: "res1" }, { ...baseFacts, selected: new Set(["res1", "t1"]) });
    expect(multiRef.find((i) => i.action === "addAsReference")?.disabledReason).toBeNull();
    const multiLocked = menuItems({ kind: "node", nodeId: "res1" }, { ...baseFacts, selected: new Set(["res1", "t1"]), locked: new Set(["t1"]) });
    expect(multiLocked.find((i) => i.action === "addAsReference")?.disabledReason).toBeTruthy();

    // 连线右键：系统线空、图片线带 editRegion 与 disconnect、锁定态置灰
    expect(menuItems({ kind: "edge", edge: sysEdge }, baseFacts)).toEqual([]);
    const edgeMenu = menuItems({ kind: "edge", edge: imgEdge }, baseFacts);
    expect(edgeMenu.map((i) => i.action)).toContain("disconnect");
    expect(menuItems({ kind: "edge", edge: imgEdge }, { ...baseFacts, locked: new Set(["t1"]) }).every((i) => i.disabledReason !== null)).toBe(true);
    // 缺图节点与缺图源连线的右键菜单均不展示区域入口
    const missingFacts = { ...baseFacts, missing: new Set(["r1", "res1"]) };
    expect(menuItems({ kind: "node", nodeId: "r1" }, missingFacts).map((i) => i.action)).not.toContain("editRegion");
    expect(menuItems({ kind: "node", nodeId: "res1" }, missingFacts).map((i) => i.action)).not.toContain("editRegion");
    expect(menuItems({ kind: "edge", edge: imgEdge }, missingFacts).map((i) => i.action)).not.toContain("editRegion");

    // dragCreateItems（提示词拖出、空图片端口反向拖出）与 attachReferences（正常与锁定）
    expect(dragCreateItems(board, { nodeId: "p1", handleId: "out", type: "source" })[0]?.action).toBe("newTask");
    expect(dragCreateItems(board, { nodeId: "t1", handleId: "image:1", type: "target" })[0]?.action).toBe("addReferences");
    expect(dragCreateItems(board, { nodeId: "t1", handleId: "image:0", type: "target" })).toEqual([]);
    const r2: ReferenceNode = { ...ref, id: "r2", path: "b.png", display_name: "b.png" };
    const attached = attachReferences(board, BUILTIN_TABLE, [r2], "t1", new Set(), "left");
    expect(attached.reason).toBeNull();
    expect(attached.board.edges.some((e) => e.from[0] === "r2" && e.to[0] === "t1")).toBe(true);
    const attachedLocked = attachReferences(board, BUILTIN_TABLE, [r2], "t1", new Set(["t1"]), "asIs");
    expect(attachedLocked.reason).toBeTruthy();

    // pasteDisplayNames 同分钟重名与无扩展名
    const now = new Date(2026, 11, 12, 9, 5);
    const names = pasteDisplayNames(now, ["a.PNG", "dir/b.png", "noext"], new Set(["粘贴-20261212-0905.png"]));
    expect(names).toEqual(["粘贴-20261212-0905-2.png", "粘贴-20261212-0905-3.png", "粘贴-20261212-0905"]);

    // taskHoverInfo 覆盖全部 statusLines 状态分支
    const baseHover = { modelName: "m", sizeSpec: { tier: "1K", ratio: "1:1", width: null, height: null }, reasons: [], warnings: [] };
    expect(taskHoverInfo({ ...baseHover, status: { kind: "queued" } }).some((l) => l.text.includes("排队"))).toBe(true);
    expect(taskHoverInfo({ ...baseHover, status: { kind: "running", startedAt: 1000 } }).some((l) => l.text.includes("执行中"))).toBe(true);
    expect(taskHoverInfo({ ...baseHover, status: { kind: "backoff", retryAt: 2000 } }).some((l) => l.text.includes("限流"))).toBe(true);
    expect(taskHoverInfo({ ...baseHover, status: { kind: "interrupted" } }).some((l) => l.text.includes("中断"))).toBe(true);
    expect(taskHoverInfo({ ...baseHover, status: { kind: "failed", label: "超时", detail: "gateway timeout" } }).some((l) => l.text.includes("gateway timeout"))).toBe(true);
    expect(taskHoverInfo({ ...baseHover, status: { kind: "cancelled", gatewayMayContinue: false } }).some((l) => l.text.includes("取消"))).toBe(true);
    expect(taskHoverInfo({ ...baseHover, status: { kind: "awaiting_resume", detail: "等待网关" } }).some((l) => l.text.includes("等待网关"))).toBe(true);
  });
});

describe("画布粘贴「复制提示词与参数」还原（#389）", () => {
  const baseRecord = (model: string, patch: Partial<ResultRecord> = {}): ResultRecord => ({
    model,
    prompt: "提示词正文",
    negative_prompt: "",
    size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
    submitted_at: "2026-01-01T00:00:00Z",
    ...patch,
  });
  const resultOf = (record: ResultRecord): ResultNode => ({
    id: "res-src", type: "result", pos: [0, 0], size: [200, 200], extra: {},
    task_id: "t-src", file: "result.png", path: "d/t-src/result.png", layer_count: 0, record,
  });
  const boardWithSeed = (): Board => ({
    ...newBoard("粘贴还原"),
    nodes: [{ id: "seed-p", type: "prompt", pos: [800, 600], size: [200, 100], extra: {}, text: "已有提示词" }],
  });
  const envOf = (table: CapabilityTable = BUILTIN_TABLE): EditEnv => {
    let seq = 0;
    return { table, discovery: { source: "none" }, locked: new Set<string>(), imageSize: () => undefined, newId: () => `new-${++seq}` };
  };
  const pasteRecord = (record: ResultRecord, modelName: string, board = boardWithSeed(), table = BUILTIN_TABLE, sources?: readonly SourceState[]) => {
    const text = resultCopyText(resultOf(record), modelName);
    const action = dispatchClipboardPaste(
      { kind: "text", text, images: [], reason: null, readFailureCount: 0 },
      { board: true, readOnly: false, modal: false, textFocus: false, hasNodeClip: false, at: [100, 120] },
    );
    expect(action.kind).toBe("pastePromptParams");
    return editBoard(board, { kind: "pastePromptParams", text, at: [100, 120] }, { ...envOf(table), ...(sources ? { sources } : {}) });
  };
  const sourceState = (
    prefix: string,
    protocol: SourceState["source"]["protocol"],
    ids: string[],
    opts: { key?: boolean; enabled?: boolean } = {},
  ): SourceState => ({
    source: {
      prefix,
      base_url: prefix === "lzxsvn" ? "http://lzxsvn:3001" : "https://api.openai.com/v1",
      protocol,
      enabled: opts.enabled ?? true,
    },
    keyConfigured: opts.key ?? true,
    discovery: { source: "live", ids, fetchedAt: "2027-01-01T00:00:00Z" },
  });
  const taskFromLines = (lines: string[]) => {
    const r = editBoard(boardWithSeed(), { kind: "pastePromptParams", text: lines.join("\n"), at: [10, 20] }, envOf());
    const task = r.board.nodes.find((n): n is TaskNode => n.type === "task")!;
    return { r, task };
  };

  it("提示词/负向提示词/模型/尺寸/参数一次还原并连线，选中新建节点且一次撤销整体回退", () => {
    const record = baseRecord("lzxsvn/qwen-image-3.0", {
      prompt: "一只橘猫坐在窗台\n阳光洒在毛发上",
      negative_prompt: "模糊，低画质\n多余的手指",
      size_spec: { tier: "2K", ratio: "16:9", width: null, height: null },
      output_options: { output_format: "png", response_format: "url", watermark: true },
      prompt_options: { reference_note: false, chain_phrase: false, region_phrases: false, chained_opaque_background: true, normalize_image_ref: true },
    });
    const b0 = boardWithSeed();
    const r = pasteRecord(record, "qwen-image-3.0", b0);
    expect(r.hint).toBeUndefined();
    expect(r.step).not.toBeNull();

    const added = r.board.nodes.filter((n) => n.id !== "seed-p");
    expect(added).toHaveLength(3);
    expect(r.board.nodes[0]).toBe(b0.nodes[0]);
    const task = added.find((n): n is TaskNode => n.type === "task")!;
    expect(task.model).toBe("qwen-image-3.0");
    expect(task.size_spec).toEqual(record.size_spec);
    expect(task.output_options).toEqual(record.output_options);
    expect(task.last_submitted).toBeNull();
    expect(resolvePromptOptions(task.prompt_options)).toMatchObject({ reference_note: false, chain_phrase: false, region_phrases: false });

    const posEdge = r.board.edges.find((e) => e.to[0] === task.id && e.to[1] === "positive")!;
    const negEdge = r.board.edges.find((e) => e.to[0] === task.id && e.to[1] === "negative")!;
    expect(posEdge.system).toBe(false);
    expect(negEdge.system).toBe(false);
    expect(r.board.nodes.find((n) => n.id === posEdge.from[0])).toMatchObject({ type: "prompt", text: record.prompt });
    expect(r.board.nodes.find((n) => n.id === negEdge.from[0])).toMatchObject({ type: "prompt", text: record.negative_prompt });
    expect(new Set(r.selection)).toEqual(new Set(added.map((n) => n.id)));

    const h = recordChange(emptyHistory(), b0, r.step!, 1000);
    expect(undo(h, r.board, new Set())?.board).toEqual(b0);
  });

  it("不支持负向提示词的模型按 Brief 忽略负向行、不建负向节点并明确提示；无参数行时参数保持缺省", () => {
    const record = baseRecord("moss-image-base-1.0", {
      prompt: "山水速写",
      negative_prompt: "低质量",
      size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
    });
    const r = pasteRecord(record, "MOSS Base 1.0");
    const added = r.board.nodes.filter((n) => n.id !== "seed-p");
    expect(added).toHaveLength(2);
    const task = added.find((n): n is TaskNode => n.type === "task")!;
    expect(task.model).toBe("moss-image-base-1.0");
    const inEdges = r.board.edges.filter((e) => e.to[0] === task.id);
    expect(inEdges.map((e) => e.to[1])).toEqual(["positive"]);
    const posEdge = inEdges.find((e) => e.to[1] === "positive")!;
    expect(r.board.nodes.find((n) => n.id === posEdge.from[0])).toMatchObject({
      type: "prompt",
      text: "山水速写",
    });
    expect(r.board.nodes.some((n) => n.type === "prompt" && n.text.includes("低质量"))).toBe(false);
    expect(r.hint).toContain("不支持负向提示词");
    expect(r.hint).toContain("忽略");
    expect(task.output_options).toBeUndefined();
    expect(task.optimize_prompt_mode).toBeUndefined();
    expect(task.prompt_options).toBeUndefined();
    expect(r.selection).toHaveLength(2);
  });

  it("多行提示词里含「尺寸：」「参数：」标签行时按 resultCopyText 实际输出往返定位末尾真实尺寸", () => {
    const record = baseRecord("lzxsvn/qwen-image-3.0", {
      prompt: "商品海报\n尺寸：印在右下角\n参数：仅作画面文案",
      size_spec: { tier: "2K", ratio: "16:9", width: null, height: null },
    });
    const r = pasteRecord(record, "qwen-image-3.0");
    expect(r.hint).toBeUndefined();
    const task = r.board.nodes.find((n): n is TaskNode => n.type === "task")!;
    expect(task.size_spec).toEqual(record.size_spec);
    const posEdge = r.board.edges.find((e) => e.to[0] === task.id && e.to[1] === "positive")!;
    expect(r.board.nodes.find((n) => n.id === posEdge.from[0])).toMatchObject({
      type: "prompt",
      text: "商品海报\n尺寸：印在右下角\n参数：仅作画面文案",
    });
  });

  it("负向标签多行歧义时不拆分、不建负向节点，完整保留正文并给出提示", () => {
    const record = baseRecord("lzxsvn/qwen-image-3.0", {
      prompt: "海报设计\n负向提示词：这里只是正文说明",
      negative_prompt: "模糊，低质量",
    });
    const r = pasteRecord(record, "qwen-image-3.0");
    const added = r.board.nodes.filter((n) => n.id !== "seed-p");
    expect(added).toHaveLength(2);
    const task = added.find((n): n is TaskNode => n.type === "task")!;
    const inPorts = r.board.edges.filter((e) => e.to[0] === task.id).map((e) => e.to[1]);
    expect(inPorts).toEqual(["positive"]);
    const posEdge = r.board.edges.find((e) => e.to[0] === task.id && e.to[1] === "positive")!;
    expect(r.board.nodes.find((n) => n.id === posEdge.from[0])).toMatchObject({
      type: "prompt",
      text: "海报设计\n负向提示词：这里只是正文说明\n负向提示词：模糊，低质量",
    });
    expect(r.hint).toContain("负向提示词");
  });

  it("「自定义补充」无法区分具体子开关时不猜测组合，保留默认补充并明确提示降级口径", () => {
    const base = baseRecord("lzxsvn/doubao-seedream-5-0-pro-260628", {
      prompt: "古风山水",
      output_options: { output_format: "jpeg", response_format: "url", watermark: false },
      prompt_options: { reference_note: true, chain_phrase: true, region_phrases: false, chained_opaque_background: true, normalize_image_ref: true },
    });
    const onlyRegionOff = resultCopyText(resultOf(base), "Seedream 5.0 pro");
    const onlyRefOff = resultCopyText(
      resultOf({ ...base, prompt_options: { ...base.prompt_options!, reference_note: false, region_phrases: true } }),
      "Seedream 5.0 pro",
    );
    // 纯文本摘要相同，证明无法从文本还原是哪一组子开关关闭。
    expect(onlyRegionOff).toBe(onlyRefOff);
    expect(onlyRegionOff).toContain("自定义补充");

    const r = pasteRecord(base, "Seedream 5.0 pro");
    expect(r.step).not.toBeNull();
    const task = r.board.nodes.find((n): n is TaskNode => n.type === "task")!;
    expect(task.output_options).toMatchObject({ output_format: "jpeg", watermark: false });
    expect(task.prompt_options).toBeUndefined();
    expect(resolvePromptOptions(task.prompt_options)).toEqual(DEFAULT_PROMPT_OPTIONS);
    expect(r.hint).toContain("自定义补充");
  });

  it("模型来源按当前可用来源解析完整标识：仅自带来源可用、单来源可用、多来源歧义与无可用来源", () => {
    const record = baseRecord("openai/gpt-image-2.6-flare", {
      prompt: "雾中森林",
      size_spec: { tier: null, ratio: null, width: 1024, height: 1024 },
    });
    const byokOnly = pasteRecord(record, "GPT Image 2.6 Flare", boardWithSeed(), BUILTIN_TABLE, [
      sourceState("lzxsvn", "openai-compatible", [], { key: false }),
      sourceState("openai", "openai-standard", ["gpt-image-2.6-flare"]),
    ]);
    expect(byokOnly.hint).toBeUndefined();
    expect(byokOnly.board.nodes.find((n): n is TaskNode => n.type === "task")?.model).toBe("openai/gpt-image-2.6-flare");

    // 配了两个来源但只有 lzxsvn 停用/不可用，openai 仍是唯一可用来源；未提供密钥或发现列表不命中都不算可用。
    const singleAvailable = pasteRecord(record, "GPT Image 2.6 Flare", boardWithSeed(), BUILTIN_TABLE, [
      sourceState("lzxsvn", "openai-compatible", ["gpt-image-2.6-flare"], { enabled: false }),
      sourceState("openai", "openai-standard", ["gpt-image-2.6-flare"]),
    ]);
    expect(singleAvailable.board.nodes.find((n): n is TaskNode => n.type === "task")?.model).toBe("openai/gpt-image-2.6-flare");

    const bMulti = boardWithSeed();
    const multiAvailable = pasteRecord(record, "GPT Image 2.6 Flare", bMulti, BUILTIN_TABLE, [
      sourceState("lzxsvn", "openai-compatible", ["gpt-image-2.6-flare"]),
      sourceState("openai", "openai-standard", ["gpt-image-2.6-flare"]),
    ]);
    expect(multiAvailable.board).toBe(bMulti);
    expect(multiAvailable.step).toBeNull();
    expect(multiAvailable.selection).toBeUndefined();
    expect(multiAvailable.hint).toContain("多个可用来源");
    expect(multiAvailable.hint).toContain("lzxsvn");
    expect(multiAvailable.hint).toContain("openai");

    const lzxsvnOnly = pasteRecord(
      baseRecord("lzxsvn/qwen-image-3.0"),
      "qwen-image-3.0",
      boardWithSeed(),
      BUILTIN_TABLE,
      [sourceState("lzxsvn", "openai-compatible", ["qwen-image-3.0"])],
    );
    expect(lzxsvnOnly.board.nodes.find((n): n is TaskNode => n.type === "task")?.model).toBe("lzxsvn/qwen-image-3.0");

    const bNoSource = boardWithSeed();
    const noSource = pasteRecord(record, "GPT Image 2.6 Flare", bNoSource, BUILTIN_TABLE, [
      sourceState("openai", "openai-standard", [], { key: false }),
    ]);
    expect(noSource.board).toBe(bNoSource);
    expect(noSource.step).toBeNull();
    expect(noSource.hint).toBeTruthy();
  });

  it("GPT Image 2.6 自定义像素尺寸、WebP/质量/复杂度与内联负向提示词往返一致", () => {
    const record = baseRecord("lzxsvn/gpt-image-2.6-sunburst", {
      prompt: "赛博朋克城市夜景",
      negative_prompt: "阴天",
      size_spec: { tier: null, ratio: null, width: 1536, height: 1024 },
      output_options: { output_format: "webp", response_format: "b64_json", watermark: false, quality: "xhigh", complexity: "medium" },
    });
    const r = pasteRecord(record, "GPT Image 2.6 Sunburst");
    const task = r.board.nodes.find((n): n is TaskNode => n.type === "task")!;
    expect(task.size_spec).toEqual(record.size_spec);
    expect(task.output_options).toEqual(record.output_options);
    const inPorts = r.board.edges.filter((e) => e.to[0] === task.id).map((e) => e.to[1]).sort();
    expect(inPorts).toEqual(["negative", "positive"]);
    expect(r.board.nodes.filter((n) => n.type === "prompt" && n.id !== "seed-p")).toHaveLength(2);
  });

  it("参数行回填 JPEG/无水印/润色/只发原词，未知参数项与不支持当前模型的润色档忽略", () => {
    const record = baseRecord("lzxsvn/doubao-seedream-5-0-pro-260628", {
      prompt: "古风山水",
      size_spec: { tier: "1.5K", ratio: "3:4", width: null, height: null },
      output_options: { output_format: "jpeg", response_format: "url", watermark: false },
      optimize_prompt_mode: "fast",
      prompt_options: { reference_note: false, chain_phrase: false, region_phrases: false, chained_opaque_background: false, normalize_image_ref: false },
    });
    const text = resultCopyText(resultOf(record), "Seedream 5.0 pro");
    expect(text.split("\n").at(-1)).toBe("参数：JPEG · 无水印 · 润色：快速 · 只发原词");
    const r = pasteRecord(record, "Seedream 5.0 pro");
    const task = r.board.nodes.find((n): n is TaskNode => n.type === "task")!;
    expect(task.output_options).toEqual(record.output_options);
    expect(task.optimize_prompt_mode).toBe("fast");
    expect(task.size_spec).toEqual(record.size_spec);
    expect(resolvePromptOptions(task.prompt_options)).toMatchObject({
      reference_note: false, chain_phrase: false, region_phrases: false, chained_opaque_background: false,
    });

    const messy = taskFromLines([
      "模型：Seedream 5.0 pro", "提示词：猫", "尺寸：2K · 16:9",
      "参数：JPEG · 神秘参数 · 质量：不存在档 · 复杂度：离谱 · 润色：火星",
    ]).task;
    expect(messy.output_options).toMatchObject({ output_format: "jpeg", watermark: false });
    expect(messy.optimize_prompt_mode).toBeUndefined();
    expect(messy.prompt_options).toBeUndefined();

    const flash = taskFromLines([
      "模型：Seedream 5.0 Flash", "提示词：猫", "尺寸：2K · 1:1", "参数：润色：快速 · 只发原词",
    ]).task;
    expect(flash.optimize_prompt_mode).toBeUndefined();
    expect(flash.output_options).toBeUndefined();
    expect(resolvePromptOptions(flash.prompt_options).normalize_image_ref).toBe(false);
  });

  it("小数宽高比（如 2.35:1）按真实 resultCopyText 输出往返还原尺寸，非正比值继续放行", () => {
    for (const ratio of ["2.35:1", "1:2.35"]) {
      const record = baseRecord("lzxsvn/qwen-image-3.0", {
        prompt: "电影感宽银幕",
        size_spec: { tier: "1K", ratio, width: null, height: null },
      });
      const text = resultCopyText(resultOf(record), "qwen-image-3.0");
      expect(text).toContain(`尺寸：1K · ${ratio}`);
      const r = pasteRecord(record, "qwen-image-3.0");
      expect(r.hint).toBeUndefined();
      const task = r.board.nodes.find((n): n is TaskNode => n.type === "task")!;
      expect(task.size_spec).toEqual(record.size_spec);
    }

    const snapCtx = { board: true, readOnly: false, modal: false, textFocus: false, hasNodeClip: false, at: [10, 20] as [number, number] };
    for (const badRatio of ["0:1", "1:0", "0.0:2", "0:2.5"]) {
      const text = ["模型：qwen-image-3.0", "提示词：猫", `尺寸：1K · ${badRatio}`].join("\n");
      expect(dispatchClipboardPaste({ kind: "text", text, images: [], reason: null, readFailureCount: 0 }, snapCtx)).toEqual({ kind: "pass" });
    }
  });

  it("尺寸行解析边界：未知比例、未知像素占位可识别，非尺寸语法放行且不改画板，空白负向行不建负向节点", () => {
    const unknownRatio = taskFromLines(["模型：qwen-image-3.0", "提示词：猫", "尺寸：2K · ?"]).task;
    expect(unknownRatio.size_spec).toMatchObject({ tier: "2K", width: null, height: null });
    const unknownPx = taskFromLines(["模型：qwen-image-3.0", "提示词：猫", "尺寸：?×?"]).task;
    expect(unknownPx.size_spec).toEqual({ tier: null, ratio: null, width: null, height: null });

    const snapCtx = { board: true, readOnly: false, modal: false, textFocus: false, hasNodeClip: false, at: [10, 20] as [number, number] };
    for (const badSize of ["尺寸：待定", "尺寸：奇怪尺寸", "尺寸：1K", "尺寸：1K · 奇怪比例", "尺寸：1024x1024"]) {
      const text = ["模型：qwen-image-3.0", "提示词：猫", badSize].join("\n");
      expect(dispatchClipboardPaste({ kind: "text", text, images: [], reason: null, readFailureCount: 0 }, snapCtx)).toEqual({ kind: "pass" });
      const b0 = boardWithSeed();
      const r = editBoard(b0, { kind: "pastePromptParams", text, at: [10, 20] }, envOf());
      expect(r.board).toBe(b0);
      expect(r.step).toBeNull();
      expect(r.selection).toBeUndefined();
    }

    const blankNeg = editBoard(
      boardWithSeed(),
      { kind: "pastePromptParams", text: "模型：qwen-image-3.0\n提示词：猫\n负向提示词：   \n尺寸：2K · 1:1", at: [0, 0] },
      envOf(),
    );
    const promptNodes = blankNeg.board.nodes.filter((n) => n.type === "prompt" && n.id !== "seed-p");
    expect(promptNodes).toHaveLength(1);
    expect(promptNodes[0]).toMatchObject({ text: "猫\n负向提示词：   " });
    expect(blankNeg.hint).toContain("负向提示词");

    const b0 = boardWithSeed();
    const notFormat = editBoard(b0, { kind: "pastePromptParams", text: "普通文本", at: [0, 0] }, envOf());
    expect(notFormat.board).toBe(b0);
    expect(notFormat.step).toBeNull();
  });

  it("模型显示名不存在、为空、同名多候选或仅命中视频模型时不建任何节点并给出原因", () => {
    const b0 = boardWithSeed();
    const unknown = editBoard(b0, { kind: "pastePromptParams", text: "模型：完全不存在的模型\n提示词：猫\n尺寸：2K · 1:1", at: [0, 0] }, envOf());
    expect(unknown.board).toBe(b0);
    expect(unknown.step).toBeNull();
    expect(unknown.hint).toContain("完全不存在的模型");

    const empty = editBoard(b0, { kind: "pastePromptParams", text: "模型：\n提示词：猫\n尺寸：2K · 1:1", at: [0, 0] }, envOf());
    expect(empty.board).toBe(b0);
    expect(empty.step).toBeNull();
    expect(empty.hint).toBeTruthy();

    const videoOnly = editBoard(b0, { kind: "pastePromptParams", text: "模型：HappyWan\n提示词：猫\n尺寸：2K · 1:1", at: [0, 0] }, envOf());
    expect(videoOnly.board).toBe(b0);
    expect(videoOnly.hint).toBeTruthy();

    const dupTable = {
      ...BUILTIN_TABLE,
      models: BUILTIN_TABLE.models.map((m) => (m.model_id === "qwen-image-3.0-pro" ? { ...m, display_name: "qwen-image-3.0" } : m)),
    };
    const dup = editBoard(b0, { kind: "pastePromptParams", text: "模型：qwen-image-3.0\n提示词：猫\n尺寸：1K · 1:1", at: [0, 0] }, envOf(dupTable));
    expect(dup.board).toBe(b0);
    expect(dup.step).toBeNull();
    expect(dup.hint).toContain("同名");
    expect(dup.selection).toBeUndefined();
  });
});
