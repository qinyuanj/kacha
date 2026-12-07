import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  BOARD_FORMAT_VERSION,
  findTask,
  DEFAULT_BOARD_TITLE,
  openBoard,
  parseBoard,
  serializeBoard,
  copyTaskIds,
  runCopies,
  taskCount,
  uniqueBoardFileName,
  type Board,
} from "./board";

const sample = (): Board => ({
  format_version: BOARD_FORMAT_VERSION,
  title: "角色设定",
  viewport: { zoom: 1, x: 0, y: 0 },
  nodes: [
    { id: "11111111-1111-4111-8111-111111111111", type: "prompt", pos: [0, 0], size: [240, 120], text: "一只猫", extra: {} },
    {
      id: "22222222-2222-4222-8222-222222222222",
      type: "reference",
      pos: [0, 200],
      size: [200, 220],
      path: "D:/素材/猫.png",
      sha256: "ab".repeat(32),
      display_name: "猫.png",
      extra: {},
    },
    {
      id: "33333333-3333-4333-8333-333333333333",
      type: "task",
      pos: [400, 0],
      size: [300, 320],
      model: "qwen-image-3.0-pro",
      size_spec: { tier: "2K", ratio: "1:1", width: null, height: null },
      image_ports: 1,
      layer_decomposition: false,
      transparent_background: false,
      last_submitted: null,
      extra: {},
    },
  ],
  edges: [
    { from: ["11111111-1111-4111-8111-111111111111", "out"], to: ["33333333-3333-4333-8333-333333333333", "positive"], source_layer: null, region: null, system: false, extra: {} },
    { from: ["22222222-2222-4222-8222-222222222222", "out"], to: ["33333333-3333-4333-8333-333333333333", "image:0"], source_layer: null, region: null, system: false, extra: {} },
  ],
  extra: {},
});

describe("画板文件写出", () => {
  it("UTF-8 缩进 JSON，顶层 format_version 2，连线无 id，不含选中/运行状态", () => {
    const text = serializeBoard(sample());
    expect(text).toContain('\n  "format_version": 2');
    expect(text).toContain("一只猫");
    const raw = JSON.parse(text);
    expect(Object.keys(raw)).toEqual(["format_version", "title", "viewport", "nodes", "edges"]);
    expect(raw.edges[0]).toEqual({
      from: ["11111111-1111-4111-8111-111111111111", "out"],
      to: ["33333333-3333-4333-8333-333333333333", "positive"],
      source_layer: null,
      region: null,
    });
    expect(text).not.toMatch(/"selected"|"status"|"undo"|"id": "[^"]*",\s*"from"/);
  });

  it("系统连线写 system: true", () => {
    const board = sample();
    board.edges.push({ from: ["33333333-3333-4333-8333-333333333333", "result"], to: ["r", "in"], source_layer: null, region: null, system: true, extra: {} });
    const raw = JSON.parse(serializeBoard(board));
    expect(raw.edges[2]).toEqual({ from: ["33333333-3333-4333-8333-333333333333", "result"], to: ["r", "in"], system: true });
  });

  it("参考图的来源画板字段已移除（1.7.0）：旧画板照常打开，写回不再包含", () => {
    // 1.7.0 之前「移出为新画板」会往参考图上写这个键；旧文件里还留着。
    const raw = JSON.parse(serializeBoard(sample()));
    raw.nodes[1].source_board = "大画板";
    const parsed = parseBoard(JSON.stringify(raw));
    expect(parsed.kind).toBe("ok");
    if (parsed.kind !== "ok") return;
    // 认识的键但不读：不能落进 extra，否则旧画板写回时会一直带着这个已移除的字段。
    const node = parsed.board.nodes[1];
    expect(node.type === "reference" ? node.extra : "不是参考图").toEqual({});
    expect(serializeBoard(parsed.board)).not.toContain("source_board");
    // 值坏了也照常打开：这个字段已经没有人读了。
    raw.nodes[1].source_board = 3;
    expect(parseBoard(JSON.stringify(raw)).kind).toBe("ok");
  });

  it("读写往返保持一致", () => {
    const board = sample();
    const parsed = parseBoard(serializeBoard(board));
    expect(parsed).toEqual({ kind: "ok", board });
  });
});

