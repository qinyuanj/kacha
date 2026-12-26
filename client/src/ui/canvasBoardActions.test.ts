// @vitest-environment jsdom
import type { Dispatch, SetStateAction } from "react";
import { describe, expect, it, vi } from "vitest";
import {
  newBoard,
  type Board,
  type BoardEdge,
  type BoardNode,
  type PromptNode,
  type ReferenceNode,
  type Region,
  type ResultNode,
  type TaskNode,
} from "../core/board";
import { BUILTIN_TABLE, findModel, type CapabilityTable, type ModelCapability } from "../core/capabilities";
import { editBoard, regionAutoCreateChange, type BoardChange, type EditResult } from "../core/edit";
import type { ExpandOverrides } from "../core/expand";
import { LOCKED_HINT } from "../core/iterate";
import { REGION_NO_AUTO_MODEL_TEXT } from "../core/regionEntry";
import type { Discovery, SourceState } from "../core/settings";
import { TEST_VIDEO_MODEL_ID } from "../core/testing/videoCapabilities";
import type { ImageInfo } from "../shell/port";
import { createFakePort, type FakePort } from "../shell/testing/fakePort";
import { ARCHIVE_TEXT } from "./boardText";
import { canvasBoardActions, type CanvasBoardActionsDeps } from "./canvasBoardActions";
import { livePreviewRequest, nodePreviewRequest, regionEditRequest } from "./canvasPreview";
import type { BoardActions } from "./context";
import type { PreviewRequest } from "./PreviewDialog";

const FLASH = "doubao-seedream-5-0-flash-260915";
const MOSS = "moss-image-base-1.0";
const QWEN_PRO = "qwen-image-3.0-pro";
const PLAIN_MODEL = "plain-editor-no-region";
const ROOT = "/root";
const VIDEO_MODEL = TEST_VIDEO_MODEL_ID;
const LIVE_DISCOVERY: Discovery = { source: "live", ids: [FLASH, MOSS, QWEN_PRO, VIDEO_MODEL], fetchedAt: "0" };

const REGION_ONE: Region = { rects: [[0.1, 0.1, 0.3, 0.3]], render: "highlight_overlay" };
const REGION_TWO: Region = { rects: [[0.1, 0.1, 0.2, 0.2], [0.3, 0.3, 0.2, 0.2]], render: "highlight_overlay" };

function sizeSpec(tier: string, ratio: string): { tier: string; ratio: string; width: null; height: null } {
  return { tier, ratio, width: null, height: null };
}

function refNode(id = "r1", patch: Partial<ReferenceNode> = {}): ReferenceNode {
  return { id, type: "reference", pos: [0, 0], size: [200, 200], extra: {}, path: "references/a.png", sha256: "sha-a", display_name: "a.png", ...patch };
}

function promptNode(id = "p1", text = "把这里变亮"): PromptNode {
  return { id, type: "prompt", pos: [0, 240], size: [240, 140], extra: {}, text };
}

function taskNode(id: string, model = FLASH, patch: Partial<TaskNode> = {}): TaskNode {
  return {
    id, type: "task", pos: [300, 0], size: [240, 200], extra: {},
    model, size_spec: sizeSpec("1K", "1:1"),
    image_ports: 1, layer_decomposition: false, transparent_background: false, count: 1, last_submitted: null,
    ...patch,
  };
}

function videoResultNode(id = "v1", taskId = "20261211T120000Z-vid00001", patch: Partial<ResultNode> = {}): ResultNode {
  return {
    id, type: "result", pos: [600, 0], size: [240, 160], extra: {},
    task_id: taskId, file: "result.mp4", path: `2026-12-11/${taskId}/result.mp4`, layer_count: 0, media_type: "video",
    video: { duration_sec: 5, resolution: "720P", has_poster: false },
    record: { model: "happywan", prompt: "海鸥", negative_prompt: "", size_spec: sizeSpec("720P", "16:9"), submitted_at: "2026-12-11T12:00:00Z" },
    ...patch,
  };
}

