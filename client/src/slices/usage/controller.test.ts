import { describe, expect, it } from "vitest";
import { USAGE_REFRESH_INTERVAL_MS, UsageController } from "./controller";
import { createFakeUsagePort } from "./testing/fakeUsagePort";
import type { Usage } from "./ports";

function fakeClock() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map<number, { at: number; run: () => void }>();
  return {
    clock: {
      schedule: (ms: number, run: () => void) => {
        const id = nextId++;
        tasks.set(id, { at: now + ms, run });
        return () => { tasks.delete(id); };
      },
    },
    advance(ms: number) {
      now += ms;
      for (;;) {
        const due = [...tasks.entries()].filter(([, task]) => task.at <= now).sort((a, b) => a[1].at - b[1].at)[0];
        if (!due) return;
        tasks.delete(due[0]);
        due[1].run();
      }
    },
    pending: () => tasks.size,
  };
}

async function settle(): Promise<void> {
  for (let i = 0; i < 10; i++) await Promise.resolve();
}

const usageOf = (patch: Partial<Usage> = {}): Usage => ({
  total_bytes: 2048, boards_bytes: 1024, meta_bytes: 256, last_access: 1700000000,
  by_date: [{ date: "2026-01-01", bytes: 1024 }],
  unreferenced: [{ dir: "2026-01-01/t1", bytes: 1024, last_write: 1 }],
  unreadable_board: null, limit_bytes: 4096, limit_level: "warn", ...patch,
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("存储用量切片无头控制器", () => {
  it("启用后立即刷新并按 10 分钟周期复查；禁用后停止计时", async () => {
    const clock = fakeClock();
    const fake = createFakeUsagePort({ usage: usageOf() });
    const controller = new UsageController(fake.port, clock.clock);
    controller.start();
    controller.setEnabled(true);
    await settle();
    expect(fake.calls().usage).toBe(1);
    expect(controller.getView().usage?.total_bytes).toBe(2048);
    clock.advance(USAGE_REFRESH_INTERVAL_MS);
    await settle();
    expect(fake.calls().usage).toBe(2);
    controller.setEnabled(false);
    expect(clock.pending()).toBe(0);
    clock.advance(USAGE_REFRESH_INTERVAL_MS * 2);
    await settle();
    expect(fake.calls().usage).toBe(2);
    controller.stop();
  });

  it("并发刷新按竞态序号忽略先发后至的旧响应与旧错误", async () => {
    const clock = fakeClock();
    const fake = createFakeUsagePort({ usage: usageOf() });
    const first = deferred<Usage>();
    const second = deferred<Usage>();
    fake.queueUsage(first.promise);
    fake.queueUsage(second.promise);
    const controller = new UsageController(fake.port, clock.clock);
    const a = controller.refresh();
    const b = controller.refresh();
    second.resolve(usageOf({ total_bytes: 9000, limit_level: "alert" }));
    await b;
    expect(controller.getView().usage?.total_bytes).toBe(9000);
    first.resolve(usageOf({ total_bytes: 1, limit_level: "warn" }));
    await a;
    expect(controller.getView().usage?.total_bytes).toBe(9000);
    expect(controller.getView().notice).toMatchObject({ level: "alert", total: 9000 });
    const stale = deferred<Usage>();
    fake.queueUsage(stale.promise);
    const c = controller.refresh();
    fake.queueUsage(usageOf({ total_bytes: 10 }));
    await controller.refresh();
    stale.reject(new Error("旧请求失败"));
    await c;
    expect(controller.getView().usage?.total_bytes).toBe(10);
    expect(controller.getView().error).toBeNull();
    controller.stop();
  });

  it("超限忽略状态：忽略 warn 后 warn 不再出现，升级 alert 仍提醒；忽略 alert 后本会话全部安静", async () => {
    const fake = createFakeUsagePort({ usage: usageOf({ limit_level: "warn" }) });
    const controller = new UsageController(fake.port, fakeClock().clock);
    await controller.refresh();
    expect(controller.getView().notice?.level).toBe("warn");
    controller.dismissNotice();
    expect(controller.getView().notice).toBeNull();
    fake.setUsage({ limit_level: "warn" });
    await controller.refresh();
    expect(controller.getView().notice).toBeNull();
    fake.setUsage({ limit_level: "alert" });
    await controller.refresh();
    expect(controller.getView().notice?.level).toBe("alert");
    controller.dismissNotice();
    expect(controller.getView().notice).toBeNull();
    fake.setUsage({ limit_level: "warn" });
    await controller.refresh();
    expect(controller.getView().notice).toBeNull();
    fake.setUsage({ limit_level: "alert" });
    await controller.refresh();
    expect(controller.getView().notice).toBeNull();
  });

  it("不可读画板阻断清理与确认；清理成功后自动复查用量与回收区", async () => {
    const fake = createFakeUsagePort({ usage: usageOf({ unreadable_board: "坏画板" }) });
    const controller = new UsageController(fake.port, fakeClock().clock);
    await controller.refresh();
    controller.requestCleanup();
    expect(controller.getView().cleanupConfirmOpen).toBe(false);
    await controller.confirmCleanup();
    expect(fake.calls().cleanup).toBe(0);
    fake.setUsage({ unreadable_board: null });
    await controller.refresh();
    controller.requestCleanup();
    expect(controller.getView().cleanupConfirmOpen).toBe(true);
    await controller.confirmCleanup();
    expect(fake.calls().cleanup).toBe(1);
    expect(fake.cleanupDirs()).toEqual(["2026-01-01/t1"]);
    expect(controller.getView().cleanupConfirmOpen).toBe(false);
    expect(controller.getView().cleanupNote).toContain("1 个任务目录移入回收区");
    expect(controller.getView().usage?.unreferenced).toEqual([]);
    expect(fake.calls().recycle).toBeGreaterThanOrEqual(1);
  });

  it("回收区恢复与过期清理读取过期状态并自动复查；失败保留错误提示", async () => {
    const fake = createFakeUsagePort({
      usage: usageOf(),
      recycle: [
        { id: "r1", dir: "t1", bytes: 10, cleaned_at: 1, location: "/r1", expired: false },
        { id: "r2", dir: "t2", bytes: 20, cleaned_at: 1, location: "/r2", expired: true },
      ],
    });
    const controller = new UsageController(fake.port, fakeClock().clock);
    await controller.loadRecycle();
    expect(controller.getView().recycleEntries.map((e) => e.expired)).toEqual([false, true]);
    const usageBefore = fake.calls().usage;
    await controller.restore("r1");
    expect(fake.calls().usage).toBe(usageBefore + 1);
    expect(controller.getView().recycleEntries.map((e) => e.id)).toEqual(["r2"]);
    await controller.purgeExpired();
    expect(controller.getView().recycleEntries).toEqual([]);
    fake.queueRestore(new Error("恢复失败"));
    await controller.restore("r2");
    expect(controller.getView().recycleNote).toBe("恢复失败");
  });

  it("保存提醒上限后自动复查，保存失败返回错误且不覆盖旧阈值", async () => {
    const fake = createFakeUsagePort({ usage: usageOf({ limit_bytes: 4096 }) });
    const controller = new UsageController(fake.port, fakeClock().clock);
    await controller.refresh();
    await controller.setLimit(8192);
    expect(controller.getView().usage?.limit_bytes).toBe(8192);
    expect(fake.limitValues()).toEqual([8192]);
    fake.queueSetLimit(new Error("保存失败"));
    expect(await controller.setLimit(1)).toEqual({ ok: false, error: "保存失败" });
    expect(controller.getView().usage?.limit_bytes).toBe(8192);
  });
});