describe("画板级最近模型 last_model", () => {
  it("有值才写出，读入往返保持；缺省为 null", () => {
    expect(JSON.parse(serializeBoard(sample()))).not.toHaveProperty("last_model");
    const withModel = { ...sample(), last_model: "qwen-image-3.0" };
    const text = serializeBoard(withModel);
    expect(JSON.parse(text).last_model).toBe("qwen-image-3.0");
    const parsed = parseBoard(text);
    expect(parsed.kind === "ok" && parsed.board.last_model).toBe("qwen-image-3.0");
    const plain = parseBoard(serializeBoard(sample()));
    expect(plain.kind === "ok" && (plain.board.last_model ?? null)).toBe(null);
    expect(parseBoard(JSON.stringify({ ...JSON.parse(text), last_model: 3 })).kind).toBe("corrupt");
  });
});

describe("画板文件读入", () => {
  it("未知字段读写保留（顶层、节点、连线）", () => {
    const raw = JSON.parse(serializeBoard(sample()));
    raw.future_top = { a: 1 };
    raw.nodes[0].color = "red";
    raw.edges[0].note = "x";
    const parsed = parseBoard(JSON.stringify(raw));
    expect(parsed.kind).toBe("ok");
    if (parsed.kind !== "ok") return;
    const again = JSON.parse(serializeBoard(parsed.board));
    expect(again.future_top).toEqual({ a: 1 });
    expect(again.nodes[0].color).toBe("red");
    expect(again.edges[0].note).toBe("x");
  });

  it("未知类型节点整条保留", () => {
    const raw = JSON.parse(serializeBoard(sample()));
    raw.nodes.push({ id: "u", type: "sticky", pos: [1, 2], size: [3, 4], body: "hi" });
    const parsed = parseBoard(JSON.stringify(raw));
    if (parsed.kind !== "ok") throw new Error(parsed.kind);
    expect(JSON.parse(serializeBoard(parsed.board)).nodes[3]).toEqual({ id: "u", type: "sticky", pos: [1, 2], size: [3, 4], body: "hi" });
  });

  it("更新版本拒绝打开", () => {
    const raw = JSON.parse(serializeBoard(sample()));
    raw.format_version = BOARD_FORMAT_VERSION + 1;
    expect(parseBoard(JSON.stringify(raw))).toEqual({ kind: "newer", version: BOARD_FORMAT_VERSION + 1 });
  });

  it("非 JSON 或结构不对视为损坏", () => {
    expect(parseBoard("{oops").kind).toBe("corrupt");
    expect(parseBoard('{"format_version": 1}').kind).toBe("corrupt");
    expect(parseBoard('{"format_version": "1", "title": "", "nodes": [], "edges": []}').kind).toBe("corrupt");
  });

  it("任务节点的 output_options / layer_size 无效视为损坏，按字段名给原因", () => {
    const badOptions = JSON.parse(serializeBoard(sample()));
    badOptions.nodes[2].output_options = { output_format: "gif", response_format: "url", watermark: false };
    const optionsResult = parseBoard(JSON.stringify(badOptions));
    expect(optionsResult.kind).toBe("corrupt");
    if (optionsResult.kind === "corrupt") expect(optionsResult.reason).toContain("output_options");

    const badSize = JSON.parse(serializeBoard(sample()));
    badSize.nodes[2].layer_size = "3K";
    const sizeResult = parseBoard(JSON.stringify(badSize));
    expect(sizeResult.kind).toBe("corrupt");
    // 期望文案手写：独立于 LAYER_SIZES 的拼接，固定用户看到的原因（防同义反复）。
    if (sizeResult.kind === "corrupt") expect(sizeResult.reason).toBe("layer_size 必须是 1K / 1.5K / 2K / auto");
  });

  it("合法的 output_options / layer_size 读写往返保持", () => {
    const raw = JSON.parse(serializeBoard(sample()));
    raw.nodes[2].output_options = { output_format: "jpeg", response_format: "b64_json", watermark: true };
    raw.nodes[2].layer_size = "1.5K";
    const parsed = parseBoard(JSON.stringify(raw));
    if (parsed.kind !== "ok") throw new Error("应为可读");
    const task = parsed.board.nodes[2];
    expect(task.type === "task" && task.output_options).toEqual({ output_format: "jpeg", response_format: "b64_json", watermark: true });
    expect(task.type === "task" && task.layer_size).toBe("1.5K");
    const round = parseBoard(serializeBoard(parsed.board));
    expect(round.kind).toBe("ok");
  });

  it("份数：旧画板没有该字段按 1 处理；有值时读写往返保持，超过并发上限也不改写", () => {
    const old = parseBoard(serializeBoard(sample()));
    if (old.kind !== "ok") throw new Error("应为可读");
    const oldTask = old.board.nodes[2];
    expect(oldTask.type === "task" && taskCount(oldTask)).toBe(1);
    expect(JSON.parse(serializeBoard(old.board)).nodes[2]).not.toHaveProperty("count");

    const raw = JSON.parse(serializeBoard(sample()));
    raw.nodes[2].count = 25;
    const parsed = parseBoard(JSON.stringify(raw));
    if (parsed.kind !== "ok") throw new Error("应为可读");
    const task = parsed.board.nodes[2];
    expect(task.type === "task" && task.count).toBe(25);
    expect(task.type === "task" && taskCount(task)).toBe(25);
    expect(task.type === "task" && task.extra).toEqual({});
    expect(JSON.parse(serializeBoard(parsed.board)).nodes[2].count).toBe(25);
  });

  it("实际份数为 min(份数, 并发上限)，不改写画板上的份数", () => {
    const task = sample().nodes[2];
    if (task.type !== "task") throw new Error("应为任务节点");
    expect(runCopies(task, 3)).toEqual({ set: 1, actual: 1 });
    expect(runCopies({ ...task, count: 5 }, 3)).toEqual({ set: 5, actual: 3 });
    expect(runCopies({ ...task, count: 2 }, 3)).toEqual({ set: 2, actual: 2 });
  });

  it("copy_task_ids 读取：缺失或不是数组为空，非字符串项丢弃", () => {
    expect(copyTaskIds(null)).toEqual([]);
    expect(copyTaskIds({ task_id: "a" })).toEqual([]);
    expect(copyTaskIds({ copy_task_ids: "a" })).toEqual([]);
    expect(copyTaskIds({ copy_task_ids: ["a", 1, null, "b"] })).toEqual(["a", "b"]);
  });

  it("份数不是正整数视为损坏，按字段名给原因", () => {
    for (const bad of [0, -1, 1.5, "2", null]) {
      const raw = JSON.parse(serializeBoard(sample()));
      raw.nodes[2].count = bad;
      const r = parseBoard(JSON.stringify(raw));
      expect(r.kind).toBe("corrupt");
      if (r.kind === "corrupt") expect(r.reason).toContain("count");
    }
  });

  it("手写夹具画板含结果节点可读入", () => {
    const text = readFileSync(new URL("../../fixtures/user-root/画板/结果节点夹具.ugcboard.json", import.meta.url), "utf8");
    const parsed = parseBoard(text);
    if (parsed.kind !== "ok") throw new Error(parsed.kind);
    const result = parsed.board.nodes.find((n) => n.type === "result");
    expect(result).toMatchObject({ type: "result", file: "result.png", record: { model: "qwen-image-3.0-pro" } });
  });
});

