import { describe, expect, it } from "vitest";
import {
  BUILTIN_TABLE,
  effectiveTable,
  findModel,
  isVideoModel,
  mediaTypeOf,
  modelsByMediaAndTier,
  parseCapabilityTable,
  speedVariantPair,
  untestedCapabilities,
} from "./capabilities";
import {
  findTask,
  isVideoResult,
  newBoard,
  parseBoard,
  resultMediaType,
  serializeBoard,
  taskCount,
  type Board,
  type ResultNode,
  type TaskNode,
} from "./board";
import { cardDropConnection, newTask } from "./dragCreate";
import { editBoard, type BoardChange } from "./edit";
import {
  canConnect,
  FIRST_FRAME_PORT,
  IMAGE_PORT_PREFIX,
  imageEdges,
  keyframeEdges,
  LAST_FRAME_PORT,
  taskPorts,
} from "./graph";
import { emptyHistory, recordChange, undo } from "./history";
import { addAsReference, continueEditing } from "./iterate";
import { addResultNode } from "./layout";
import { connectablePorts, edgeKind } from "./ports";
import { planSend } from "./sendPlan";
import { taskParamsSummary } from "./sendSummary";
import { defaultEditModel, defaultTaskModel, PREFERRED_TASK_MODEL } from "./settings";
import { defaultSizeSpec } from "./size";
import { buildConfirmItems, isDirty, runDispatch, snapshotOf } from "./submission";
import { sendPlanOf, submissionBlockers, taskView } from "./taskView";
import {
  defaultVideoParams,
  resolvedVideoAspectRatio,
  videoWatermarkFixed,
} from "./video";
import { modelSwitchConflict, videoModeSwitchConflict } from "./videoSwitch";
import {
  makeTestVideoModelRaw,
  makeTestVideoOverrideJson,
  tableWithTestVideoModels,
  TEST_VIDEO_ECONOMY_ID,
  TEST_VIDEO_MODEL_ID,
} from "./testing/videoCapabilities";
import { registerTestVideoProtocol } from "./testing/videoProtocol";

describe("视频能力表 schema、校验与覆盖合并（#281 AC1 / AC5）", () => {
  it("内置上架清单仅上架实测准入的 happywan-prime 与 happywan，且 happywan-prime 声明为 happywan 的极速变体", () => {
    const videos = BUILTIN_TABLE.models.filter((m) => mediaTypeOf(m) === "video");
    expect(videos.map((m) => m.model_id)).toEqual(["happywan-prime", "happywan"]);
    const videoIds = new Set(videos.map((m) => m.model_id));
    expect(BUILTIN_TABLE.models.filter((m) => !videoIds.has(m.model_id)).every((m) => mediaTypeOf(m) === "image")).toBe(true);

    const fromBase = speedVariantPair(BUILTIN_TABLE, "happywan");
    expect(fromBase?.base.model_id).toBe("happywan");
    expect(fromBase?.fast.model_id).toBe("happywan-prime");
    expect(fromBase?.isFast).toBe(false);

    const fromFast = speedVariantPair(BUILTIN_TABLE, "happywan-prime");
    expect(fromFast?.base.model_id).toBe("happywan");
    expect(fromFast?.fast.model_id).toBe("happywan-prime");
    expect(fromFast?.isFast).toBe(true);

    expect(speedVariantPair(BUILTIN_TABLE, PREFERRED_TASK_MODEL)).toBeNull();
  });

  it("支持解析显式 video 能力条目，并保持覆盖合并与图片缺省兼容", () => {
    const overrideText = makeTestVideoOverrideJson([
      makeTestVideoModelRaw({
        video: {
          supports_remote_cancel: "untested",
          audio: { supported: "untested", default: true },
        },
      }),
    ]);
    const { table, error } = effectiveTable(overrideText);
    expect(error).toBeNull();

    const videoModel = findModel(table, TEST_VIDEO_MODEL_ID);
    expect(videoModel).toBeDefined();
    expect(isVideoModel(videoModel)).toBe(true);
    expect(videoModel!.video!.resolutions).toEqual(["480P", "720P", "1080P"]);
    expect(videoModel!.video!.duration).toEqual({ min: 2, max: 45, supports_auto: true, default: 5, presets: [5, 10, 15] });
    expect(videoModel!.video!.watermark_fixed).toBe(false);
    expect(videoModel!.video!.max_references).toBe(4);
    expect(videoModel!.video!.supports_remote_cancel).toBe("untested");
    expect(untestedCapabilities(videoModel!)).toEqual(expect.arrayContaining(["原生音频", "远端取消"]));

    // 既有内置图片模型保持存在且缺省为 image
    const imageModel = findModel(table, "qwen-image-3.0-pro");
    expect(imageModel).toBeDefined();
    expect(mediaTypeOf(imageModel!)).toBe("image");
    expect(isVideoModel(imageModel)).toBe(false);

    // 覆盖合并：同 model_id 整条替换
    const second = effectiveTable(
      makeTestVideoOverrideJson([
        makeTestVideoModelRaw({
          display_name: "HappyWan 覆盖名",
          video: { default_resolution: "1080P" },
        }),
      ]),
    );
    expect(second.error).toBeNull();
    expect(findModel(second.table, TEST_VIDEO_MODEL_ID)?.display_name).toBe("HappyWan 覆盖名");
    expect(findModel(second.table, TEST_VIDEO_MODEL_ID)?.video?.default_resolution).toBe("1080P");
  });

  it("非法视频字段校验失败（非法媒体类型、缺 video 对象、非法分辨率档、越界默认时长与快捷档、自动宽高比冲突）", () => {
    const cases: [string, Record<string, unknown>][] = [
      ["非法 media_type", makeTestVideoModelRaw({ media_type: "audio" })],
      ["video 缺失", { ...makeTestVideoModelRaw(), video: undefined }],
      ["非法分辨率档", makeTestVideoModelRaw({ video: { resolutions: ["720P", "999P"] } })],
      ["默认分辨率不在集合内", makeTestVideoModelRaw({ video: { resolutions: ["480P", "720P"], default_resolution: "1080P" } })],
      ["越界默认时长", makeTestVideoModelRaw({ video: { duration: { min: 2, max: 15, supports_auto: true, default: 20, presets: [5, 10] } } })],
      ["默认 auto 但不支持自动时长", makeTestVideoModelRaw({ video: { duration: { min: 2, max: 15, supports_auto: false, default: "auto", presets: [5] } } })],
      ["越界时长快捷档", makeTestVideoModelRaw({ video: { duration: { min: 2, max: 15, supports_auto: true, default: 5, presets: [5, 30] } } })],
      ["默认 auto 宽高比但未开启 supports_auto_ratio", makeTestVideoModelRaw({ video: { supports_auto_ratio: false, default_ratio: "auto" } })],
      ["fallback_ratio 不在 ratios 内", makeTestVideoModelRaw({ video: { ratios: ["16:9", "1:1"], fallback_ratio: "9:16" } })],
      ["非法工作流名称", makeTestVideoModelRaw({ video: { workflows: ["text_to_video", "invalid_wf"] } })],
      ["多参考工作流但 max_references 为 0", makeTestVideoModelRaw({ video: { workflows: ["multi_reference"], max_references: 0 } })],
      ["watermark_fixed 非布尔", makeTestVideoModelRaw({ video: { watermark_fixed: "false" } })],
      ["supports_remote_cancel 非三态", makeTestVideoModelRaw({ video: { supports_remote_cancel: "yes" } })],
      ["speed_variant_of 空字符串", makeTestVideoModelRaw({ speed_variant_of: "" })],
      ["speed_variant_of 指向自身", makeTestVideoModelRaw({ speed_variant_of: TEST_VIDEO_MODEL_ID })],
      ["图片模型不得带 video 字段", { ...BUILTIN_TABLE.models[0], video: makeTestVideoModelRaw().video }],
    ];
    for (const [label, model] of cases) {
      const parsed = parseCapabilityTable({ format_version: 1, models: [model] });
      expect(parsed.ok, `应拒绝：${label}`).toBe(false);
    }
  });
});