function makeEdge(from: [string, string], to: [string, string], patch: Partial<BoardEdge> = {}): BoardEdge {
  return { from, to, source_layer: null, region: null, system: false, extra: {}, ...patch };
}

function boardOf(nodes: BoardNode[], edges: BoardEdge[] = [], patch: Partial<Board> = {}): Board {
  return { ...newBoard("动作测试"), nodes, edges, ...patch };
}

/** 带一个不支持区域但支持图片编辑的默认编辑模型，以及支持区域的 Flash。 */
function tableWithPlainEditor(): CapabilityTable {
  const flash = findModel(BUILTIN_TABLE, FLASH);
  if (!flash) throw new Error("测试需要 Flash 模型条目");
  const plain: ModelCapability = {
    ...flash,
    model_id: PLAIN_MODEL,
    display_name: "Plain Editor",
    tier: "economy",
    region_hint: { highlight_overlay: "unsupported", marked_image: "unsupported", bbox_tag: "unsupported" },
    region_hint_phrasing: {},
  };
  return { format_version: BUILTIN_TABLE.format_version, models: [plain, flash] };
}

interface SetupOptions {
  board: Board;
  table?: CapabilityTable;
  discovery?: Discovery;
  sources?: readonly SourceState[];
  selected?: readonly string[];
  locked?: readonly string[];
  missing?: readonly string[];
  readOnly?: boolean;
  omitMissingRef?: boolean;
  port?: FakePort;
  apply?: (change: BoardChange) => EditResult | null;
  onRegionSaved?: (taskId: string) => void;
}

function setup(options: SetupOptions) {
  const table = options.table ?? BUILTIN_TABLE;
  const discovery = options.discovery ?? LIVE_DISCOVERY;
  const port = options.port ?? createFakePort({ userRoot: ROOT });
  const boardRef: { current: Board } = { current: options.board };
  const selectedRef: { current: ReadonlySet<string> } = { current: new Set(options.selected ?? []) };
  const lockedRef: { current: ReadonlySet<string> } = { current: new Set(options.locked ?? []) };
  const missingRef: { current: ReadonlySet<string> } = { current: new Set(options.missing ?? []) };
  const focusRef: { current: string | null } = { current: null };
  let expandMap: ExpandOverrides = new Map();
  let draftsMap: ReadonlyMap<string, string> = new Map();
  let seq = 0;
  const realApply = (change: BoardChange): EditResult => {
    const res = editBoard(boardRef.current, change, {
      table,
      discovery,
      sources: options.sources,
      locked: lockedRef.current,
      imageSize: () => [512, 512],
      newId: () => `n${++seq}`,
    });
    boardRef.current = res.board;
    return res;
  };
  const apply = vi.fn<(change: BoardChange) => EditResult | null>((change) => (options.apply ? options.apply(change) : realApply(change)));
  const toast = vi.fn<(message: string) => void>();
  const showPreview = vi.fn<(req: PreviewRequest) => void>();
  const onRegenerate = vi.fn<(taskId: string, fromTaskId?: string) => void>();
  const primeImageInfo = vi.fn<(absPath: string, info: ImageInfo) => void>();
  const perform = vi.fn<BoardActions["perform"]>();
  const requestPromptFocus = vi.fn<(promptId: string | null) => void>((promptId) => { focusRef.current = promptId; });
  const setPromptDrafts = vi.fn<Dispatch<SetStateAction<ReadonlyMap<string, string>>>>((next) => {
    draftsMap = typeof next === "function" ? next(draftsMap) : next;
  });
  const setExpandOverrides = vi.fn<Dispatch<SetStateAction<ExpandOverrides>>>((next) => {
    expandMap = typeof next === "function" ? next(expandMap) : next;
  });

  const deps: CanvasBoardActionsDeps = {
    table,
    boardFile: "b.ugcboard.json",
    userRoot: ROOT,
    discovery,
    sources: options.sources,
    concurrency: 3,
    apply,
    boardRef,
    selectedRef,
    lockedRef,
    focusPromptRef: focusRef,
    requestPromptFocus,
    setPromptDrafts,
    setExpandOverrides,
    showPreview,
    primeImageInfo,
    onRegenerate,
    toast,
    performRef: { current: perform },
    port,
    ...(options.readOnly !== undefined ? { readOnly: options.readOnly } : {}),
    ...(options.omitMissingRef ? {} : { missingRef }),
    ...(options.onRegionSaved ? { onRegionSaved: options.onRegionSaved } : {}),
  };

  const actions = canvasBoardActions(deps);
  return {
    actions, port, apply, toast, showPreview, onRegenerate, primeImageInfo, perform,
    requestPromptFocus, setPromptDrafts, setExpandOverrides,
    boardRef, selectedRef, lockedRef, missingRef, focusRef,
    get expandMap() { return expandMap; },
    get draftsMap() { return draftsMap; },
  };
}