describe("已移除的阶段与定稿（format_version 2）", () => {
  // 旧格式画板手写：独立于 serializeBoard，固定 v1 文件的真实形状（防同义反复）。
  const V1 = JSON.stringify({
    format_version: 1,
    title: "旧画板",
    viewport: { zoom: 1, x: 0, y: 0 },
    nodes: [
      { id: "r", type: "result", pos: [0, 0], size: [240, 240], task_id: "20260916T091500Z-3f9c2a1b", file: "result.png", path: "2026-09-16/20260916T091500Z-3f9c2a1b/result.png", layer_count: 0, record: { model: "m", prompt: "", negative_prompt: "", size_spec: { tier: null, ratio: null, width: null, height: null }, submitted_at: "2026-09-16T09:15:00Z" } },
    ],
    edges: [],
  });

  it("旧版本画板读入后写回，格式版本升为 2", () => {
    const parsed = parseBoard(V1);
    if (parsed.kind !== "ok") throw new Error(parsed.kind);
    expect(JSON.parse(serializeBoard(parsed.board)).format_version).toBe(2);
    expect(BOARD_FORMAT_VERSION).toBe(2);
  });

  // 1.7.0 移除了阶段与定稿：旧画板里还留着这两个键，照常打开，写回不再包含。
  // 手写夹具：v2 时代真实写出来的形状，独立于 serializeBoard（防同义反复）。
  const LEGACY = JSON.stringify({
    format_version: 2,
    title: "旧画板",
    viewport: { zoom: 1, x: 0, y: 0 },
    nodes: [
      { id: "r", type: "result", pos: [0, 0], size: [240, 240], task_id: "20260916T091500Z-3f9c2a1b", file: "result.png", path: "2026-09-16/20260916T091500Z-3f9c2a1b/result.png", layer_count: 0, final: true, record: { model: "m", prompt: "", negative_prompt: "", size_spec: { tier: null, ratio: null, width: null, height: null }, submitted_at: "2026-09-16T09:15:00Z" } },
    ],
    edges: [],
    stages: [{ id: "s1", name: "第一轮", nodes: ["r"], collapsed: true, color: "blue" }],
  });

  it("旧画板照常打开：写回不再包含阶段与定稿", () => {
    const parsed = parseBoard(LEGACY);
    expect(parsed.kind).toBe("ok");
    if (parsed.kind !== "ok") return;
    const text = serializeBoard(parsed.board);
    expect(text).not.toContain("stages");
    expect(text).not.toContain("final");
    const again = JSON.parse(text);
    expect(again).not.toHaveProperty("stages");
    expect(again.nodes[0]).not.toHaveProperty("final");
    expect(again.format_version).toBe(2);
  });

  it("阶段与定稿是认识的键：不落进未知字段，值坏了也不影响打开", () => {
    const raw = JSON.parse(LEGACY);
    raw.nodes[0].final = "yes";
    raw.stages = { any: "thing" };
    const parsed = parseBoard(JSON.stringify(raw));
    expect(parsed.kind).toBe("ok");
    if (parsed.kind !== "ok") return;
    // 认识的键被丢弃，不进 extra——否则下一次保存会把它们原样写回来。
    const node = parsed.board.nodes[0];
    expect(node.type === "result" ? node.extra : "不是结果节点").toEqual({});
    expect(parsed.board.extra).toEqual({});
    const again = JSON.parse(serializeBoard(parsed.board));
    expect(again).not.toHaveProperty("stages");
    expect(again.nodes[0]).not.toHaveProperty("final");
  });
});