describe("分区模型选择器数据与图片模型默认/回落隔离（#281 AC2）", () => {
  it("modelsByMediaAndTier 先按图片 / 视频分区：图片按旗舰 / 经济分组，视频合并为单一「视频」分组", () => {
    const table = tableWithTestVideoModels();
    const groups = modelsByMediaAndTier(table);
    expect(groups.map((g) => g.label)).toEqual([
      "图片 · 旗舰",
      "图片 · 经济",
      "视频",
    ]);
    expect(groups[2].tier).toBeNull();
    expect(groups[2].models.map((m) => m.model_id)).toEqual([
      "happywan-prime",
      TEST_VIDEO_MODEL_ID,
      "happywan",
      TEST_VIDEO_ECONOMY_ID,
    ]);

    const imageOnly = modelsByMediaAndTier({
      ...BUILTIN_TABLE,
      models: BUILTIN_TABLE.models.filter((m) => mediaTypeOf(m) === "image"),
    });
    expect(imageOnly.map((g) => g.label)).toEqual(["图片 · 旗舰", "图片 · 经济"]);
  });

  it("新建生成任务与图片迭代动作默认与回落只选用图片模型，不继承或误切视频模型", () => {
    const table = tableWithTestVideoModels();
    const discovery = {
      source: "live" as const,
      ids: [TEST_VIDEO_MODEL_ID, TEST_VIDEO_ECONOMY_ID, PREFERRED_TASK_MODEL, "qwen-image-3.0-pro"],
      fetchedAt: "2026-01-01T00:00:00Z",
    };

    // last_model 为视频模型时，defaultTaskModel / defaultEditModel / newTask 全部回落图片模型
    expect(defaultTaskModel(table, discovery, TEST_VIDEO_MODEL_ID)).toBe(PREFERRED_TASK_MODEL);
    const editModel = defaultEditModel(table, discovery, TEST_VIDEO_MODEL_ID);
    expect(editModel).not.toBeNull();
    expect(isVideoModel(editModel!)).toBe(false);

    // 即使 discovery 只有视频模型，defaultTaskModel 与 defaultEditModel 也不选用视频模型
    const videoOnlyDiscovery = { source: "live" as const, ids: [TEST_VIDEO_MODEL_ID], fetchedAt: "2026-01-01T00:00:00Z" };
    expect(defaultTaskModel(table, videoOnlyDiscovery, TEST_VIDEO_MODEL_ID)).toBe(PREFERRED_TASK_MODEL);
    const fallbackEdit = defaultEditModel(table, videoOnlyDiscovery, TEST_VIDEO_MODEL_ID);
    expect(fallbackEdit).not.toBeNull();
    expect(isVideoModel(fallbackEdit!)).toBe(false);

    const boardWithVideoLast: Board = { ...newBoard("画板"), last_model: TEST_VIDEO_MODEL_ID };
    const created = newTask(boardWithVideoLast, table, discovery, "t1", [0, 0]);
    expect(created.ok).toBe(true);
    if (!created.ok) return;
    const taskNode = created.board.nodes.find((n) => n.id === "t1");
    expect(taskNode?.type === "task" && taskNode.model).toBe(PREFERRED_TASK_MODEL);
    expect(taskNode?.type === "task" && taskNode.video).toBeUndefined();

    // 把任务切换到视频模型后，不把视频模型写入 board.last_model
    let seq = 0;
    const switched = editBoard(
      created.board,
      { kind: "setModel", taskId: "t1", model: TEST_VIDEO_MODEL_ID },
      { table, discovery, locked: new Set(), imageSize: () => undefined, newId: () => `n${++seq}` },
    );
    expect(switched.board.last_model).toBe(PREFERRED_TASK_MODEL);

    // 对图片结果节点执行「以此继续编辑」，即便其源任务已切换为视频模型，也只选图片模型
    const imgModel = findModel(table, PREFERRED_TASK_MODEL)!;
    const withResult = addResultNode(switched.board, {
      id: "res1",
      taskId: "t1",
      submittedTaskId: "sub1",
      file: "result.png",
      path: "2026-01-01/sub1/result.png",
      record: {
        model: PREFERRED_TASK_MODEL,
        prompt: "猫",
        negative_prompt: "",
        size_spec: defaultSizeSpec(imgModel.workflows.text_to_image.size_rule),
        submitted_at: "2026-01-01T00:00:00Z",
      },
    });
    const ce = continueEditing(withResult, table, discovery, ["res1"], "res1", { taskId: "t2", promptId: "p2" });
    expect(ce.ok).toBe(true);
    if (!ce.ok) return;
    const nextTask = ce.board.nodes.find((n) => n.id === "t2");
    expect(nextTask?.type === "task" && !isVideoModel(findModel(table, nextTask.model))).toBe(true);
  });
});

