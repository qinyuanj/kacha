import { describe, expect, it } from "vitest";
import type { Board, BoardEdge, BoardNode, TaskNode } from "./board";
import { BUILTIN_TABLE, findModel, inputImageRuleOf, type CapabilityTable, type ModelCapability } from "./capabilities";
import {
  canConnect,
  chainedEdit,
  chainedSubmission,
  connect,
  removeNodes,
  syncImagePorts,
  disconnect,
  forkPrompt,
  hasDownstreamRecords,
  imageKey,
  imageRuleViolations,
  inputRulesFor,
  layerRelPath,
  moveImagePort,
  nodeImages,
  taskPorts,
} from "./graph";
import { defaultTaskModel } from "./settings";

const SEEDREAM_PRO = "doubao-seedream-5-0-pro-260628";

function node(id: string, type: "prompt" | "reference" | "result"): BoardNode {
  const base = { id, pos: [0, 0] as [number, number], size: [100, 100] as [number, number], extra: {} };
  if (type === "prompt") return { ...base, type, text: "" };
  if (type === "reference") return { ...base, type, path: `${id}.png`, sha256: "0".repeat(64), display_name: `${id}.png` };
  return {
    ...base,
    type,
    task_id: `t-${id}`,
    file: "result.png",
    path: `x/${id}/result.png`,
    layer_count: 0,
    record: { model: "m", prompt: "", negative_prompt: "", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, submitted_at: "" },
  };
}

function task(id: string, model = "qwen-image-3.0-pro", patch: Partial<TaskNode> = {}): TaskNode {
  return {
    id,
    type: "task",
    pos: [0, 0],
    size: [100, 100],
    extra: {},
    model,
    size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
    image_ports: 0,
    layer_decomposition: false,
    transparent_background: false,
    last_submitted: null,
    ...patch,
  };
}

function edge(from: string, fromPort: string, to: string, toPort: string, system = false): BoardEdge {
  return { from: [from, fromPort], to: [to, toPort], source_layer: null, region: null, system, extra: {} };
}

function board(nodes: BoardNode[], edges: BoardEdge[] = []): Board {
  return { format_version: 1, title: "t", viewport: { zoom: 1, x: 0, y: 0 }, nodes, edges, extra: {} };
}

const table = BUILTIN_TABLE;
const conn = (source: string, sourceHandle: string, target: string, targetHandle: string) => ({ source, sourceHandle, target, targetHandle });

function withModel(patch: (m: ModelCapability) => void): CapabilityTable {
  const t = structuredClone(BUILTIN_TABLE);
  const m = structuredClone(t.models[0]);
  m.model_id = "test-model";
  patch(m);
  t.models.push(m);
  return t;
}

describe("连线合法性", () => {
  const b = () => board([node("p", "prompt"), node("r", "reference"), node("res", "result"), task("t"), task("t2")]);

  it("提示词 → 正向 / 负向端口", () => {
    expect(canConnect(b(), table, conn("p", "out", "t", "positive")).ok).toBe(true);
    expect(canConnect(b(), table, conn("p", "out", "t", "negative")).ok).toBe(true);
    expect(canConnect(b(), table, conn("p", "out", "t", "image:0")).ok).toBe(false);
  });

  it("参考图 / 结果 → 图片端口；不能接提示词端口", () => {
    expect(canConnect(b(), table, conn("r", "out", "t", "image:0")).ok).toBe(true);
    expect(canConnect(b(), table, conn("res", "out", "t", "image:0")).ok).toBe(true);
    expect(canConnect(b(), table, conn("r", "out", "t", "positive")).ok).toBe(false);
  });

  it("任务 → 结果不可手连；结果输入端口不可作为目标", () => {
    expect(canConnect(b(), table, conn("t", "result", "res", "in")).ok).toBe(false);
    expect(canConnect(b(), table, conn("p", "out", "res", "in")).ok).toBe(false);
  });

  it("输入端口至多一条", () => {
    const g = b();
    g.edges = connect(g, conn("p", "out", "t", "positive"));
    const second = canConnect(g, table, conn("p", "out", "t", "positive"));
    expect(second).toEqual({ ok: false, reason: "该端口已有连线" });
  });

  it("负向端口只在模型支持时可接", () => {
    const g = board([node("p", "prompt"), task("t", SEEDREAM_PRO)]);
    expect(canConnect(g, table, conn("p", "out", "t", "negative")).ok).toBe(false);
  });

  it("图片端口 Autogrow：只能接下一个空端口，达到上限后不可再接", () => {
    const g = board([node("a", "reference"), node("b", "reference"), node("c", "reference"), node("d", "reference"), task("t")]);
    expect(canConnect(g, table, conn("a", "out", "t", "image:1")).ok).toBe(false);
    for (const id of ["a", "b", "c"]) {
      g.edges = connect(g, conn(id, "out", "t", `image:${g.edges.length}`));
    }
    expect(g.edges.map((e) => e.to[1])).toEqual(["image:0", "image:1", "image:2"]);
    expect(canConnect(g, table, conn("d", "out", "t", "image:3"))).toEqual({ ok: false, reason: "参考图已达模型上限 3 张" });
  });

  it("禁止成环：结果接回产出它的任务链上游", () => {
    const g = board([node("res", "result"), task("t"), task("t2")], [
      edge("t", "result", "res", "in", true),
    ]);
    expect(canConnect(g, table, conn("res", "out", "t", "image:0"))).toEqual({ ok: false, reason: "不能形成环" });
    expect(canConnect(g, table, conn("res", "out", "t2", "image:0")).ok).toBe(true);
  });

  it("未知端口与自连拒绝", () => {
    expect(canConnect(b(), table, conn("p", "out", "t", "bogus")).ok).toBe(false);
    expect(canConnect(b(), table, conn("t", "out", "t", "image:0")).ok).toBe(false);
  });
});

