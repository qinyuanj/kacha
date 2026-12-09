import { describe, expect, it } from "vitest";
import type { Board, BoardEdge, BoardNode, TaskNode } from "./board";
import { BUILTIN_TABLE } from "./capabilities";
import { LOCKED_HINT } from "./iterate";
import { clampMenuPosition, menuItems, selectionForMenu, type MenuFacts } from "./contextMenu";

const SPEC_2K = { tier: "2K", ratio: "16:9", width: null, height: null };

function board(nodes: BoardNode[] = [], edges: BoardEdge[] = []): Board {
  return { format_version: 1, title: "t", viewport: { zoom: 1, x: 0, y: 0 }, nodes, edges, extra: {} };
}

function facts(patch: Partial<MenuFacts> = {}): MenuFacts {
  return { board: board(), table: BUILTIN_TABLE, selected: new Set(), locked: new Set(), expanded: new Set(), undoLabel: null, redoLabel: null, ...patch };
}

/** 分隔线记作 "---" 一行。 */
const summary = (items: ReturnType<typeof menuItems>) => items.flatMap((i) => [...(i.separatorBefore ? ["---"] : []), [i.action, i.label, i.disabledReason]]);

describe("空白处菜单", () => {
  it("给出新建三项与粘贴；撤销 / 重做在顶部工具栏，导出画板包在标签页", () => {
    const items = menuItems({ kind: "pane" }, facts({ undoLabel: "移动 2 个节点", redoLabel: "新建提示词" }));
    expect(summary(items)).toEqual([
      ["newPrompt", "新建提示词", null],
      ["newTask", "新建生成任务", null],
      ["addReferences", "添加参考图…", null],
      "---",
      ["paste", "粘贴", null],
    ]);
  });
});

function reference(id: string): BoardNode {
  return { id, type: "reference", pos: [0, 0], size: [200, 220], extra: {}, path: `${id}.png`, sha256: "0".repeat(64), display_name: `${id}.png` };
}

function result(id: string): BoardNode {
  return {
    id,
    type: "result",
    pos: [0, 0],
    size: [220, 300],
    extra: {},
    task_id: `t-${id}`,
    file: "result.png",
    path: `x/${id}/result.png`,
    layer_count: 0,
    record: { model: "qwen-image-3.0", prompt: "", negative_prompt: "", size_spec: SPEC_2K, submitted_at: "" },
  };
}