describe("画板视频任务与结果媒体模型序列化往返与旧画板兼容（#281 AC3）", () => {
  it("视频任务节点与视频结果节点往返序列化保留全部字段与未知字段，非视频节点不落入视频字段", () => {
    const imgModel = findModel(BUILTIN_TABLE, PREFERRED_TASK_MODEL)!;
    const sizeSpec = defaultSizeSpec(imgModel.workflows.text_to_image.size_rule);
    const board: Board = {
      ...newBoard("混合画板"),
      nodes: [
        {
          id: "t_img",
          type: "task",
          pos: [0, 0],
          size: [260, 200],
          extra: { future_task_key: "keep-me" },
          model: PREFERRED_TASK_MODEL,
          size_spec: sizeSpec,
          image_ports: 0,
          layer_decomposition: false,
          transparent_background: false,
          last_submitted: null,
        },
        {
          id: "t_vid",
          type: "task",
          pos: [300, 0],
          size: [260, 220],
          extra: { future_vid_task: 1 },
          model: TEST_VIDEO_MODEL_ID,
          size_spec: sizeSpec,
          image_ports: 0,
          layer_decomposition: false,
          transparent_background: false,
          video: {
            mode: "keyframe",
            resolution: "720P",
            aspect_ratio: "auto",
            duration: 5,
            audio: true,
            future_video_param: "preserved",
          },
          last_submitted: null,
        },
        {
          id: "r_legacy",
          type: "result",
          pos: [0, 300],
          size: [240, 240],
          extra: { future_result_key: true },
          task_id: "sub_img",
          file: "result.png",
          path: "2026-01-01/sub_img/result.png",
          layer_count: 0,
          record: {
            model: PREFERRED_TASK_MODEL,
            prompt: "旧图片结果",
            negative_prompt: "",
            size_spec: sizeSpec,
            submitted_at: "2026-01-01T00:00:00Z",
          },
        },
        {
          id: "r_vid",
          type: "result",
          pos: [300, 300],
          size: [240, 135],
          extra: { future_vid_result: "ok" },
          task_id: "sub_vid",
          file: "result.mp4",
          path: "2026-01-01/sub_vid/result.mp4",
          layer_count: 0,
          media_type: "video",
          poster: "2026-01-01/sub_vid/poster.jpg",
          video: {
            duration_sec: 5,
            resolution: "1280x720",
            has_poster: true,
            future_meta: "stay",
          },
          record: {
            model: TEST_VIDEO_MODEL_ID,
            prompt: "海浪拍岸",
            negative_prompt: "",
            size_spec: sizeSpec,
            submitted_at: "2026-01-01T00:00:00Z",
          },
        },
      ],
    };

    const json = serializeBoard(board);
    const raw = JSON.parse(json) as { nodes: Record<string, unknown>[] };
    // 非视频任务节点不落入 video 字段；既有图片结果节点不落入 media_type / poster / video
    expect("video" in raw.nodes[0]).toBe(false);
    expect("media_type" in raw.nodes[2]).toBe(false);
    expect("poster" in raw.nodes[2]).toBe(false);
    expect("video" in raw.nodes[2]).toBe(false);

    const parsed = parseBoard(json);
    expect(parsed.kind).toBe("ok");
    if (parsed.kind !== "ok") return;

    const tImg = parsed.board.nodes[0] as TaskNode;
    const tVid = parsed.board.nodes[1] as TaskNode;
    const rLegacy = parsed.board.nodes[2] as ResultNode;
    const rVid = parsed.board.nodes[3] as ResultNode;

    expect(tImg.video).toBeUndefined();
    expect(tImg.extra).toEqual({ future_task_key: "keep-me" });

    expect(tVid.video).toEqual({
      mode: "keyframe",
      resolution: "720P",
      aspect_ratio: "auto",
      duration: 5,
      audio: true,
      future_video_param: "preserved",
    });
    expect(tVid.extra).toEqual({ future_vid_task: 1 });

    expect(resultMediaType(rLegacy)).toBe("image");
    expect(isVideoResult(rLegacy)).toBe(false);
    expect(rLegacy.media_type).toBeUndefined();
    expect(rLegacy.extra).toEqual({ future_result_key: true });

    expect(resultMediaType(rVid)).toBe("video");
    expect(isVideoResult(rVid)).toBe(true);
    expect(rVid.poster).toBe("2026-01-01/sub_vid/poster.jpg");
    expect(rVid.video).toEqual({
      duration_sec: 5,
      resolution: "1280x720",
      has_poster: true,
      future_meta: "stay",
    });
    expect(rVid.extra).toEqual({ future_vid_result: "ok" });

    // 视频结果节点不参与图片迭代动作
    const table = tableWithTestVideoModels();
    const discovery = { source: "live" as const, ids: [PREFERRED_TASK_MODEL, TEST_VIDEO_MODEL_ID], fetchedAt: "2026-01-01T00:00:00Z" };
    expect(continueEditing(parsed.board, table, discovery, ["r_vid"], "r_vid", { taskId: "x", promptId: "y" }).ok).toBe(false);
    expect(addAsReference(parsed.board, table, "r_vid", "t_img").ok).toBe(false);
  });

  it("非法视频任务参数或非法结果媒体类型判为损坏", () => {
    const imgModel = findModel(BUILTIN_TABLE, PREFERRED_TASK_MODEL)!;
    const base = newBoard("坏画板");
    const sizeSpec = defaultSizeSpec(imgModel.workflows.text_to_image.size_rule);
    const badTask = {
      ...base,
      nodes: [
        {
          id: "t1",
          type: "task",
          pos: [0, 0],
          size: [200, 200],
          model: TEST_VIDEO_MODEL_ID,
          size_spec: sizeSpec,
          image_ports: 0,
          layer_decomposition: false,
          transparent_background: false,
          video: { mode: "unknown_mode", resolution: "720P", aspect_ratio: "16:9", duration: 5, audio: true },
          last_submitted: null,
        },
      ],
    };
    expect(parseBoard(JSON.stringify(badTask)).kind).toBe("corrupt");

    const badResult = {
      ...base,
      nodes: [
        {
          id: "r1",
          type: "result",
          pos: [0, 0],
          size: [200, 200],
          task_id: "s1",
          file: "a.mp4",
          path: "a.mp4",
          layer_count: 0,
          media_type: "audio",
          record: { model: TEST_VIDEO_MODEL_ID, prompt: "hi", negative_prompt: "", size_spec: sizeSpec, submitted_at: "2026-01-01T00:00:00Z" },
        },
      ],
    };
    expect(parseBoard(JSON.stringify(badResult)).kind).toBe("corrupt");
  });
});