describe("断线与端口重排", () => {
  const three = () => {
    const g = board([node("a", "reference"), node("b", "reference"), node("c", "reference"), task("t")]);
    for (const id of ["a", "b", "c"]) g.edges = connect(g, conn(id, "out", "t", `image:${g.edges.length}`));
    return g;
  };
  const order = (g: Board) =>
    g.edges.filter((e) => e.to[1].startsWith("image:")).sort((x, y) => x.to[1].localeCompare(y.to[1])).map((e) => e.from[0]);

  it("删中间一条后序号紧凑", () => {
    const g = three();
    g.edges = disconnect(g, g.edges.filter((e) => e.from[0] === "b"));
    expect(g.edges.map((e) => [e.from[0], e.to[1]])).toEqual([["a", "image:0"], ["c", "image:1"]]);
  });

  it("系统连线用户不可删", () => {
    const g = board([node("res", "result"), task("t")], [edge("t", "result", "res", "in", true)]);
    expect(disconnect(g, g.edges)).toEqual(g.edges);
  });

  it("拖端口重排：参考图序号 = 端口自上而下顺序", () => {
    const g = three();
    g.edges = moveImagePort(g, "t", 2, 0);
    expect(order(g)).toEqual(["c", "a", "b"]);
    g.edges = moveImagePort(g, "t", 0, 1);
    expect(order(g)).toEqual(["a", "c", "b"]);
  });
});

