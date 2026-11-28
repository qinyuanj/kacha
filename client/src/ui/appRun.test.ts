// 运行与重新生成的判定（#137）：单个干净任务直接提交、没有密钥先去设置、其余弹确认。
import { vi, describe, expect, it } from "vitest";
import { BUILTIN_TABLE } from "../core/capabilities";
import type { Board } from "../core/board";
import type { ConfirmItem } from "../core/submission";
import { copyTextDone, copyTextFailed, decideRegenerate, decideRun, regenerateConfirmText } from "./appRun";
import { loadSendTextForNode } from "./appRunHooks";

const board = (): Board => ({ format_version: 2, title: "t", viewport: { zoom: 1, x: 0, y: 0 }, nodes: [], edges: [], extra: {} });

const item = (patch: Partial<ConfirmItem> = {}): ConfirmItem =>
  ({ taskId: "t1", modelName: "m", firstLine: "生成 1 张", send: null, reasons: [], warnings: [], ...patch }) as ConfirmItem;

describe("运行的判定", () => {
  it("没有密钥：先去高级设置填", () => {
    expect(decideRun([item()], 0, false)).toEqual({ kind: "needKey" });
  });

  it("单个干净任务：直接提交", () => {
    expect(decideRun([item()], 0, true)).toEqual({ kind: "submit", taskId: "t1" });
  });

  it("多个任务：弹确认，并带上范围", () => {
    expect(decideRun([item(), item({ taskId: "t2" })], 2, true)).toMatchObject({ kind: "confirm", scope: "selection" });
  });

  it("没有选中：范围是整板", () => {
    expect(decideRun([item(), item({ taskId: "t2" })], 0, true)).toMatchObject({ kind: "confirm", scope: "board" });
  });
});

describe("重新生成的判定", () => {
  it("确认文案：给份数、模型与提醒", () => {
    expect(regenerateConfirmText(3, "Flash", "注意费用")).toBe("将生成 3 份，模型 Flash。\n注意费用。");
    expect(regenerateConfirmText(3, "Flash", null)).toBe("将生成 3 份，模型 Flash。");
  });

  it("生成变体：固定一份，不确认", () => {
    expect(decideRegenerate(board(), BUILTIN_TABLE, "t1", 2, "parent")).toEqual({ kind: "regenerate", copies: 1 });
  });
});

describe("复制发送文本", () => {
  it("成功与失败的提示", () => {
    expect(copyTextDone).toBe("已复制发送文本");
    expect(copyTextFailed("offline")).toBe("复制失败：offline");
  });

  it("读取节点发送文本：空上下文或无节点时忽略，命中节点时回填确认项", async () => {
    const setSendText = vi.fn();
    const baseCtx = {
      table: BUILTIN_TABLE,
      discovery: { source: "none" as const },
      concurrency: 2,
      probe: { inspectImage: async () => ({ has_alpha: false }) },
    };
    await loadSendTextForNode({ activeKey: null, userRoot: "/~", boards: { getBoard: () => board() }, ctx: baseCtx, setSendText }, "t1");
    await loadSendTextForNode({ activeKey: "k1", userRoot: "/~", boards: { getBoard: () => null }, ctx: baseCtx, setSendText }, "t1");
    await loadSendTextForNode({ activeKey: "k1", userRoot: "/~", boards: { getBoard: () => board() }, ctx: baseCtx, setSendText }, "missing");
    expect(setSendText).not.toHaveBeenCalled();

    const taskBoard: Board = {
      ...board(),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [240, 120], text: "一只小猫", extra: {} },
        {
          id: "t1",
          type: "task",
          pos: [200, 0],
          size: [260, 180],
          model: "doubao-seedream-5-0-flash-260915",
          size_spec: { tier: "2K", ratio: "1:1", width: 2048, height: 2048 },
          image_ports: 1,
          layer_decomposition: false,
          transparent_background: false,
          last_submitted: null,
          extra: {},
        },
      ],
      edges: [{ from: ["p1", "text"], to: ["t1", "prompt"], source_layer: null, region: null, system: false, extra: {} }],
    };
    await loadSendTextForNode({ activeKey: "k1", userRoot: "/~", boards: { getBoard: () => taskBoard }, ctx: baseCtx, setSendText }, "t1");
    expect(setSendText).toHaveBeenCalledTimes(1);
    expect(setSendText.mock.calls[0][0]).toMatchObject({ taskId: "t1" });
  });
});
