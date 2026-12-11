import { describe, expect, it } from "vitest";
import {
  BUILTIN_TABLE,
  effectiveTable,
  findModel,
  isVideoModel,
  mediaTypeOf,
  modelsByMediaAndTier,
  parseCapabilityTable,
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
import { newTask } from "./dragCreate";
import { editBoard, type BoardChange } from "./edit";
import { taskPorts } from "./graph";
import { emptyHistory, recordChange, undo } from "./history";
import { addAsReference, continueEditing } from "./iterate";
import { addResultNode } from "./layout";
import { taskParamsSummary } from "./sendSummary";
import { defaultEditModel, defaultTaskModel, PREFERRED_TASK_MODEL } from "./settings";
import { defaultSizeSpec } from "./size";
import { isDirty, snapshotOf } from "./submission";
import { taskView } from "./taskView";
import {
  defaultVideoParams,
  resolvedVideoAspectRatio,
  videoWatermarkFixed,
} from "./video";
import {
  makeTestVideoModelRaw,
  makeTestVideoOverrideJson,
  tableWithTestVideoModels,
  TEST_VIDEO_ECONOMY_ID,
  TEST_VIDEO_MODEL_ID,
} from "./testing/videoCapabilities";

describe("视频能力表 schema、校验与覆盖合并（#281 AC1 / AC5）", () => {
  it("内置上架清单不提前上架未经实测的视频 / HappyWan 模型", () => {
    expect(BUILTIN_TABLE.models.every((m) => mediaTypeOf(m) === "image")).toBe(true);
    expect(BUILTIN_TABLE.models.some((m) => /happywan/i.test(m.model_id) || /happywan/i.test(m.display_name))).toBe(false);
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

  it("非法视频字段校验失败（非法媒体类型、缺 video 对象、非法分辨率档、越界默认时长与快捷档、自动比例冲突）", () => {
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
      ["图片模型不得带 video 字段", { ...BUILTIN_TABLE.models[0], video: makeTestVideoModelRaw().video }],
    ];
    for (const [label, model] of cases) {
      const parsed = parseCapabilityTable({ format_version: 1, models: [model] });
      expect(parsed.ok, `应拒绝：${label}`).toBe(false);
    }
  });
});

describe("分区模型选择器数据与图片模型默认/回落隔离（#281 AC2）", () => {
  it("modelsByMediaAndTier 先按图片 / 视频分区，区内按旗舰 / 经济分组", () => {
    const table = tableWithTestVideoModels();
    const groups = modelsByMediaAndTier(table);
    expect(groups.map((g) => `${g.mediaType}:${g.tier}`)).toEqual([
      "image:flagship",
      "image:economy",
      "video:flagship",
      "video:economy",
    ]);
    expect(groups[2].models.map((m) => m.model_id)).toEqual([TEST_VIDEO_MODEL_ID]);
    expect(groups[3].models.map((m) => m.model_id)).toEqual([TEST_VIDEO_ECONOMY_ID]);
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