describe("删除节点", () => {
  it("连带删除相关连线，下游图片端口序号紧凑，image_ports 同步", () => {
    const g = board([node("a", "reference"), node("b", "reference"), task("t")]);
    for (const id of ["a", "b"]) g.edges = connect(g, conn(id, "out", "t", `image:${g.edges.length}`));
    const after = removeNodes(syncImagePorts(g), ["a"]).board;
    expect(after.nodes.map((n) => n.id)).toEqual(["b", "t"]);
    expect(after.edges.map((e) => [e.from[0], e.to[1]])).toEqual([["b", "image:0"]]);
    expect((after.nodes.find((n) => n.id === "t") as TaskNode).image_ports).toBe(1);
  });

  it("被下游引用的结果节点照删：级联断开下游连线并报告断开条数", () => {
    const g = board([node("res", "result"), task("up"), task("t"), task("t2")], [
      edge("up", "result", "res", "in", true),
      edge("res", "out", "t", "image:0"),
      edge("res", "out", "t2", "image:0"),
    ]);
    const r = removeNodes(g, ["res"]);
    expect(r.board.nodes.map((n) => n.id)).toEqual(["up", "t", "t2"]);
    expect(r.board.edges).toEqual([]);
    expect(r).toMatchObject({ removedIds: ["res"], severed: 2 });
  });

  it("删任务节点级联删除其结果列；结果的下游连线一并断开", () => {
    const g = board([node("p", "prompt"), task("up"), node("r1", "result"), node("r2", "result"), node("other", "result"), task("t")], [
      edge("p", "out", "up", "positive"),
      edge("up", "result", "r1", "in", true),
      edge("up", "result", "r2", "in", true),
      edge("r2", "out", "t", "image:0"),
    ]);
    const r = removeNodes(g, ["up"]);
    expect(r.board.nodes.map((n) => n.id)).toEqual(["p", "other", "t"]);
    expect(r.board.edges).toEqual([]);
    // 上游输入线随任务消失不算「断开」；断开 = 通往保留节点的下游连线。
    expect(r).toMatchObject({ removedIds: ["up", "r1", "r2"], severed: 1 });
  });

  it("一同删除的两端之间的连线不算断开", () => {
    const g = board([node("res", "result"), task("t")], [edge("res", "out", "t", "image:0")]);
    expect(removeNodes(g, ["res", "t"])).toMatchObject({ removedIds: ["res", "t"], severed: 0 });
  });

  it("未被引用的结果节点删除：只去掉节点与系统连线，产出任务不受影响", () => {
    const g = board([node("res", "result"), task("t", "qwen-image-3.0-pro", { last_submitted: { task_id: "t-res" } })], [edge("t", "result", "res", "in", true)]);
    const r = removeNodes(g, ["res"]);
    expect(r.board.nodes).toEqual([g.nodes[1]]);
    expect(r.board.edges).toEqual([]);
    expect(r.severed).toBe(0);
  });
});

describe("任务节点露出", () => {
  it("qwen：负向露出、图片端口 = 已接 + 1 空位，上限 3", () => {
    const g = board([node("a", "reference"), task("t")]);
    expect(taskPorts(g, table, "t")).toMatchObject({ negative: true, imageSlots: 1, maxReferences: 3, layerDecomposition: false, transparentBackground: false });
    g.edges = connect(g, conn("a", "out", "t", "image:0"));
    expect(taskPorts(g, table, "t").imageSlots).toBe(2);
  });

  it("负向不支持时不露出；已接的负向线保留端口以便标红", () => {
    const g = board([node("p", "prompt"), task("t", SEEDREAM_PRO)]);
    expect(taskPorts(g, table, "t").negative).toBe(false);
    g.edges.push(edge("p", "out", "t", "negative"));
    expect(taskPorts(g, table, "t").negative).toBe(true);
  });

  it("开关按能力露出；待测不露出", () => {
    const g = board([task("t", SEEDREAM_PRO)]);
    expect(taskPorts(g, table, "t")).toMatchObject({ layerDecomposition: false });
    const t = withModel((m) => {
      m.transparent_background = "supported";
      m.workflows.text_to_image.layer_decomposition = "supported";
    });
    const g2 = board([task("t", "test-model")]);
    expect(taskPorts(g2, t, "t")).toMatchObject({ layerDecomposition: true, transparentBackground: true });
  });

  it("超上限的已接线全部露出端口，不再加空位", () => {
    const refs = ["a", "b", "c", "d"].map((id) => node(id, "reference"));
    const g = board([...refs, task("t")], refs.map((r, i) => edge(r.id, "out", "t", `image:${i}`)));
    expect(taskPorts(g, table, "t").imageSlots).toBe(4);
  });
});

describe("参考图 input_image_rule 校验", () => {
  const rule = BUILTIN_TABLE.models[0].input_image_rule;

  it("合规无提示", () => {
    expect(imageRuleViolations({ format: "png", bytes: 1000, width: 1024, height: 768 }, rule)).toEqual([]);
  });

  it("格式、字节、像素、最短边、宽高比逐项说明", () => {
    expect(imageRuleViolations({ format: "webp", bytes: 11 * 1024 * 1024, width: 3000, height: 300 }, rule)).toEqual([
      "格式 WEBP 不受支持（支持 PNG / JPEG）",
      "文件 11.0 MB 超过上限 10.0 MB",
      "最短边 300 px 小于 384 px",
    ]);
    expect(imageRuleViolations({ format: "png", bytes: 1, width: 4096, height: 4096 }, rule)).toEqual(["总像素 16777216 超过上限 4194304"]);
    const seedream = BUILTIN_TABLE.models[2].input_image_rule;
    expect(imageRuleViolations({ format: "jpeg", bytes: 1, width: 3400, height: 200 }, seedream)).toEqual(["宽高比 17.00 超出 0.06～16.00"]);
  });
});

