// 数据根迁移切片 DataRootStore 的唯一主契约：同一套断言驱动桌面生产适配器与内存同形适配器。
import { describe, expect, it } from "vitest";
import type { DataRootStore } from "../ports";
import type { DataRootPortHarness } from "./fakeDataRootStore";

type DataRootStoreKeys = keyof DataRootStore;
const dataRootStoreKeys: Record<DataRootStoreKeys, true> = { status: true, pick: true, move: true };
void dataRootStoreKeys;

export function dataRootPortContract(name: string, createHarness: () => DataRootPortHarness | Promise<DataRootPortHarness>): void {
  describe(`${name} 的 DataRootStore 共享契约`, () => {
    it("status 暴露当前根与迁移进度；pick 返回所选目标，空队列表示取消", async () => {
      const h = await createHarness();
      h.setStatus({ root: "C:/old", moving: true, done: 1, total: 4 });
      expect(await h.port.status()).toEqual({ root: "C:/old", moving: true, done: 1, total: 4 });
      h.queuePick("D:/new");
      expect(await h.port.pick()).toBe("D:/new");
      expect(await h.port.pick()).toBe("");
      expect(h.calls()).toEqual({ status: 1, pick: 2, move: 0 });
      h.queueStatus(new Error("读状态失败"));
      await expect(h.port.status()).rejects.toThrow("读状态失败");
      h.queuePick(new Error("选择器失败"));
      await expect(h.port.pick()).rejects.toThrow("选择器失败");
    });

    it("move 成功返回新根与文件数，后续 status 指向新根", async () => {
      const h = await createHarness();
      h.setStatus({ root: "C:/old", moving: false, done: 0, total: 0 });
      h.queueMove({ root: "D:/new", files: 3, bytes: 99 });
      expect(await h.port.move("D:/new")).toEqual({ root: "D:/new", files: 3, bytes: 99 });
      expect(h.moveTargets()).toEqual(["D:/new"]);
      expect(await h.port.status()).toMatchObject({ root: "D:/new" });
      expect(h.calls().move).toBe(1);
    });

    it("迁移失败按同一类别映射并保留原数据根；底层异常保留消息且不改原根", async () => {
      const h = await createHarness();
      h.setStatus({ root: "C:/old", moving: false, done: 0, total: 0 });
      h.queueMoveFailure("notEmpty", "目标非空");
      await expect(h.port.move("D:/bad")).rejects.toMatchObject({ kind: "conflict", message: "目标非空" });
      h.queueMoveFailure("sameRoot", "同一目录");
      await expect(h.port.move("C:/old")).rejects.toMatchObject({ kind: "invalid", message: "同一目录" });
      h.queueMoveFailure("cancelled", "已取消");
      await expect(h.port.move("D:/bad")).rejects.toMatchObject({ kind: "cancelled", message: "已取消" });
      h.queueMoveFailure("unknown", "未知故障");
      await expect(h.port.move("D:/bad")).rejects.toMatchObject({ kind: "failed", message: "未知故障" });
      h.queueMove(new Error("底层失败"));
      await expect(h.port.move("D:/bad")).rejects.toThrow("底层失败");
      expect(await h.port.status()).toMatchObject({ root: "C:/old" });
    });
  });
}