describe("主文件损坏回退 .bak", () => {
  const good = serializeBoard(sample());

  it("主文件完好直接用", () => {
    expect(openBoard(good, "{bad")).toMatchObject({ kind: "ok", recoveredFromBak: false });
  });

  it("主文件损坏且 .bak 完好 → 用 .bak 并标记", () => {
    expect(openBoard("{bad", good)).toMatchObject({ kind: "ok", recoveredFromBak: true });
  });

  it("主文件缺失但 .bak 在 → 回退", () => {
    expect(openBoard(null, good)).toMatchObject({ kind: "ok", recoveredFromBak: true });
  });

  it("都坏 → 损坏", () => {
    expect(openBoard("{bad", null).kind).toBe("corrupt");
  });

  it("主文件是更新版本 → 拒开，不回退 .bak", () => {
    const newer = good.replace(/"format_version": \d+/, '"format_version": 99');
    expect(openBoard(newer, good)).toEqual({ kind: "newer", version: 99 });
  });
});

describe("文件名由标题派生", () => {
  it("去掉非法字符与首尾空白、结尾点", () => {
    expect(uniqueBoardFileName('角色/设定:<v2>?*"|\\ ', [])).toBe("角色设定v2.ugcboard.json");
    expect(uniqueBoardFileName("草稿..", [])).toBe("草稿.ugcboard.json");
  });

  it("去完为空时用默认标题；Windows 保留名加下划线", () => {
    expect(uniqueBoardFileName("///", [])).toBe(`${DEFAULT_BOARD_TITLE}.ugcboard.json`);
    expect(uniqueBoardFileName("con", [])).toBe("con_.ugcboard.json");
  });

  it("重名加 (2)、(3)，大小写不敏感，排除自身", () => {
    expect(uniqueBoardFileName("未命名画板", [])).toBe("未命名画板.ugcboard.json");
    expect(uniqueBoardFileName("未命名画板", ["未命名画板.ugcboard.json"])).toBe("未命名画板 (2).ugcboard.json");
    expect(uniqueBoardFileName("Cat", ["cat.ugcboard.json", "Cat (2).ugcboard.json"])).toBe("Cat (3).ugcboard.json");
    expect(uniqueBoardFileName("Cat", ["Cat.ugcboard.json"], "Cat.ugcboard.json")).toBe("Cat.ugcboard.json");
  });
});