describe("编辑已提交过的提示词节点：三选", () => {
  const submitted = { task_id: "20260916T000000Z-00000000" };
  /** 提示词 p 正向接 t1（已提交）与 t2（未提交），负向接 t3（已提交）。 */
  function b(): Board {
    const p = { ...(node("p", "prompt") as Extract<BoardNode, { type: "prompt" }>), text: "旧文本", pos: [10, 20] as [number, number], size: [240, 140] as [number, number] };
    return board(
      [p, task("t1", undefined, { last_submitted: submitted }), task("t2"), task("t3", undefined, { last_submitted: submitted })],
      [edge("p", "out", "t1", "positive"), edge("p", "out", "t2", "positive"), edge("p", "out", "t3", "negative")],
    );
  }

  it("下游有执行记录（last_submitted）才需要三选", () => {
    expect(hasDownstreamRecords(b(), "p")).toBe(true);
    const fresh = b();
    fresh.edges = fresh.edges.filter((e) => e.to[0] === "t2");
    expect(hasDownstreamRecords(fresh, "p")).toBe(false);
  });

  it("断开并分叉：旧文本进新提示词节点接回已提交的任务，新文本留在被编辑节点，未提交的任务仍接被编辑节点", () => {
    const next = forkPrompt(b(), "p", { newNodeId: "p-old", text: "新文本" });
    const byId = (id: string) => next.nodes.find((n) => n.id === id);
    // 旧文本在原位新建，被编辑节点让到下方。
    expect(byId("p-old")).toMatchObject({ type: "prompt", text: "旧文本", pos: [10, 20], size: [240, 140] });
    expect(byId("p")).toMatchObject({ type: "prompt", text: "新文本", pos: [10, 184] });
    const from = (task: string) => next.edges.find((e) => e.to[0] === task)?.from[0];
    expect([from("t1"), from("t2"), from("t3")]).toEqual(["p-old", "p", "p-old"]);
    expect(next.edges.find((e) => e.to[0] === "t3")?.to[1]).toBe("negative");
    expect(hasDownstreamRecords(next, "p")).toBe(false);
  });
});

describe("区域指示", () => {
  const REGION = { rects: [[0.1, 0.1, 0.5, 0.5] as [number, number, number, number]], render: "highlight_overlay" as const };

  it("叠加图占名额：2 条用户线（1 条带区域）占满上限 3，拒绝再连、不再给空位", () => {
    const b = board(
      [node("r1", "reference"), node("r2", "reference"), node("r3", "reference"), task("t")],
      [edge("r1", "out", "t", "image:0"), { ...edge("r2", "out", "t", "image:1"), region: REGION }],
    );
    expect(canConnect(b, table, conn("r3", "out", "t", "image:2"))).toEqual({ ok: false, reason: "参考图已达模型上限 3 张" });
    expect(taskPorts(b, table, "t").imageSlots).toBe(2);
  });
});


describe("图层路径与图层键", () => {
  it("图层文件与结果文件同在任务目录下", () => {
    expect(layerRelPath({ path: "2026-09-16/task-x/result.png", file: "result.png" }, "layers/02.jpg")).toBe("2026-09-16/task-x/layers/02.jpg");
  });

  it("底图的键是节点 id，图层的键带序号，两者互不相同", () => {
    expect(imageKey("r", null)).toBe("r");
    expect(imageKey("r", 2)).toBe("r:layer:2");
  });

  it("图片节点的全部图片：参考图只有底图，结果节点底图后按序跟各图层，其余节点没有", () => {
    const res = node("x", "result");
    if (res.type !== "result") throw new Error("unreachable");
    res.record.layers = [{ file: "layers/01.png", z_index: 1, bounding_box: [0, 0, 1, 1] }, { file: "layers/02.jpg", z_index: 2, bounding_box: [0, 0, 1, 1] }];
    expect(nodeImages(res, "/data")).toEqual([
      { key: "x", absPath: "/data/x/x/result.png" },
      { key: "x:layer:1", absPath: "/data/x/x/layers/01.png" },
      { key: "x:layer:2", absPath: "/data/x/x/layers/02.jpg" },
    ]);
    expect(nodeImages(node("x", "result"), "/data")).toEqual([{ key: "x", absPath: "/data/x/x/result.png" }]);
    expect(nodeImages(node("r", "reference"), "/data")).toEqual([{ key: "r", absPath: "/data/r.png" }]);
    expect(nodeImages(node("p", "prompt"), "/data")).toEqual([]);
  });
});

