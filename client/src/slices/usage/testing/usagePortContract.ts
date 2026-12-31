// 存储用量切片 UsagePort 的唯一主契约：同一套断言驱动桌面生产适配器与内存同形适配器。
import { describe, expect, it } from "vitest";
import type { UsagePort } from "../ports";
import type { UsagePortHarness } from "./fakeUsagePort";

type UsagePortKeys = keyof UsagePort;
const usagePortKeys: Record<UsagePortKeys, true> = {
  usage: true, cleanupUnreferenced: true, setLimit: true, recycle: true, restore: true, purgeExpired: true,
};
void usagePortKeys;

const baseUsage = {
  total_bytes: 2048, boards_bytes: 1024, meta_bytes: 256, last_access: 1700000000,
  by_date: [{ date: "2026-01-01", bytes: 1024 }],
  unreferenced: [{ dir: "2026-01-01/t1", bytes: 1024, last_write: 1 }],
  unreadable_board: "坏画板", limit_bytes: 4096, limit_level: "alert" as const,
};

export function usagePortContract(name: string, createHarness: () => UsagePortHarness | Promise<UsagePortHarness>): void {
  describe(`${name} 的 UsagePort 共享契约`, () => {
    it("读取用量保留不可读画板与上限档位；不可读画板时拒绝清理并保留候选与回收区", async () => {
      const h = await createHarness();
      h.setUsage(baseUsage);
      const recycleEntries = [
        { id: "r1", dir: "t1", bytes: 1024, cleaned_at: 1700000000, location: "/rec/r1", expired: false },
      ];
      h.setRecycle(recycleEntries);
      const usage = await h.port.usage();
      expect(usage).toMatchObject({ total_bytes: 2048, unreadable_board: "坏画板", limit_level: "alert", limit_bytes: 4096 });
      expect(usage.unreferenced).toEqual(baseUsage.unreferenced);
      await expect(h.port.cleanupUnreferenced(["2026-01-01/t1"])).rejects.toThrow("画板读不懂（坏画板），拒绝清理");
      expect((await h.port.usage()).unreferenced).toEqual(baseUsage.unreferenced);
      expect(await h.port.recycle()).toEqual(recycleEntries);
    });

    it("可读画板下清理只移动请求的未引用目录并保留其余候选", async () => {
      const h = await createHarness();
      const candidates = [
        { dir: "2026-01-01/t1", bytes: 1024, last_write: 1 },
        { dir: "2026-01-01/t2", bytes: 512, last_write: 2 },
      ];
      h.setUsage({ ...baseUsage, unreadable_board: null, unreferenced: candidates });
      const cleaned = await h.port.cleanupUnreferenced(["2026-01-01/t1", "2026-01-01/missing"]);
      expect(cleaned.ok).toBe(true);
      expect(cleaned.moved.map((d) => d.dir)).toEqual(["2026-01-01/t1"]);
      expect(cleaned.skipped).toEqual(["2026-01-01/missing"]);
      expect((await h.port.usage()).unreferenced).toEqual([candidates[1]]);
      h.queueCleanup(new Error("磁盘忙"));
      await expect(h.port.cleanupUnreferenced(["x"])).rejects.toThrow("磁盘忙");
    });

    it("上限保存后用量读回新阈值；保存失败原阈值不被覆盖", async () => {
      const h = await createHarness();
      h.setUsage({ ...baseUsage, limit_bytes: 4096 });
      await h.port.setLimit(8192);
      expect((await h.port.usage()).limit_bytes).toBe(8192);
      h.queueSetLimit(new Error("保存失败"));
      await expect(h.port.setLimit(1)).rejects.toThrow("保存失败");
      expect((await h.port.usage()).limit_bytes).toBe(8192);
    });

    it("回收区保留过期状态；恢复只接受未过期项，清理期满项只移走过期条目", async () => {
      const h = await createHarness();
      const entries = [
        { id: "r1", dir: "t1", bytes: 1024, cleaned_at: 1700000000, location: "/rec/r1", expired: false },
        { id: "r2", dir: "t2", bytes: 512, cleaned_at: 1600000000, location: "/rec/r2", expired: true },
      ];
      h.setRecycle(entries);
      expect(await h.port.recycle()).toEqual(entries);
      await expect(h.port.restore("r2")).rejects.toThrow("已期满");
      await h.port.purgeExpired();
      expect((await h.port.recycle()).map((entry) => entry.id)).toEqual(["r1"]);
      await h.port.restore("r1");
      expect(await h.port.recycle()).toEqual([]);
      h.queueRestore(new Error("恢复失败"));
      await expect(h.port.restore("r1")).rejects.toThrow("恢复失败");
      h.queuePurge(new Error("清理失败"));
      await expect(h.port.purgeExpired()).rejects.toThrow("清理失败");
    });
  });
}
