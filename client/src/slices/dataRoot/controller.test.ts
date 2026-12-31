import { describe, expect, it, vi } from "vitest";
import { DataRootController } from "./controller";
import type { DataRootPorts, DataRootWorkbenchPort } from "./ports";
import { DATA_ROOT_BLOCKED_TOAST, DATA_ROOT_UNSAVED_MESSAGE } from "./rules";
import { createFakeDataRootStore } from "./testing/fakeDataRootStore";

function harness(options: { flush?: () => Promise<void> } = {}) {
  const storeHarness = createFakeDataRootStore({
    root: "C:/old",
    status: { root: "C:/old", moving: false, done: 0, total: 0 },
    moveFiles: 3,
    moveBytes: 120,
  });
  const events: string[] = [];
  const toast = vi.fn((message: string) => { events.push(`toast:${message}`); });
  const reload = vi.fn(() => { events.push("reload"); });
  const remapDataRoot = vi.fn(async (fromRoot: string, toRoot: string) => {
    events.push(`remap:${fromRoot}->${toRoot}`);
  });
  const confirm = vi.fn(async () => true);
  let pending = 0;
  let packBusy = false;
  let unsaved = false;
  let activeGuard: (() => void) | null = null;
  const flushBoards = vi.fn(async () => {
    events.push("flush");
    if (options.flush) await options.flush();
  });
  const workbench: DataRootWorkbenchPort = {
    pendingTasks: () => pending,
    packBusy: () => packBusy,
    flushBoards,
    hasUnsavedChanges: () => unsaved,
    setSubmissionGuard: (guard) => {
      activeGuard = guard;
      events.push(guard ? "guard:on" : "guard:off");
    },
  };
  const ports: DataRootPorts = {
    store: storeHarness.port,
    confirm,
    reload,
    notify: toast,
    preferences: { remapDataRoot },
    workbench,
  };
  const controller = new DataRootController(ports);
  return {
    controller, ports, storeHarness, events, toast, reload, remapDataRoot, confirm, flushBoards,
    setPending: (value: number) => { pending = value; },
    setPackBusy: (value: boolean) => { packBusy = value; },
    setUnsaved: (value: boolean) => { unsaved = value; },
    activeGuard: () => activeGuard,
  };
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

describe("数据根迁移切片无头控制器", () => {
  it("初始刷新数据根，读失败显示空地址且不伪造位置", async () => {
    const h = harness();
    const changed = vi.fn();
    h.controller.subscribe(changed);
    await h.controller.refresh();
    expect(h.controller.getView().root).toBe("C:/old");
    expect(changed).toHaveBeenCalled();
    h.storeHarness.queueStatus(new Error("读状态失败"));
    await h.controller.refresh();
    expect(h.controller.getView().root).toBe("");
  });

  it("取消选择或取消确认只报告中性取消，不落盘、不迁移、不重映射、不重载", async () => {
    const h = harness();
    await h.controller.move();
    expect(h.controller.getView().message).toBe("已取消迁移；数据仍在原来的位置");
    expect(h.confirm).not.toHaveBeenCalled();
    expect(h.flushBoards).not.toHaveBeenCalled();
    expect(h.storeHarness.calls()).toEqual({ status: 0, pick: 1, move: 0 });
    expect(h.reload).not.toHaveBeenCalled();

    const h2 = harness();
    h2.storeHarness.queuePick("D:/new");
    h2.confirm.mockResolvedValueOnce(false);
    await h2.controller.move();
    expect(h2.controller.getView().message).toBe("已取消迁移；数据仍在原来的位置");
    expect(h2.flushBoards).not.toHaveBeenCalled();
    expect(h2.storeHarness.calls()).toMatchObject({ pick: 1, move: 0 });
    expect(h2.activeGuard()).toBeNull();
  });

  it("在途任务或画板包忙碌时直接阻断，连目标选择都不打开", async () => {
    const busyTasks = harness();
    busyTasks.setPending(2);
    await busyTasks.controller.move();
    expect(busyTasks.controller.getView().message).toContain("2 个任务");
    expect(busyTasks.storeHarness.calls().pick).toBe(0);
    expect(busyTasks.controller.getView().busy).toBe(false);

    const busyPack = harness();
    busyPack.setPackBusy(true);
    await busyPack.controller.move();
    expect(busyPack.controller.getView().message).toContain("画板包");
    expect(busyPack.storeHarness.calls().pick).toBe(0);
  });

  it("准备期挂上提交阻断并在保存后仍有未保存改动时释放，不迁移也不重载", async () => {
    const h = harness();
    h.storeHarness.queuePick("D:/new");
    h.setUnsaved(true);
    await h.controller.move();
    expect(h.events).toEqual(["guard:on", "flush", "guard:off"]);
    expect(h.controller.getView().message).toBe(DATA_ROOT_UNSAVED_MESSAGE);
    expect(h.storeHarness.calls().move).toBe(0);
    expect(h.remapDataRoot).not.toHaveBeenCalled();
    expect(h.reload).not.toHaveBeenCalled();
    expect(h.controller.getView()).toMatchObject({ root: "C:/old", busy: false, moving: false });
  });

  it("迁移中挂出独立作用域守卫与状态；阻断回调提示，完成后经协调器重映射并重载", async () => {
    const gate = deferred();
    const h = harness({ flush: () => gate.promise });
    h.storeHarness.queuePick("D:/new");
    const running = h.controller.move();
    await vi.waitFor(() => expect(h.flushBoards).toHaveBeenCalled());
    expect(h.controller.getView()).toMatchObject({ busy: true, moving: true });
    expect(h.activeGuard()).toBeTypeOf("function");
    h.activeGuard()!();
    expect(h.toast).toHaveBeenCalledWith(DATA_ROOT_BLOCKED_TOAST);
    await h.controller.move();
    expect(h.storeHarness.calls().pick).toBe(1);
    expect(h.confirm).toHaveBeenCalledTimes(1);
    gate.resolve();
    await running;

    expect(h.events).toEqual([
      "guard:on", "flush", "toast:正在迁移数据位置，请等它结束", "remap:C:/old->D:/new", "guard:off", "reload",
    ]);
    expect(h.remapDataRoot).toHaveBeenCalledWith("C:/old", "D:/new");
    expect(h.storeHarness.moveTargets()).toEqual(["D:/new"]);
    expect(h.reload).toHaveBeenCalledTimes(1);
    expect(h.activeGuard()).toBeNull();
    expect(h.controller.getView()).toMatchObject({ root: "D:/new", busy: false, moving: false });
    expect(h.controller.getView().message).toBe("已迁移 3 个文件到 D:/new");
  });

  it("迁移失败保留原数据根，不重映射不重载，并释放守卫和迁移中状态", async () => {
    const h = harness();
    h.storeHarness.queuePick("D:/bad");
    h.storeHarness.queueMoveFailure("notEmpty", "目标目录非空");
    await h.controller.move();
    expect(h.controller.getView().message).toBe("目标目录非空");
    expect(h.remapDataRoot).not.toHaveBeenCalled();
    expect(h.reload).not.toHaveBeenCalled();
    expect(h.activeGuard()).toBeNull();
    expect(h.controller.getView()).toMatchObject({ root: "C:/old", busy: false, moving: false });
    expect(await h.storeHarness.port.status()).toMatchObject({ root: "C:/old" });
  });

  it("选择或状态读取抛错时报告失败结局并恢复按钮可用", async () => {
    const h = harness();
    h.storeHarness.queuePick(new Error("选择器失败"));
    await h.controller.move();
    expect(h.controller.getView()).toMatchObject({ message: "选择器失败", busy: false, moving: false });
    expect(h.flushBoards).not.toHaveBeenCalled();
  });
});