describe("视频模型安全默认参数、参数编辑、端口与视图（#281 AC3 / AC4）", () => {
  it("图片任务切为视频模型应用安全默认参数并清图片专属字段，切回图片清除 video 字段", () => {
    const table = tableWithTestVideoModels();
    const discovery = {
      source: "live" as const,
      ids: [PREFERRED_TASK_MODEL, TEST_VIDEO_MODEL_ID, TEST_VIDEO_ECONOMY_ID],
      fetchedAt: "2026-01-01T00:00:00Z",
    };
    let seq = 0;
    const env = { table, discovery, locked: new Set<string>(), imageSize: () => undefined, newId: () => `id${++seq}` };
    let b = newBoard("视频默认");
    const run = (c: BoardChange) => {
      b = editBoard(b, c, env).board;
    };
    run({ kind: "newPrompt", at: [0, 0] });
    const pId = b.nodes[0].id;
    run({ kind: "editPrompt", promptId: pId, text: "夕阳下的海岸线" });
    run({ kind: "newTask", at: [300, 0], promptId: pId });
    const tId = b.nodes[1].id;
    run({ kind: "setCount", taskId: tId, count: 4 });
    run({ kind: "setTaskFlag", taskId: tId, flag: "layer_decomposition", value: true });
    run({ kind: "setTaskFlag", taskId: tId, flag: "transparent_background", value: true });
    run({ kind: "setOutputOptions", taskId: tId, options: { response_format: "url", output_format: "jpeg", watermark: true } });

    // 切换到视频模型
    run({ kind: "setModel", taskId: tId, model: TEST_VIDEO_MODEL_ID });
    const vTask = findTask(b, tId)!;
    const vModel = findModel(table, TEST_VIDEO_MODEL_ID)!;
    expect(vTask.video).toEqual({
      mode: "keyframe",
      resolution: "720P",
      aspect_ratio: "auto",
      duration: 5,
      audio: true,
    });
    expect(resolvedVideoAspectRatio(vModel.video!, vTask.video!, false)).toBe("16:9");
    expect(resolvedVideoAspectRatio(vModel.video!, vTask.video!, true)).toBe("auto");
    expect(videoWatermarkFixed(vModel.video!)).toBe(false);
    expect(taskCount(vTask)).toBe(1);
    expect(vTask.count).toBeUndefined();
    expect(vTask.layer_decomposition).toBe(false);
    expect(vTask.transparent_background).toBe(false);
    expect(vTask.output_options).toBeUndefined();

    // 端口自动隐藏图片专属开关，开放视频参考图与负向端口
    const ports = taskPorts(b, table, tId);
    expect(ports.layerDecomposition).toBe(false);
    expect(ports.transparentBackground).toBe(false);
    expect(ports.negative).toBe(true);
    expect(ports.maxReferences).toBe(4);

    // 摘要包含安全默认值（720P、无图自动解析 16:9、5s、原生音频、无水印）
    expect(taskParamsSummary(vTask, vModel, { hasImages: false, chained: false, hasRegions: false })).toBe(
      "720P · 16:9 · 5s · 原生音频 · 无水印",
    );

    // taskView 不报图片 size_rule / imageEdit 错误
    const view = taskView(b, table, tId, { missingNodes: new Set(), alphaByNode: new Map(), discovery, concurrency: 4 })!;
    expect(view.reasons.filter((r) => r.kind !== "requestShapeMissing")).toEqual([]);
    expect(view.size).toBeNull();
    expect(view.ratioUnsupported).toBe(false);

    // 切回图片模型：彻底移除 video 字段
    run({ kind: "setModel", taskId: tId, model: PREFERRED_TASK_MODEL });
    expect(findTask(b, tId)!.video).toBeUndefined();
    expect("video" in findTask(b, tId)!).toBe(false);
  });

  it("支持切换分辨率档、宽高比、时长（整秒与自动）、原生音频开关，且受撤销栈与锁定保护", () => {
    const table = tableWithTestVideoModels([
      makeTestVideoModelRaw({
        model_id: "video-narrow-test",
        display_name: "窄范围视频（测试）",
        tier: "economy",
        video: {
          resolutions: ["480P", "720P"],
          default_resolution: "720P",
          duration: { min: 2, max: 10, supports_auto: false, default: 5, presets: [5, 10] },
          audio: { supported: "unsupported", default: false },
        },
      }),
    ]);
    const discovery = {
      source: "live" as const,
      ids: [PREFERRED_TASK_MODEL, TEST_VIDEO_MODEL_ID, "video-narrow-test"],
      fetchedAt: "2026-01-01T00:00:00Z",
    };
    let seq = 0;
    const env = { table, discovery, locked: new Set<string>(), imageSize: () => undefined, newId: () => `v${++seq}` };
    let b = newBoard("视频参数编辑");
    let h = emptyHistory();
    const run = (c: BoardChange) => {
      const r = editBoard(b, c, env);
      if (r.step) h = recordChange(h, b, r.step, 1000);
      b = r.board;
      return r;
    };
    run({ kind: "newPrompt", at: [0, 0] });
    const pId = b.nodes[0].id;
    run({ kind: "editPrompt", promptId: pId, text: "小猫奔跑" });
    run({ kind: "newTask", at: [280, 0], promptId: pId });
    const tId = b.nodes[1].id;
    run({ kind: "setModel", taskId: tId, model: TEST_VIDEO_MODEL_ID });

    // 修改分辨率、宽高比、时长（快捷/整秒/自动）、音频开关
    run({ kind: "setVideoParams", taskId: tId, patch: { resolution: "1080P", aspect_ratio: "9:16", duration: 15, audio: false } });
    expect(findTask(b, tId)!.video).toMatchObject({ resolution: "1080P", aspect_ratio: "9:16", duration: 15, audio: false });

    // 写入提交快照后修改视频参数立即变脏
    const snap = snapshotOf(b, table, tId)!;
    run({ kind: "submitted", taskId: tId, lastSubmitted: { ...snap, task_id: "sub_v1" } });
    expect(isDirty(b, table, tId)).toBe(false);
    run({ kind: "setVideoParams", taskId: tId, patch: { duration: "auto" } });
    expect(findTask(b, tId)!.video!.duration).toBe("auto");
    expect(isDirty(b, table, tId)).toBe(true);

    // 撤销恢复到 15s
    const undone = undo(h, b, new Set());
    expect(undone).not.toBeNull();
    expect(findTask(undone!.board, tId)!.video!.duration).toBe(15);

    // 锁定期间修改视频参数被拒绝
    const lockedRes = editBoard(b, { kind: "setVideoParams", taskId: tId, patch: { resolution: "480P" } }, { ...env, locked: new Set([tId]) });
    expect(lockedRes.board).toBe(b);
    expect(lockedRes.hint).toBeTruthy();

    // 视频 -> 视频切换：越界分辨率(1080P)、不支持的 auto 时长、不支持的音频自动归一化回安全默认
    run({ kind: "setModel", taskId: tId, model: "video-narrow-test" });
    const narrowed = findTask(b, tId)!.video!;
    expect(narrowed.resolution).toBe("720P");
    expect(narrowed.duration).toBe(5);
    expect(narrowed.audio).toBe(false);

    // 越界视频参数在 taskView 标红
    const brokenBoard: Board = {
      ...b,
      nodes: b.nodes.map((n) => (n.id === tId && n.type === "task" ? { ...n, video: { ...defaultVideoParams(findModel(table, "video-narrow-test")!.video!), duration: 40 } } : n)),
    };
    const brokenView = taskView(brokenBoard, table, tId, { missingNodes: new Set(), alphaByNode: new Map(), discovery, concurrency: 4 })!;
    expect(brokenView.reasons.some((r) => r.kind === "sizeUnsupported" && r.text.includes("40 秒"))).toBe(true);
  });
});