function task(id: string, patch: Partial<TaskNode> = {}): TaskNode {
  return {
    id,
    type: "task",
    pos: [0, 0],
    size: [280, 260],
    extra: {},
    model: "qwen-image-3.0",
    size_spec: SPEC_2K,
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

describe("图片节点菜单", () => {
  it("参考图：复制 / 放大预览 / 另存为 / 删除", () => {
    const b = board([reference("r")]);
    expect(summary(menuItems({ kind: "node", nodeId: "r" }, facts({ board: b, selected: new Set(["r"]) })))).toEqual([
      ["copy", "复制", null],
      "---",
      ["preview", "放大预览", null],
      ["saveAs", "另存为…", null],
      "---",
      ["delete", "删除", null],
    ]);
  });

  it("结果（父任务已删除）：不展示无效的加为参考图与生成变体", () => {
    const b = board([result("res")]);
    expect(summary(menuItems({ kind: "node", nodeId: "res" }, facts({ board: b, selected: new Set(["res"]) })))).toEqual([
      ["copy", "复制", null],
      "---",
      ["preview", "放大预览", null],
      ["saveAs", "另存为…", null],
      "---",
      ["delete", "删除", null],
    ]);
  });

  it("结果（父任务存在且空闲）：给出生成变体", () => {
    const b = board([task("t"), result("res")], [edge("t", "result", "res", "in", true)]);
    expect(summary(menuItems({ kind: "node", nodeId: "res" }, facts({ board: b, selected: new Set(["res"]) })))).toEqual([
      ["copy", "复制", null],
      ["generateVariant", "生成变体", null],
      "---",
      ["preview", "放大预览", null],
      ["saveAs", "另存为…", null],
      "---",
      ["delete", "删除", null],
    ]);
  });

  it("父任务排队 / 执行中时生成变体置灰", () => {
    const b = board([task("t"), result("res")], [edge("t", "result", "res", "in", true)]);
    const items = menuItems({ kind: "node", nodeId: "res" }, facts({ board: b, selected: new Set(["res"]), locked: new Set(["t"]) }));
    expect(items.find((i) => i.action === "generateVariant")?.disabledReason).toBe("父任务正在排队 / 执行");
  });
});

describe("任务 / 提示词节点菜单", () => {
  const submitted = { task_id: "20260917-0001" };

  it("未提交过的空闲任务：运行 / 复制 / 删除（不展示不可用的重新生成与取消）", () => {
    const b = board([task("t")]);
    expect(summary(menuItems({ kind: "node", nodeId: "t" }, facts({ board: b, selected: new Set(["t"]) })))).toEqual([
      ["run", "运行", null],
      "---",
      ["copy", "复制", null],
      "---",
      ["delete", "删除", null],
    ]);
  });

  it("提交过的空闲任务：另给重新生成", () => {
    const b = board([task("t", { last_submitted: submitted })]);
    expect(summary(menuItems({ kind: "node", nodeId: "t" }, facts({ board: b, selected: new Set(["t"]) })))).toEqual([
      ["run", "运行", null],
      ["regenerate", "重新生成", null],
      "---",
      ["copy", "复制", null],
      "---",
      ["delete", "删除", null],
    ]);
  });

  it("排队 / 执行中的任务：取消 / 复制 / 删除（不展示被锁的运行项）", () => {
    const b = board([task("t", { last_submitted: submitted })]);
    expect(summary(menuItems({ kind: "node", nodeId: "t" }, facts({ board: b, selected: new Set(["t"]), locked: new Set(["t"]) })))).toEqual([
      ["cancel", "取消", null],
      "---",
      ["copy", "复制", null],
      "---",
      ["delete", "删除", null],
    ]);
  });

  it("提示词：复制 / 删除", () => {
    const b = board([{ id: "p", type: "prompt", pos: [0, 0], size: [240, 140], extra: {}, text: "" }]);
    expect(summary(menuItems({ kind: "node", nodeId: "p" }, facts({ board: b, selected: new Set(["p"]) })))).toEqual([
      ["copy", "复制", null],
      "---",
      ["delete", "删除", null],
    ]);
  });
});

describe("右键与选区", () => {
  it("落在未选中节点上：选区换成该节点", () => {
    expect([...selectionForMenu(new Set(["a", "b"]), "c")]).toEqual(["c"]);
  });

  it("落在选区内：保持多选（同一个 Set）", () => {
    const selected = new Set(["a", "b"]);
    expect(selectionForMenu(selected, "b")).toBe(selected);
  });

  it("多选：给以此继续编辑、复制与删除", () => {
    const b = board([reference("r"), result("res"), task("t")]);
    const items = menuItems({ kind: "node", nodeId: "t" }, facts({ board: b, selected: new Set(["r", "res", "t"]) }));
    expect(summary(items)).toEqual([
      ["continueEditing", "以此继续编辑", null],
      "---",
      ["copy", "复制 3 个节点", null],
      "---",
      ["delete", "删除 3 个节点", null],
    ]);
  });

  it("多选时右键结果节点、选区恰含一个任务：另给加为参考图", () => {
    const b = board([result("res"), task("t")]);
    const items = menuItems({ kind: "node", nodeId: "res" }, facts({ board: b, selected: new Set(["res", "t"]) }));
    expect(summary(items)).toEqual([
      ["continueEditing", "以此继续编辑", null],
      ["addAsReference", "加为参考图", null],
      "---",
      ["copy", "复制 2 个节点", null],
      "---",
      ["delete", "删除 2 个节点", null],
    ]);
  });

  it("多选时右键结果节点但未选任务：不展示加为参考图", () => {
    const b = board([result("res"), reference("r")]);
    const items = menuItems({ kind: "node", nodeId: "res" }, facts({ board: b, selected: new Set(["res", "r"]) }));
    expect(items.find((i) => i.action === "addAsReference")).toBeUndefined();
  });

  it("多选里没有图片节点：给复制与删除", () => {
    const b = board([task("t1"), task("t2")]);
    const items = menuItems({ kind: "node", nodeId: "t1" }, facts({ board: b, selected: new Set(["t1", "t2"]) }));
    expect(summary(items)).toEqual([
      ["copy", "复制 2 个节点", null],
      "---",
      ["delete", "删除 2 个节点", null],
    ]);
  });
});

describe("连线菜单", () => {
  const withRegion = (supported: boolean) => ({
    ...BUILTIN_TABLE,
    models: BUILTIN_TABLE.models.map((m) => ({
      ...m,
      // 客户端只实现了高亮叠加参考图（ADR 0004），能力表里其余渲染方式的支持不算。
      region_hint: { highlight_overlay: supported ? ("supported" as const) : ("unsupported" as const), marked_image: "supported" as const, bbox_tag: "supported" as const },
    })),
  });
  const imageLine = edge("r", "out", "t", "image:0");
  const b = board([reference("r"), task("t")], [imageLine]);

  it("图片线在下游模型支持区域指示时另有框选修改区域", () => {
    expect(summary(menuItems({ kind: "edge", edge: imageLine }, facts({ board: b, table: withRegion(true) })))).toEqual([
      ["editRegion", "框选修改区域", null],
      "---",
      ["disconnect", "断开", null],
    ]);
  });

  it("下游模型不支持时只给断开", () => {
    expect(summary(menuItems({ kind: "edge", edge: imageLine }, facts({ board: b, table: withRegion(false) })))).toEqual([["disconnect", "断开", null]]);
  });

  it("提示词线只给断开", () => {
    const line = edge("p", "out", "t", "positive");
    expect(summary(menuItems({ kind: "edge", edge: line }, facts({ board: b, table: withRegion(true) })))).toEqual([["disconnect", "断开", null]]);
  });

  it("下游任务锁定时两项置灰", () => {
    const items = menuItems({ kind: "edge", edge: imageLine }, facts({ board: b, table: withRegion(true), locked: new Set(["t"]) }));
    expect(items.map((i) => i.disabledReason)).toEqual([LOCKED_HINT, LOCKED_HINT]);
  });

  it("系统连线不给菜单", () => {
    expect(menuItems({ kind: "edge", edge: edge("t", "result", "res", "in", true) }, facts({ board: b }))).toEqual([]);
  });
});

describe("菜单位置", () => {
  const win = { width: 800, height: 600 };
  const menu = { width: 180, height: 200 };

  it("放得下时左上角落在点击处", () => {
    expect(clampMenuPosition({ x: 100, y: 120 }, menu, win)).toEqual({ x: 100, y: 120 });
  });

  it("靠右 / 靠下时推回窗口内", () => {
    expect(clampMenuPosition({ x: 750, y: 580 }, menu, win)).toEqual({ x: 620, y: 400 });
  });

  it("比窗口还大时贴左上角", () => {
    expect(clampMenuPosition({ x: 50, y: 50 }, { width: 900, height: 700 }, win)).toEqual({ x: 0, y: 0 });
  });
});

describe("菜单目标身份边界", () => {
  it("不存在或未知类型的单节点没有菜单，多选仍作用于选区", () => {
    const b = board([{ id: "u", type: "unknown", raw: { future: true } }, task("t")]);
    expect(menuItems({ kind: "node", nodeId: "missing" }, facts({ board: b }))).toEqual([]);
    expect(menuItems({ kind: "node", nodeId: "u" }, facts({ board: b, selected: new Set(["u"]) }))).toEqual([]);
    expect(summary(menuItems({ kind: "node", nodeId: "u" }, facts({ board: b, selected: new Set(["u", "t"]) })))).toEqual([
      ["copy", "复制 2 个节点", null],
      "---",
      ["delete", "删除 2 个节点", null],
    ]);
  });

  it("图片线的目标不存在或不是任务时只给断开", () => {
    const b = board([reference("r")]);
    for (const target of ["missing", "r"]) {
      expect(summary(menuItems({ kind: "edge", edge: edge("r", "out", target, "image:0") }, facts({ board: b })))).toEqual([["disconnect", "断开", null]]);
    }
  });
});