describe("画板任务身份查找", () => {
  it("只返回匹配的任务节点；其他类型或不存在的身份为空，保持节点引用", () => {
    const board = sample();
    expect(findTask(board, board.nodes[2].id)).toBe(board.nodes[2]);
    expect(findTask(board, board.nodes[0].id)).toBeUndefined();
    expect(findTask(board, "missing")).toBeUndefined();
  });
});

describe("任务节点的 prompt_options 与 optimize_prompt_mode 持久化与校验", () => {
  it("合法值读写往返保持，局部缺省字段补 true，不落入 extra", () => {
    const raw = JSON.parse(serializeBoard(sample()));
    raw.nodes[2].prompt_options = { reference_note: false, chain_phrase: false };
    raw.nodes[2].optimize_prompt_mode = "fast";
    const parsed = parseBoard(JSON.stringify(raw));
    if (parsed.kind !== "ok") throw new Error("应为可读");
    const task = parsed.board.nodes[2];
    expect(task.type === "task" && task.prompt_options).toEqual({
      reference_note: false,
      chain_phrase: false,
      region_phrases: true,
      chained_opaque_background: true,
      normalize_image_ref: true,
    });
    expect(task.type === "task" && task.optimize_prompt_mode).toBe("fast");
    expect(task.type === "task" && task.extra).toEqual({});
    const round = parseBoard(serializeBoard(parsed.board));
    expect(round).toEqual(parsed);
  });

  it("非法 prompt_options 或 optimize_prompt_mode 视为损坏并指出字段名", () => {
    const badObj = JSON.parse(serializeBoard(sample()));
    badObj.nodes[2].prompt_options = "raw";
    const r1 = parseBoard(JSON.stringify(badObj));
    expect(r1.kind).toBe("corrupt");
    if (r1.kind === "corrupt") expect(r1.reason).toContain("prompt_options");

    const badBool = JSON.parse(serializeBoard(sample()));
    badBool.nodes[2].prompt_options = { reference_note: "no" };
    const r2 = parseBoard(JSON.stringify(badBool));
    expect(r2.kind).toBe("corrupt");
    if (r2.kind === "corrupt") expect(r2.reason).toContain("prompt_options.reference_note");

    const badOpt = JSON.parse(serializeBoard(sample()));
    badOpt.nodes[2].optimize_prompt_mode = "ultra";
    const r3 = parseBoard(JSON.stringify(badOpt));
    expect(r3.kind).toBe("corrupt");
    if (r3.kind === "corrupt") expect(r3.reason).toContain("optimize_prompt_mode");
  });
});