describe("视频输入模式互斥端口、切模式确认与发送计划（#282）", () => {
  const sampleImage = (name: string) => ({
    path: `refs/${name}.png`,
    sha256: `sha-${name}`,
    display_name: `${name}.png`,
    width: 1280,
    height: 720,
  });

  function setupVideoHarness(extraRaw: Parameters<typeof tableWithTestVideoModels>[0] = []) {
    const table = tableWithTestVideoModels(extraRaw);
    const ids = [
      PREFERRED_TASK_MODEL,
      TEST_VIDEO_MODEL_ID,
      TEST_VIDEO_ECONOMY_ID,
      ...extraRaw.map((m) => String(m.model_id)),
    ];
    const discovery = { source: "live" as const, ids, fetchedAt: "2026-01-01T00:00:00Z" };
    let seq = 0;
    const env = { table, discovery, locked: new Set<string>(), imageSize: () => undefined, newId: () => `v282_${++seq}` };
    let board = newBoard("视频输入模式测试");
    let history = emptyHistory();
    const run = (change: BoardChange) => {
      const r = editBoard(board, change, env);
      if (r.step) history = recordChange(history, board, r.step, 1000);
      board = r.board;
      return r;
    };
    run({ kind: "newPrompt", at: [0, 0] });
    const promptId = board.nodes[0].id;
    run({ kind: "editPrompt", promptId, text: "海面日出慢镜头推进" });
    run({ kind: "newTask", at: [300, 0], promptId });
    const taskId = board.nodes[1].id;
    run({ kind: "setModel", taskId, model: TEST_VIDEO_MODEL_ID });
    const addRef = (name: string) => {
      run({ kind: "addReferences", images: [sampleImage(name)], at: [0, 120], attach: null });
      return board.nodes[board.nodes.length - 1].id;
    };
    return {
      table,
      discovery,
      env,
      promptId,
      taskId,
      addRef,
      run,
      get board() {
        return board;
      },
      set board(next: Board) {
        board = next;
      },
      undoLast() {
        const res = undo(history, board, new Set());
        if (res) {
          board = res.board;
          history = res.history;
        }
        return res;
      },
    };
  }

  it("keyframe 与 multi_reference 端口各自独立露出、支持文生视频，且严格互斥", () => {
    const ctx = setupVideoHarness();
    const r1 = ctx.addRef("first");
    const r2 = ctx.addRef("last");
    const r3 = ctx.addRef("extra");

    // 默认 keyframe 模式：无图即文生视频，仅露出首帧/尾帧端口，不露出 image:0
    const kfPorts = taskPorts(ctx.board, ctx.table, ctx.taskId);
    expect(kfPorts.videoMode).toBe("keyframe");
    expect(kfPorts.keyframePorts).toBe(true);
    expect(kfPorts.imageSlots).toBe(0);
    expect(sendPlanOf(ctx.board, ctx.table, ctx.taskId)?.videoWorkflow).toBe("text_to_video");

    const litKf = connectablePorts(ctx.board, { nodeId: r1, handleId: "out", type: "source" }, (c) => canConnect(ctx.board, ctx.table, c).ok);
    expect(litKf.has(`${ctx.taskId}|${FIRST_FRAME_PORT}`)).toBe(true);
    expect(litKf.has(`${ctx.taskId}|${LAST_FRAME_PORT}`)).toBe(true);
    expect(litKf.has(`${ctx.taskId}|${IMAGE_PORT_PREFIX}0`)).toBe(false);

    // keyframe 模式禁止连 image:0
    expect(canConnect(ctx.board, ctx.table, { source: r1, sourceHandle: "out", target: ctx.taskId, targetHandle: `${IMAGE_PORT_PREFIX}0` }).ok).toBe(false);

    // 仅尾帧合法
    ctx.run({ kind: "connect", connection: { source: r2, sourceHandle: "out", target: ctx.taskId, targetHandle: LAST_FRAME_PORT } });
    expect(keyframeEdges(ctx.board, ctx.taskId).map((e) => e.to[1])).toEqual([LAST_FRAME_PORT]);
    expect(sendPlanOf(ctx.board, ctx.table, ctx.taskId)?.videoWorkflow).toBe("keyframe");

    // 拖到卡片上自动落入空闲首帧端口，形成首尾帧组合
    const cardDrop = cardDropConnection(ctx.board, ctx.table, { nodeId: r1, handleId: "out", type: "source" }, ctx.taskId, new Set());
    expect(cardDrop).toEqual({
      ok: true,
      connection: { source: r1, sourceHandle: "out", target: ctx.taskId, targetHandle: FIRST_FRAME_PORT },
    });
    ctx.run({ kind: "connect", connection: { source: r1, sourceHandle: "out", target: ctx.taskId, targetHandle: FIRST_FRAME_PORT } });
    expect(keyframeEdges(ctx.board, ctx.taskId).map((e) => e.to[1])).toEqual([FIRST_FRAME_PORT, LAST_FRAME_PORT]);
    expect(edgeKind(keyframeEdges(ctx.board, ctx.taskId)[0])).toBe("image");

    // 首尾帧已满且仍禁止连 image:0
    expect(canConnect(ctx.board, ctx.table, { source: r3, sourceHandle: "out", target: ctx.taskId, targetHandle: FIRST_FRAME_PORT }).ok).toBe(false);
    expect(canConnect(ctx.board, ctx.table, { source: r3, sourceHandle: "out", target: ctx.taskId, targetHandle: `${IMAGE_PORT_PREFIX}0` }).ok).toBe(false);

    // 互换或更改关键帧触发脏判据
    const snap = snapshotOf(ctx.board, ctx.table, ctx.taskId)!;
    ctx.run({ kind: "submitted", taskId: ctx.taskId, lastSubmitted: { ...snap, task_id: "sub_kf_1" } });
    expect(isDirty(ctx.board, ctx.table, ctx.taskId)).toBe(false);
    const firstEdge = keyframeEdges(ctx.board, ctx.taskId)[0];
    ctx.run({ kind: "delete", nodes: [], edges: [{ from: firstEdge.from, to: firstEdge.to }], cancelled: [] });
    expect(isDirty(ctx.board, ctx.table, ctx.taskId)).toBe(true);

    // 切换到 multi_reference（先清空剩余尾帧线）：仅露出有序参考图端口，禁止连首尾帧
    const lastEdge = keyframeEdges(ctx.board, ctx.taskId)[0];
    ctx.run({ kind: "delete", nodes: [], edges: [{ from: lastEdge.from, to: lastEdge.to }], cancelled: [] });
    ctx.run({ kind: "setVideoParams", taskId: ctx.taskId, patch: { mode: "multi_reference" } });
    const mrPorts = taskPorts(ctx.board, ctx.table, ctx.taskId);
    expect(mrPorts.videoMode).toBe("multi_reference");
    expect(mrPorts.keyframePorts).toBe(false);
    expect(mrPorts.imageSlots).toBe(1);
    expect(sendPlanOf(ctx.board, ctx.table, ctx.taskId)?.videoWorkflow).toBe("text_to_video");
    expect(canConnect(ctx.board, ctx.table, { source: r1, sourceHandle: "out", target: ctx.taskId, targetHandle: FIRST_FRAME_PORT }).ok).toBe(false);

    // 按 max_references 上限（4）接入有序参考图
    const r4 = ctx.addRef("fourth");
    const r5 = ctx.addRef("fifth");
    for (const [idx, refId] of [r1, r2, r3, r4].entries()) {
      ctx.run({ kind: "connect", connection: { source: refId, sourceHandle: "out", target: ctx.taskId, targetHandle: `${IMAGE_PORT_PREFIX}${idx}` } });
    }
    expect(imageEdges(ctx.board, ctx.taskId)).toHaveLength(4);
    expect(taskPorts(ctx.board, ctx.table, ctx.taskId).imageSlots).toBe(4);
    expect(canConnect(ctx.board, ctx.table, { source: r5, sourceHandle: "out", target: ctx.taskId, targetHandle: `${IMAGE_PORT_PREFIX}4` }).ok).toBe(false);
    expect(sendPlanOf(ctx.board, ctx.table, ctx.taskId)?.videoWorkflow).toBe("multi_reference");

    // 异常手工混连的画板也由 taskView / submissionBlockers 标红拦截
    const hacked: Board = {
      ...ctx.board,
      edges: [
        ...ctx.board.edges,
        { from: [r5, "out"], to: [ctx.taskId, FIRST_FRAME_PORT], source_layer: null, region: null, system: false, extra: {} },
      ],
    };
    expect(submissionBlockers(hacked, ctx.table, ctx.taskId).some((r) => r.kind === "videoPortsConflict")).toBe(true);
  });

  it("切模式或切不兼容模型检测冲突，未确认保持原样，确认后原子断开并支持单步撤销", () => {
    const ctx = setupVideoHarness([
      makeTestVideoModelRaw({
        model_id: "video-kf-only",
        display_name: "仅首尾帧视频（测试）",
        tier: "economy",
        video: { workflows: ["text_to_video", "keyframe"], max_references: 2 },
      }),
      makeTestVideoModelRaw({
        model_id: "video-mr-cap2",
        display_name: "双参考视频（测试）",
        tier: "economy",
        video: { workflows: ["text_to_video", "multi_reference"], max_references: 2 },
      }),
    ]);
    const r1 = ctx.addRef("k1");
    const r2 = ctx.addRef("k2");
    const r3 = ctx.addRef("k3");

    // 1. keyframe 已连首帧 + 尾帧 -> 切 multi_reference
    ctx.run({ kind: "connect", connection: { source: r1, sourceHandle: "out", target: ctx.taskId, targetHandle: FIRST_FRAME_PORT } });
    ctx.run({ kind: "connect", connection: { source: r2, sourceHandle: "out", target: ctx.taskId, targetHandle: LAST_FRAME_PORT } });
    const modeConflict = videoModeSwitchConflict(ctx.board, ctx.table, ctx.taskId, "multi_reference");
    expect(modeConflict?.edges).toHaveLength(2);
    expect(modeConflict?.message).toContain("首帧、尾帧");

    // 未确认（不带 disconnectConflicts）拒绝切换，原模式与原连线不变
    const refused = ctx.run({ kind: "setVideoParams", taskId: ctx.taskId, patch: { mode: "multi_reference" } });
    expect(refused.step).toBeNull();
    expect(refused.hint).toContain("首帧、尾帧");
    expect(findTask(ctx.board, ctx.taskId)!.video!.mode).toBe("keyframe");
    expect(keyframeEdges(ctx.board, ctx.taskId)).toHaveLength(2);

    // 确认后原子断开冲突连线并完成切换，单步撤销恢复原模式与全部原连线
    const switched = ctx.run({ kind: "setVideoParams", taskId: ctx.taskId, patch: { mode: "multi_reference" }, disconnectConflicts: true });
    expect(switched.step).not.toBeNull();
    expect(findTask(ctx.board, ctx.taskId)!.video!.mode).toBe("multi_reference");
    expect(keyframeEdges(ctx.board, ctx.taskId)).toHaveLength(0);

    ctx.undoLast();
    expect(findTask(ctx.board, ctx.taskId)!.video!.mode).toBe("keyframe");
    expect(keyframeEdges(ctx.board, ctx.taskId)).toHaveLength(2);

    // 2. keyframe 已连首帧 + 尾帧 -> 切回图片模型（不兼容首尾帧端口）
    const toImageConflict = modelSwitchConflict(ctx.board, ctx.table, ctx.taskId, PREFERRED_TASK_MODEL);
    expect(toImageConflict?.edges).toHaveLength(2);
    const refusedImg = ctx.run({ kind: "setModel", taskId: ctx.taskId, model: PREFERRED_TASK_MODEL });
    expect(refusedImg.step).toBeNull();
    expect(findTask(ctx.board, ctx.taskId)!.model).toBe(TEST_VIDEO_MODEL_ID);
    expect(keyframeEdges(ctx.board, ctx.taskId)).toHaveLength(2);

    ctx.run({ kind: "setModel", taskId: ctx.taskId, model: PREFERRED_TASK_MODEL, disconnectConflicts: true });
    expect(findTask(ctx.board, ctx.taskId)!.model).toBe(PREFERRED_TASK_MODEL);
    expect(keyframeEdges(ctx.board, ctx.taskId)).toHaveLength(0);

    // 3. 图片任务已连 3 张参考图 -> 切默认 keyframe 视频模型（互斥冲突）
    for (const [i, id] of [r1, r2, r3].entries()) {
      ctx.run({ kind: "connect", connection: { source: id, sourceHandle: "out", target: ctx.taskId, targetHandle: `${IMAGE_PORT_PREFIX}${i}` } });
    }
    const imgToVideoConflict = modelSwitchConflict(ctx.board, ctx.table, ctx.taskId, TEST_VIDEO_MODEL_ID);
    expect(imgToVideoConflict?.edges).toHaveLength(3);
    expect(imgToVideoConflict?.message).toContain("图1、图2、图3");
    expect(ctx.run({ kind: "setModel", taskId: ctx.taskId, model: TEST_VIDEO_MODEL_ID }).step).toBeNull();

    // 4. 图片任务已连 3 张参考图 -> 切到仅支持 multi_reference 上限 2 的视频模型（仅断开超限的第 3 张）
    const capConflict = modelSwitchConflict(ctx.board, ctx.table, ctx.taskId, "video-mr-cap2");
    expect(capConflict?.edges).toHaveLength(1);
    expect(capConflict?.message).toContain("图3");
    ctx.run({ kind: "setModel", taskId: ctx.taskId, model: "video-mr-cap2", disconnectConflicts: true });
    expect(findTask(ctx.board, ctx.taskId)!.model).toBe("video-mr-cap2");
    expect(findTask(ctx.board, ctx.taskId)!.video!.mode).toBe("multi_reference");
    expect(imageEdges(ctx.board, ctx.taskId)).toHaveLength(2);

    // 5. multi_reference（2 张图）-> 切到仅支持 keyframe 的视频模型
    const mrToKfConflict = modelSwitchConflict(ctx.board, ctx.table, ctx.taskId, "video-kf-only");
    expect(mrToKfConflict?.edges).toHaveLength(2);
    ctx.run({ kind: "setModel", taskId: ctx.taskId, model: "video-kf-only", disconnectConflicts: true });
    expect(findTask(ctx.board, ctx.taskId)!.video!.mode).toBe("keyframe");
    expect(imageEdges(ctx.board, ctx.taskId)).toHaveLength(0);
  });

  it("正向提示词未连或为空时，即使已接入关键帧或参考图也持续标示未就绪并阻止提交", () => {
    const ctx = setupVideoHarness();
    const r1 = ctx.addRef("frame1");
    ctx.run({ kind: "connect", connection: { source: r1, sourceHandle: "out", target: ctx.taskId, targetHandle: FIRST_FRAME_PORT } });
    const facts = { missingNodes: new Set<string>(), alphaByNode: new Map<string, boolean>(), discovery: ctx.discovery, concurrency: 4 };

    // 正向提示词置空
    ctx.run({ kind: "editPrompt", promptId: ctx.promptId, text: "   " });
    const emptyView = taskView(ctx.board, ctx.table, ctx.taskId, facts)!;
    expect(emptyView.reasons.some((r) => r.kind === "positiveEmpty" && r.category === "notReady")).toBe(true);
    const emptyDispatch = runDispatch(buildConfirmItems(ctx.board, ctx.table, [ctx.taskId], facts));
    expect(emptyDispatch.kind).toBe("toast");

    // 断开正向提示词连线
    const posEdge = ctx.board.edges.find((e) => e.to[0] === ctx.taskId && e.to[1] === "positive")!;
    ctx.run({ kind: "delete", nodes: [], edges: [{ from: posEdge.from, to: posEdge.to }], cancelled: [] });
    const missingView = taskView(ctx.board, ctx.table, ctx.taskId, facts)!;
    expect(missingView.reasons.some((r) => r.kind === "positiveMissing" && r.category === "notReady")).toBe(true);
    const missingDispatch = runDispatch(buildConfirmItems(ctx.board, ctx.table, [ctx.taskId], facts));
    expect(missingDispatch.kind).toBe("toast");

    // 切到多参考并接入参考图，依然报未就绪
    ctx.run({ kind: "setVideoParams", taskId: ctx.taskId, patch: { mode: "multi_reference" }, disconnectConflicts: true });
    ctx.run({ kind: "connect", connection: { source: r1, sourceHandle: "out", target: ctx.taskId, targetHandle: `${IMAGE_PORT_PREFIX}0` } });
    const mrView = taskView(ctx.board, ctx.table, ctx.taskId, facts)!;
    expect(mrView.reasons.some((r) => r.kind === "positiveMissing" && r.category === "notReady")).toBe(true);
  });

  it("视频发送计划跳过图片编辑前后缀、按原生/内联规则处理负向，且仅在 multi_reference 校验图N", () => {
    const ctx = setupVideoHarness([
      makeTestVideoModelRaw({
        model_id: "video-inline-neg",
        display_name: "无原生负向视频（测试）",
        tier: "economy",
        video: { supports_negative_prompt: "unsupported" },
      }),
    ]);
    const r1 = ctx.addRef("s1");
    const r2 = ctx.addRef("s2");
    ctx.run({ kind: "newPrompt", at: [0, 80] });
    const negId = ctx.board.nodes[ctx.board.nodes.length - 1].id;
    ctx.run({ kind: "editPrompt", promptId: negId, text: "模糊, 水印" });
    ctx.run({ kind: "connect", connection: { source: negId, sourceHandle: "out", target: ctx.taskId, targetHandle: "negative" } });

    // keyframe 模式：接首帧与尾帧，正文不加参考图说明/链式句/区域句，也不要求出现图N（即使提到图3也不报错）
    ctx.run({ kind: "connect", connection: { source: r1, sourceHandle: "out", target: ctx.taskId, targetHandle: FIRST_FRAME_PORT } });
    ctx.run({ kind: "connect", connection: { source: r2, sourceHandle: "out", target: ctx.taskId, targetHandle: LAST_FRAME_PORT } });
    ctx.run({ kind: "editPrompt", promptId: ctx.promptId, text: "镜头从海岸推进到灯塔，不要参考图3样式" });

    const kfPlan = sendPlanOf(ctx.board, ctx.table, ctx.taskId)!;
    expect(kfPlan.videoWorkflow).toBe("keyframe");
    expect(kfPlan.text).toBe("镜头从海岸推进到灯塔，不要参考图3样式");
    expect(kfPlan.text).not.toContain("本次提供");
    expect(kfPlan.text).not.toContain("保持未编辑区域完全不变");
    expect(kfPlan.nativeNegativePrompt).toBe("模糊, 水印");
    expect(kfPlan.negativeInlined).toBe(false);
    expect(kfPlan.referenceProblems).toEqual({ issues: [], warnings: [], unreferenced: [] });

    // 无原生负向字段模型：端到端验证允许连线 → 可运行无阻断 → sendPlanOf 内联拼入发送文本
    const cleanupProtocol = registerTestVideoProtocol();
    try {
      const inlineCtx = setupVideoHarness([
        makeTestVideoModelRaw({
          model_id: "video-inline-neg",
          display_name: "无原生负向视频（测试）",
          tier: "economy",
          video: { supports_negative_prompt: "unsupported" },
        }),
      ]);
      inlineCtx.run({ kind: "setModel", taskId: inlineCtx.taskId, model: "video-inline-neg" });
      const inlineModel = findModel(inlineCtx.table, "video-inline-neg")!;
      expect(taskPorts(inlineCtx.board, inlineCtx.table, inlineCtx.taskId).negative).toBe(true);

      inlineCtx.run({ kind: "newPrompt", at: [0, 80] });
      const inlineNegId = inlineCtx.board.nodes[inlineCtx.board.nodes.length - 1].id;
      inlineCtx.run({ kind: "editPrompt", promptId: inlineNegId, text: "闪烁, 畸变" });
      expect(
        canConnect(inlineCtx.board, inlineCtx.table, {
          source: inlineNegId,
          sourceHandle: "out",
          target: inlineCtx.taskId,
          targetHandle: "negative",
        }),
      ).toEqual({ ok: true });
      inlineCtx.run({ kind: "connect", connection: { source: inlineNegId, sourceHandle: "out", target: inlineCtx.taskId, targetHandle: "negative" } });
      inlineCtx.run({ kind: "editPrompt", promptId: inlineCtx.promptId, text: "清晨森林微风" });

      const inlineFacts = { missingNodes: new Set<string>(), alphaByNode: new Map<string, boolean>(), discovery: inlineCtx.discovery, concurrency: 2 };
      const inlineView = taskView(inlineCtx.board, inlineCtx.table, inlineCtx.taskId, inlineFacts)!;
      expect(inlineView.reasons).toEqual([]);

      const zhInline = sendPlanOf(inlineCtx.board, inlineCtx.table, inlineCtx.taskId)!;
      expect(zhInline.negativeInlined).toBe(true);
      expect(zhInline.nativeNegativePrompt).toBeNull();
      expect(zhInline.text).toBe("清晨森林微风\n避免出现：闪烁, 畸变");

      const enInline = planSend(inlineModel, [], "Ocean waves at sunset", "blurry, watermark", { videoMode: "keyframe", keyframeCount: 1 });
      expect(enInline.text).toBe("Ocean waves at sunset\nAvoid: blurry, watermark");
    } finally {
      cleanupProtocol();
    }

    // multi_reference 模式：跳过图片编辑前后缀，仅校验图N越界与未引用
    ctx.run({ kind: "setVideoParams", taskId: ctx.taskId, patch: { mode: "multi_reference" }, disconnectConflicts: true });
    ctx.run({ kind: "connect", connection: { source: r1, sourceHandle: "out", target: ctx.taskId, targetHandle: `${IMAGE_PORT_PREFIX}0` } });
    ctx.run({ kind: "connect", connection: { source: r2, sourceHandle: "out", target: ctx.taskId, targetHandle: `${IMAGE_PORT_PREFIX}1` } });
    ctx.run({ kind: "editPrompt", promptId: ctx.promptId, text: "让 @图1 的人物走到图3的场景里" });

    const mrPlan = sendPlanOf(ctx.board, ctx.table, ctx.taskId)!;
    expect(mrPlan.videoWorkflow).toBe("multi_reference");
    expect(mrPlan.text).toBe("让 图1 的人物走到图3的场景里");
    expect(mrPlan.text).not.toContain("本次提供");
    expect(mrPlan.text).not.toContain("保持未编辑区域完全不变");
    expect(mrPlan.referenceProblems.issues).toEqual(["提示词引用了图3，但只接了 2 张参考图"]);
    expect(mrPlan.referenceProblems.unreferenced).toEqual([2]);
    expect(mrPlan.referenceProblems.warnings).toHaveLength(1);
  });

  it("视频任务二次确认携带份数（含并发截断）、单条时长与一致发送文本，单任务提交也必须确认", () => {
    const cleanupProtocol = registerTestVideoProtocol();
    try {
      const ctx = setupVideoHarness();
      const r1 = ctx.addRef("kf");
      ctx.run({ kind: "connect", connection: { source: r1, sourceHandle: "out", target: ctx.taskId, targetHandle: FIRST_FRAME_PORT } });
      ctx.run({ kind: "setCount", taskId: ctx.taskId, count: 4 });
      ctx.run({ kind: "setVideoParams", taskId: ctx.taskId, patch: { duration: 15 } });

      const facts = { missingNodes: new Set<string>(), alphaByNode: new Map<string, boolean>(), discovery: ctx.discovery, concurrency: 2 };
      const items = buildConfirmItems(ctx.board, ctx.table, [ctx.taskId], facts);
      expect(items).toHaveLength(1);
      const [item] = items;
      expect(item.video).toEqual({
        mode: "keyframe",
        modeLabel: "首尾帧",
        durationLabel: "15s",
        copiesSet: 4,
        copiesActual: 2,
        inputSummary: "仅首帧",
      });
      expect(item.paramsSummary).toContain("自动宽高比");
      expect(item.send?.text).toBe("海面日出慢镜头推进");

      // 即使单个干净任务且无截断（concurrency: 4、count: 1），视频任务在请求形态就绪后也必须弹出二次确认
      ctx.run({ kind: "setCount", taskId: ctx.taskId, count: 1 });
      const cleanItems = buildConfirmItems(ctx.board, ctx.table, [ctx.taskId], { ...facts, concurrency: 4 });
      expect(cleanItems[0].warnings).toEqual([]);
      // 测试协议已注册：无阻断、无警告的单条视频任务仍进入二次确认而非静默直接提交
      expect(cleanItems[0].reasons).toEqual([]);
      expect(runDispatch(cleanItems)).toEqual({ kind: "confirm" });

      // 未接入的 request_shape 依然按 requestShapeMissing 阻断并返回 toast
      const unimplementedTable = tableWithTestVideoModels([
        makeTestVideoModelRaw({ model_id: "unimplemented-video-test", display_name: "未接入视频", request_shape: "future_video_shape" }),
      ]);
      const unimplementedBoard = {
        ...ctx.board,
        nodes: ctx.board.nodes.map((n) => (n.id === ctx.taskId && n.type === "task" ? { ...n, model: "unimplemented-video-test" } : n)),
      };
      const blockedItems = buildConfirmItems(unimplementedBoard, unimplementedTable, [ctx.taskId], {
        ...facts,
        concurrency: 4,
        discovery: { ids: ["unimplemented-video-test"], source: "live", fetchedAt: "2026-04-16T00:00:00Z" },
      });
      expect(blockedItems[0].reasons.map((r) => r.kind)).toEqual(["requestShapeMissing"]);
      expect(runDispatch(blockedItems).kind).toBe("toast");
    } finally {
      cleanupProtocol();
    }
  });
});