function newTaskOf(board: Board): TaskNode {
  const task = board.nodes.find((n) => n.type === "task");
  if (task?.type !== "task") throw new Error("预期画板上存在任务节点");
  return task;
}

describe("canvasBoardActions.startRegionEdit：7 种前置状态", () => {
  it("视频结果 / 归档只读 / 缺图 / 非图片节点与不存在节点均为 hidden，不 toast 不预览不写入", () => {
    const board = boardOf([refNode(), videoResultNode(), taskNode("t1"), promptNode("p1")]);
    const h1 = setup({ board });
    h1.actions.startRegionEdit("v1");
    h1.actions.startRegionEdit("t1");
    h1.actions.startRegionEdit("p1");
    h1.actions.startRegionEdit("missing-node");

    const h2 = setup({ board, readOnly: true });
    h2.actions.startRegionEdit("r1");

    const h3 = setup({ board, missing: ["r1"] });
    h3.actions.startRegionEdit("r1");

    for (const h of [h1, h2, h3]) {
      expect(h.toast).not.toHaveBeenCalled();
      expect(h.showPreview).not.toHaveBeenCalled();
      expect(h.apply).not.toHaveBeenCalled();
      expect(h.setExpandOverrides).not.toHaveBeenCalled();
    }
  });

  it("全部下游锁定返回 locked 并 toast 锁定原因", () => {
    const board = boardOf([refNode(), taskNode("t1")], [makeEdge(["r1", "out"], ["t1", "image:0"])]);
    const h = setup({ board, locked: ["t1"] });
    h.actions.startRegionEdit("r1");
    expect(h.toast).toHaveBeenCalledTimes(1);
    expect(h.toast).toHaveBeenCalledWith(LOCKED_HINT);
    expect(h.showPreview).not.toHaveBeenCalled();
    expect(h.apply).not.toHaveBeenCalled();
  });

  it("模型不支持区域：有暂存、无暂存、模型不在能力表分别给对应文案", () => {
    const withRects = setup({
      board: boardOf([refNode(), taskNode("t_moss", MOSS)], [makeEdge(["r1", "out"], ["t_moss", "image:0"], { region: REGION_TWO })]),
    });
    withRects.actions.startRegionEdit("r1");
    expect(withRects.toast).toHaveBeenCalledWith("MOSS Base 1.0 不支持框选修改区域（已保留 2 个暂存区域，切回支持模型即可恢复）");

    const noRects = setup({
      board: boardOf([refNode(), taskNode("t_moss", MOSS)], [makeEdge(["r1", "out"], ["t_moss", "image:0"])]),
    });
    noRects.actions.startRegionEdit("r1");
    expect(noRects.toast).toHaveBeenCalledWith("MOSS Base 1.0 不支持框选修改区域");

    const unknownModel = setup({
      board: boardOf([refNode(), taskNode("t_x", "ghost-model")], [makeEdge(["r1", "out"], ["t_x", "image:0"], { region: REGION_ONE })]),
    });
    unknownModel.actions.startRegionEdit("r1");
    expect(unknownModel.toast).toHaveBeenCalledWith("ghost-model 不支持框选修改区域（已保留 1 个暂存区域，切回支持模型即可恢复）");

    for (const h of [withRects, noRects, unknownModel]) {
      expect(h.showPreview).not.toHaveBeenCalled();
      expect(h.apply).not.toHaveBeenCalled();
    }
  });

  it("未连线但上架清单无可用区域模型时提示无法自动创建，不写入", () => {
    const emptyTable: CapabilityTable = { format_version: BUILTIN_TABLE.format_version, models: [] };
    const h = setup({ board: boardOf([refNode()]), table: emptyTable });
    h.actions.startRegionEdit("r1");
    expect(h.toast).toHaveBeenCalledWith(REGION_NO_AUTO_MODEL_TEXT);
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.showPreview).not.toHaveBeenCalled();
    expect(h.setExpandOverrides).not.toHaveBeenCalled();
  });

  it("未连线自动创建：默认模型不支持区域时自动换用 Flash 并 toast 显示名，展开新任务并预览", () => {
    const table = tableWithPlainEditor();
    const discovery: Discovery = { source: "live", ids: [PLAIN_MODEL, FLASH], fetchedAt: "0" };
    const h = setup({ board: boardOf([refNode()], [], { last_model: PLAIN_MODEL }), table, discovery });
    h.actions.startRegionEdit("r1");

    expect(h.apply).toHaveBeenCalledTimes(1);
    expect(h.apply).toHaveBeenCalledWith(regionAutoCreateChange("r1"));
    expect(h.toast).toHaveBeenCalledTimes(1);
    expect(h.toast).toHaveBeenCalledWith("默认模型不支持框选区域，已自动选用 Seedream 5.0 Flash");

    const task = newTaskOf(h.boardRef.current);
    expect(task.model).toBe(FLASH);
    expect(h.expandMap.get(task.id)).toBe(true);
    expect(h.setExpandOverrides).toHaveBeenCalledTimes(1);
    expect(h.showPreview).toHaveBeenCalledTimes(1);
    const req = h.showPreview.mock.calls[0][0];
    expect(req.title).toBe("框选修改区域 · a.png");
    expect(req.absPath).toBe(`${ROOT}/references/a.png`);
    expect(req.edit?.status).toBe("editable");
    expect(req.edit?.edgeRef.to[0]).toBe(task.id);
  });

  it("未连线自动创建：默认模型支持区域（或 MOSS 档位回落到 Flash）时无替换 toast，仍展开并预览", () => {
    const withFlash = setup({
      board: boardOf([refNode()], [], { last_model: FLASH }),
      discovery: { source: "live", ids: [FLASH, MOSS], fetchedAt: "0" },
    });
    withFlash.actions.startRegionEdit("r1");
    expect(withFlash.toast).not.toHaveBeenCalled();
    const flashTask = newTaskOf(withFlash.boardRef.current);
    expect(flashTask.model).toBe(FLASH);
    expect(withFlash.expandMap.get(flashTask.id)).toBe(true);
    expect(withFlash.showPreview).toHaveBeenCalledTimes(1);

    const withMoss = setup({
      board: boardOf([refNode()], [], { last_model: MOSS }),
      discovery: { source: "live", ids: [FLASH, MOSS], fetchedAt: "0" },
    });
    withMoss.actions.startRegionEdit("r1");
    expect(withMoss.toast).not.toHaveBeenCalled();
    const mossFallbackTask = newTaskOf(withMoss.boardRef.current);
    expect(mossFallbackTask.model).toBe(FLASH);
    expect(withMoss.expandMap.get(mossFallbackTask.id)).toBe(true);
    expect(withMoss.showPreview).toHaveBeenCalledTimes(1);
  });

  it("未连线自动创建：apply 返回 null / 无撤销步 / 无提示词 id 时静默早退", () => {
    const base = boardOf([refNode()], [], { last_model: FLASH });
    const applyFns: ((change: BoardChange) => EditResult | null)[] = [
      () => null,
      () => ({ board: base, step: null, selection: ["p-new"] }),
      () => ({ board: base, step: { label: "框选修改区域" }, selection: [] }),
      () => ({ board: base, step: { label: "框选修改区域" } }),
    ];
    for (const applyFn of applyFns) {
      const h = setup({ board: base, apply: applyFn });
      h.actions.startRegionEdit("r1");
      expect(h.apply).toHaveBeenCalledTimes(1);
      expect(h.apply).toHaveBeenCalledWith(regionAutoCreateChange("r1"));
      expect(h.toast).not.toHaveBeenCalled();
      expect(h.showPreview).not.toHaveBeenCalled();
      expect(h.setExpandOverrides).not.toHaveBeenCalled();
      expect(h.expandMap.size).toBe(0);
    }
  });

  it("未连线自动创建走已配置的多来源区域模型并保留前缀；没有可用来源模型时不拿上架清单兜底", () => {
    const configured: SourceState = {
      source: { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" },
      keyConfigured: true,
      discovery: { source: "live", ids: [QWEN_PRO], fetchedAt: "0" },
    };
    const unconfigured: SourceState = {
      source: { prefix: "lzxsvn", base_url: "http://lzxsvn:3001", protocol: "openai-compatible" },
      keyConfigured: false,
      discovery: { source: "none" },
    };
    const board = boardOf([refNode()], [], { last_model: QWEN_PRO });
    const withSource = setup({ board, discovery: { source: "none" }, sources: [configured, unconfigured] });
    withSource.actions.startRegionEdit("r1");
    expect(newTaskOf(withSource.boardRef.current).model).toBe(`openai/${QWEN_PRO}`);
    expect(withSource.expandMap.get(newTaskOf(withSource.boardRef.current).id)).toBe(true);
    expect(withSource.showPreview).toHaveBeenCalledTimes(1);
    expect(withSource.toast).not.toHaveBeenCalled();

    const none = setup({ board, discovery: LIVE_DISCOVERY, sources: [unconfigured] });
    none.actions.startRegionEdit("r1");
    expect(none.toast).toHaveBeenCalledWith(REGION_NO_AUTO_MODEL_TEXT);
    expect(none.apply).not.toHaveBeenCalled();
    expect(none.showPreview).not.toHaveBeenCalled();
  });

  it("未连线自动创建：无正向提示词连线或无来源图片连线时不算成功并静默早退", () => {
    const base = boardOf([refNode(), promptNode("p-auto"), taskNode("t-auto")], [], { last_model: FLASH });
    const onlyImage = boardOf(base.nodes, [makeEdge(["r1", "out"], ["t-auto", "image:0"])]);
    const onlyPositive = boardOf(base.nodes, [makeEdge(["p-auto", "out"], ["t-auto", "positive"])]);

    const h1 = setup({ board: base, apply: () => ({ board: onlyImage, step: { label: "框选修改区域" }, selection: ["p-auto"] }) });
    h1.actions.startRegionEdit("r1");
    const h2 = setup({ board: base, apply: () => ({ board: onlyPositive, step: { label: "框选修改区域" }, selection: ["p-auto"] }) });
    h2.actions.startRegionEdit("r1");

    for (const h of [h1, h2]) {
      expect(h.toast).not.toHaveBeenCalled();
      expect(h.showPreview).not.toHaveBeenCalled();
      expect(h.setExpandOverrides).not.toHaveBeenCalled();
      expect(h.expandMap.size).toBe(0);
    }
  });

  it("未连线自动创建：换用模型不在能力表时回落模型 id 且不弹拒绝预览；目标节点缺失 / 非任务时不提示换模型", () => {
    const base = boardOf([refNode(), promptNode("p-auto"), taskNode("t-auto")], [], { last_model: FLASH });
    const makeResultBoard = (taskNodeOverride: BoardNode | undefined, extraEdge: BoardEdge): Board => {
      const nodes: BoardNode[] = [refNode(), promptNode("p-auto")];
      if (taskNodeOverride) nodes.push(taskNodeOverride);
      return {
        ...base,
        nodes,
        edges: [makeEdge(["p-auto", "out"], ["t-auto", "positive"]), extraEdge],
      };
    };

    // 能力表中找不到该模型 -> chosen 为空，返回 task.model；随后预览因模型不支持区域被拒绝而静默
    const hGhost = setup({
      board: base,
      apply: () => ({
        board: makeResultBoard(taskNode("t-auto", "ghost-region-model"), makeEdge(["r1", "out"], ["t-auto", "image:0"])),
        step: { label: "框选修改区域" },
        selection: ["p-auto"],
      }),
    });
    hGhost.actions.startRegionEdit("r1");
    expect(hGhost.toast).toHaveBeenCalledWith("默认模型不支持框选区域，已自动选用 ghost-region-model");
    expect(hGhost.expandMap.get("t-auto")).toBe(true);
    expect(hGhost.showPreview).not.toHaveBeenCalled();

    // 正向连线指向不存在的节点 / 非任务节点：不触发换模型提示
    const hMissingNode = setup({
      board: base,
      apply: () => ({
        board: makeResultBoard(undefined, makeEdge(["r1", "out"], ["t-auto", "image:0"])),
        step: { label: "框选修改区域" },
        selection: ["p-auto"],
      }),
    });
    hMissingNode.actions.startRegionEdit("r1");
    expect(hMissingNode.toast).not.toHaveBeenCalled();
    expect(hMissingNode.expandMap.get("t-auto")).toBe(true);
    expect(hMissingNode.showPreview).not.toHaveBeenCalled();

    const hNonTask = setup({
      board: base,
      apply: () => ({
        board: makeResultBoard(promptNode("t-auto"), makeEdge(["r1", "out"], ["t-auto", "image:0"])),
        step: { label: "框选修改区域" },
        selection: ["p-auto"],
      }),
    });
    hNonTask.actions.startRegionEdit("r1");
    expect(hNonTask.toast).not.toHaveBeenCalled();
    expect(hNonTask.showPreview).not.toHaveBeenCalled();
  });

  it("单下游可编辑直接打开该连线框选预览，不 toast 不写入", () => {
    const board = boardOf([refNode(), taskNode("t1")], [makeEdge(["r1", "out"], ["t1", "image:0"])]);
    const h = setup({ board });
    h.actions.startRegionEdit("r1");
    expect(h.showPreview).toHaveBeenCalledTimes(1);
    const req = h.showPreview.mock.calls[0][0];
    expect(req.title).toBe("框选修改区域 · a.png");
    expect(req.absPath).toBe(`${ROOT}/references/a.png`);
    expect(req.edit?.status).toBe("editable");
    expect(req.edit?.edgeRef).toEqual({ from: ["r1", "out"], to: ["t1", "image:0"] });
    expect(req.regionTargets).toHaveLength(1);
    expect(h.toast).not.toHaveBeenCalled();
    expect(h.apply).not.toHaveBeenCalled();
    expect(h.setExpandOverrides).not.toHaveBeenCalled();
  });

  it("多下游扇出打开默认（首个可编辑）目标预览", () => {
    const board = boardOf(
      [refNode(), taskNode("t_moss", MOSS), taskNode("t_flash")],
      [makeEdge(["r1", "out"], ["t_moss", "image:0"], { region: REGION_ONE }), makeEdge(["r1", "out"], ["t_flash", "image:0"])],
    );
    const h = setup({ board });
    h.actions.startRegionEdit("r1");
    expect(h.showPreview).toHaveBeenCalledTimes(1);
    const req = h.showPreview.mock.calls[0][0];
    expect(req.edit?.edgeRef.to[0]).toBe("t_flash");
    expect(req.edit?.status).toBe("editable");
    expect(req.regionTargets?.map((t) => t.status)).toEqual(["unsupported", "editable"]);
    expect(h.toast).not.toHaveBeenCalled();
    expect(h.apply).not.toHaveBeenCalled();
  });

  it("归档画板的端口胶囊 / 连线徽标入口拒绝进入编辑并提示只读；预览请求强制只读", () => {
    const edge = makeEdge(["r1", "out"], ["t1", "image:0"], { region: REGION_ONE });
    const board = boardOf([refNode(), taskNode("t1")], [edge]);
    const h = setup({ board, readOnly: true });
    h.actions.editRegion("t1", { from: edge.from, to: edge.to });
    expect(h.toast).toHaveBeenCalledWith(ARCHIVE_TEXT.readOnly);
    expect(h.showPreview).not.toHaveBeenCalled();

    const req = regionEditRequest(board, BUILTIN_TABLE, ROOT, "t1", { from: edge.from, to: edge.to }, new Set(), true);
    expect(req.kind).toBe("preview");
    if (req.kind === "preview") {
      expect(req.req.edit).toBeUndefined();
      expect(req.req.regionTargets?.[0].status).toBe("locked");
      expect(req.req.regionTargets?.[0].disabledReason).toBe(ARCHIVE_TEXT.readOnly);
    }
  });

  it("结果图层连线的区域预览使用该连线实际引用的图层路径，而非合成图路径", () => {
    const res: ResultNode = {
      id: "res1", type: "result", pos: [0, 0], size: [200, 200], extra: {},
      task_id: "sub1", file: "result.png", path: "2026-12-25/sub1/result.png", layer_count: 2,
      record: {
        model: FLASH, prompt: "p", negative_prompt: "",
        size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, submitted_at: "0",
        layers: [
          { file: "layers/01.png", z_index: 1, bounding_box: [0, 0, 100, 100], name: "背景" },
          { file: "layers/02.png", z_index: 2, bounding_box: [0, 0, 100, 100], name: "前景" },
        ],
      },
    };
    const layerEdge = makeEdge(["res1", "out"], ["t1", "image:0"], { source_layer: 2 });
    const board = boardOf([res, taskNode("t1")], [layerEdge]);
    const resReq = regionEditRequest(board, BUILTIN_TABLE, ROOT, "t1", { from: layerEdge.from, to: layerEdge.to });
    expect(resReq.kind).toBe("preview");
    if (resReq.kind === "preview") {
      expect(resReq.req.absPath).toBe("/root/2026-12-25/sub1/layers/02.png");
      expect(resReq.req.regionTargets?.[0].absPath).toBe("/root/2026-12-25/sub1/layers/02.png");
    }
    const nodeReq = nodePreviewRequest(board, BUILTIN_TABLE, ROOT, "res1");
    expect(nodeReq?.regionTargets?.[0].absPath).toBe("/root/2026-12-25/sub1/layers/02.png");
  });

  it("livePreviewRequest 实时同步预览目标状态，并原样透传视频与无源节点请求", () => {
    const edge = makeEdge(["r1", "out"], ["t1", "image:0"], { region: REGION_ONE });
    const board = boardOf([refNode(), taskNode("t1")], [edge]);
    const initial = nodePreviewRequest(board, BUILTIN_TABLE, ROOT, "r1")!;
    expect(initial.regionTargets?.[0].status).toBe("editable");

    const lockedLive = livePreviewRequest(initial, board, BUILTIN_TABLE, ROOT, new Set(["t1"]), false);
    expect(lockedLive.regionTargets?.[0].status).toBe("locked");

    const readOnlyLive = livePreviewRequest(initial, board, BUILTIN_TABLE, ROOT, new Set(), true);
    expect(readOnlyLive.regionTargets?.[0].disabledReason).toBe(ARCHIVE_TEXT.readOnly);

    const videoReq = nodePreviewRequest(boardOf([videoResultNode()]), BUILTIN_TABLE, ROOT, "v1")!;
    expect(livePreviewRequest(videoReq, board, BUILTIN_TABLE, ROOT, new Set(), false)).toBe(videoReq);

    const noSource: PreviewRequest = { title: "无源", absPath: "/root/x.png" };
    expect(livePreviewRequest(noSource, board, BUILTIN_TABLE, ROOT, new Set(), false)).toBe(noSource);
  });
});