describe("图片节点按哪些模型与场景给输入规则提示", () => {
  const none = { source: "none" } as const;
  const FLASH = "doubao-seedream-5-0-flash-260915";
  const ruleOf = (id: string) => findModel(table, id)!.input_image_rule;

  it("未接线参考图：画板没有最近选择时按新建任务的默认模型 Flash，而非旗舰档第一个", () => {
    const b = board([node("r", "reference")]);
    expect(inputRulesFor(b, table, "r", defaultTaskModel(table, none, b.last_model))).toEqual([ruleOf(FLASH)]);
  });

  it("未接线参考图：画板有最近选择时按该模型", () => {
    const b = { ...board([node("r", "reference")]), last_model: SEEDREAM_PRO };
    expect(inputRulesFor(b, table, "r", defaultTaskModel(table, none, b.last_model))).toEqual([ruleOf(SEEDREAM_PRO)]);
  });

  it("有下游任务的参考图仍按下游任务的模型，去重", () => {
    const b = {
      ...board([node("r", "reference"), task("t1", "qwen-image-3.0-pro"), task("t2", "qwen-image-3.0-pro"), task("t3", SEEDREAM_PRO)], [
        edge("r", "out", "t1", "image:0"),
        edge("r", "out", "t2", "image:0"),
        edge("r", "out", "t3", "image:0"),
      ]),
      last_model: FLASH,
    };
    expect(inputRulesFor(b, table, "r", FLASH)).toEqual([ruleOf("qwen-image-3.0-pro"), ruleOf(SEEDREAM_PRO)]);
  });

  it("结果图只按下游任务提示，没接任务不提示", () => {
    expect(inputRulesFor(board([node("res", "result")]), table, "res", FLASH)).toEqual([]);
    const b = board([node("res", "result"), task("t1", SEEDREAM_PRO)], [edge("res", "out", "t1", "image:0")]);
    expect(inputRulesFor(b, table, "res", FLASH)).toEqual([ruleOf(SEEDREAM_PRO)]);
  });

  it("同一参考图同时连向同模型的普通生成与图层拆分任务时，保留两条场景规则并按模型+场景去重", () => {
    const flash = findModel(table, FLASH)!;
    const genRule = inputImageRuleOf(flash, "image_edit", "generate");
    const splitRule = inputImageRuleOf(flash, "image_edit", "layer_split");
    expect(genRule).not.toEqual(splitRule);

    const forward = board(
      [node("r", "reference"), task("tGen", FLASH), task("tSplit", FLASH, { layer_decomposition: true }), task("tGen2", FLASH)],
      [edge("r", "out", "tGen", "image:0"), edge("r", "out", "tSplit", "image:0"), edge("r", "out", "tGen2", "image:0")],
    );
    expect(inputRulesFor(forward, table, "r", null)).toEqual([genRule, splitRule]);

    const reversed = board(
      [node("r", "reference"), task("tSplit", FLASH, { layer_decomposition: true }), task("tGen", FLASH)],
      [edge("r", "out", "tSplit", "image:0"), edge("r", "out", "tGen", "image:0")],
    );
    expect(inputRulesFor(reversed, table, "r", null)).toEqual([splitRule, genRule]);

    // 未接线参考图无回退模型、未接线结果图、未知下游模型均不误报
    expect(inputRulesFor(board([node("r", "reference")]), table, "r", null)).toEqual([]);
    expect(inputRulesFor(board([node("res", "result")]), table, "res", FLASH)).toEqual([]);
    expect(inputRulesFor(board([node("r", "reference"), task("tUnknown", "missing-model")], [edge("r", "out", "tUnknown", "image:0")]), table, "r", FLASH)).toEqual([]);
  });
});

describe("连线失败原因优先级", () => {
  it("图片名额已满时先报上限；空端口可用后仍拒绝谱系成环", () => {
    const g = board([node("r", "result"), task("t")], [edge("t", "result", "r", "in", true)]);
    const noImages = withModel((m) => { m.workflows.image_edit.max_references = 0; });
    g.nodes[1] = task("t", "test-model");
    expect(canConnect(g, noImages, conn("r", "out", "t", "image:0"))).toEqual({ ok: false, reason: "模型不支持图片编辑" });
    g.nodes[1] = task("t");
    expect(canConnect(g, table, conn("r", "out", "t", "image:0"))).toEqual({ ok: false, reason: "不能形成环" });
  });

  it("提示词端口已有连线时优先报告占用，即使新增连线也会成环", () => {
    const g = board([node("p", "prompt"), task("t")], [edge("p", "out", "t", "positive"), edge("t", "result", "p", "in", true)]);
    expect(canConnect(g, table, conn("p", "out", "t", "positive"))).toEqual({ ok: false, reason: "该端口已有连线" });
  });
});

describe("链式编辑判定（#177）", () => {
  it("图片输入来自结果节点即链式：接参考图、没有输入、只有提示词都不算", () => {
    expect(chainedEdit(board([task("t"), node("x", "result")], [edge("x", "result", "t", "image:0")]), "t")).toBe(true);
    expect(chainedEdit(board([task("t"), node("r", "reference")], [edge("r", "out", "t", "image:0")]), "t")).toBe(false);
    expect(chainedEdit(board([node("p", "prompt"), task("t")], [edge("p", "out", "t", "positive")]), "t")).toBe(false);
    expect(chainedEdit(board([task("t")]), "t")).toBe(false);
  });

  it("结果接在第几张都算：链式是「这一轮的输入里有上一轮的输出」，与序号无关", () => {
    const later = board([task("t"), node("r", "reference"), node("x", "result")], [edge("r", "out", "t", "image:0"), edge("x", "result", "t", "image:1")]);
    expect(chainedEdit(later, "t")).toBe(true);
    // 同一个结果节点接到别的任务不影响本任务
    expect(chainedEdit(later, "t2")).toBe(false);
  });

  it("重新生成按那次提交的参考图来源判定：结果算链式，参考图与叠加图都不算", () => {
    expect(chainedSubmission([{ source: { kind: "reference", path: "refs/a.png", sha256: "a".repeat(64) } }])).toBe(false);
    expect(chainedSubmission([{ source: { kind: "overlay", of: 1 } }])).toBe(false);
    expect(chainedSubmission([{ source: { kind: "reference", path: "refs/a.png", sha256: "a".repeat(64) } }, { source: { kind: "result", task_id: "x", file: "result.png" } }])).toBe(true);
  });
});

describe("图片规则边界", () => {
  const unrestricted = { formats: ["png"], max_bytes: null, min_total_pixels: null, max_total_pixels: null, min_short_edge: null, min_aspect_ratio: null, max_aspect_ratio: null };

  it("尺寸未就绪只检查格式和字节，不根据零边长推断像素或宽高比", () => {
    const rule = { ...unrestricted, max_bytes: 1024 * 1024, min_total_pixels: 100, min_short_edge: 10, max_aspect_ratio: 2 };
    expect(imageRuleViolations({ format: "", bytes: 2 * 1024 * 1024, width: 0, height: 100 }, rule)).toEqual([
      "格式 未知 不受支持（支持 PNG）", "文件 2.0 MB 超过上限 1.0 MB",
    ]);
  });

  it("可单独限定宽高比上下界，提示中无界分别显示 0 和无穷", () => {
    const image = { format: "png", bytes: 1, width: 200, height: 100 };
    expect(imageRuleViolations(image, { ...unrestricted, max_aspect_ratio: 1 })).toEqual(["宽高比 2.00 超出 0～1.00"]);
    expect(imageRuleViolations(image, { ...unrestricted, min_aspect_ratio: 3 })).toEqual(["宽高比 2.00 超出 3.00～∞"]);
    expect(imageRuleViolations(image, unrestricted)).toEqual([]);
  });

  it("等于各上限和下限时合法，低于像素下限仍按顺序给原因", () => {
    const image = { format: "png", bytes: 100, width: 20, height: 10 };
    const rule = { ...unrestricted, max_bytes: 100, min_total_pixels: 200, max_total_pixels: 200, min_short_edge: 10, min_aspect_ratio: 2, max_aspect_ratio: 2 };
    expect(imageRuleViolations(image, rule)).toEqual([]);
    expect(imageRuleViolations(image, { ...rule, min_total_pixels: 201 })).toEqual(["总像素 200 低于下限 201"]);
  });
});
