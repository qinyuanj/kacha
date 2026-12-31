import { describe, expect, it } from "vitest";
import { UpdateController } from "./controller";
import { createFakeUpdateEnvironment } from "./testing/fakeUpdateEnvironment";
import { AUTO_INSTALL_DELAY_MS } from "./updateAutoInstall";
import { BUSY_MESSAGE } from "./updatePreparation";
import { emptySnapshot, type UpdateSnapshot } from "./update";

function fakeClock() {
  let now = 0;
  let nextId = 1;
  const tasks = new Map<number, { at: number; run: () => void }>();
  return {
    clock: {
      now: () => now,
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
  for (let i = 0; i < 8; i++) await Promise.resolve();
}

const ready: UpdateSnapshot = {
  ...emptySnapshot(), phase: "ready", current: "1.9.18", version: "2.0.0", verified: true, installable: true,
};

describe("更新切片无头控制器：生命周期、已读版本与横幅", () => {
  it("启动读取快照与已读版本；新用户只记录基线不出横幅，已有旧版本在就绪后显示横幅", async () => {
    const fake = fakeClock();
    const env = createFakeUpdateEnvironment();
    env.setFacts({ version: "1.9.18", ready: false, metadataReady: true });
    const controller = new UpdateController(env.ports, fake.clock);
    controller.start();
    await settle();
    expect(env.host.calls().status).toBeGreaterThanOrEqual(1);
    expect(controller.getView().loaded).toBe(true);
    expect(controller.getView().snapshot.phase).toBe("idle");
    expect(env.preferenceState.writes).toEqual(["1.9.18"]);
    expect(controller.getView().notice).toBe("");
    env.setFacts({ ready: true });
    controller.environmentChanged();
    expect(controller.getView().notice).toBe("");
    controller.stop();
    expect(fake.pending()).toBe(0);

    const old = createFakeUpdateEnvironment({ lastSeenVersion: "1.0.0" });
    old.setFacts({ version: "1.9.18", ready: false });
    const c2 = new UpdateController(old.ports, fakeClock().clock);
    c2.start();
    await settle();
    expect(old.preferenceState.writes).toEqual([]);
    expect(c2.getView().notice).toBe("");
    old.setFacts({ ready: true });
    c2.environmentChanged();
    expect(c2.getView().notice).toBe("1.9.18");
    c2.openChangelog();
    expect(c2.getView()).toMatchObject({ notice: "", changelogOpen: true });
    expect(old.preferenceState.writes).toEqual(["1.9.18"]);
    c2.closeChangelog();
    expect(c2.getView().changelogOpen).toBe(false);
    c2.stop();
  });

  it("横幅关闭写入已读版本；初始读取失败时不记录基线也不冒充新版本提示", async () => {
    const env = createFakeUpdateEnvironment({ lastSeenVersion: "1.0.0" });
    env.setFacts({ version: "1.9.18", ready: true });
    const controller = new UpdateController(env.ports, fakeClock().clock);
    controller.start();
    await settle();
    expect(controller.getView().notice).toBe("1.9.18");
    controller.dismissNotice();
    expect(controller.getView().notice).toBe("");
    expect(env.preferenceState.writes).toEqual(["1.9.18"]);
    controller.stop();

    const failed = createFakeUpdateEnvironment({ readFailed: true });
    failed.setFacts({ version: "1.9.18", ready: true });
    const c2 = new UpdateController(failed.ports, fakeClock().clock);
    c2.start();
    await settle();
    expect(failed.preferenceState.writes).toEqual([]);
    expect(c2.getView().notice).toBe("");
    c2.stop();
  });

  it("启动读失败后经其他偏好面恢复，再重读已读版本并显示横幅或补记首见基线", async () => {
    const failedOld = createFakeUpdateEnvironment({ lastSeenVersion: "1.0.0", readFailed: true });
    failedOld.setFacts({ version: "1.9.18", ready: true });
    const oldController = new UpdateController(failedOld.ports, fakeClock().clock);
    oldController.start();
    await settle();
    expect(failedOld.preferenceState.writes).toEqual([]);
    expect(oldController.getView().notice).toBe("");
    failedOld.preferenceHarness.recoverRead();
    await failedOld.preferenceHarness.recoverLoaded();
    oldController.environmentChanged();
    await settle();
    expect(oldController.getView().notice).toBe("1.9.18");
    expect(failedOld.preferenceState.writes).toEqual([]);
    oldController.stop();

    const failedNew = createFakeUpdateEnvironment({ readFailed: true });
    failedNew.setFacts({ version: "1.9.18", ready: true });
    const newController = new UpdateController(failedNew.ports, fakeClock().clock);
    newController.start();
    await settle();
    expect(failedNew.preferenceState.writes).toEqual([]);
    failedNew.preferenceHarness.recoverRead();
    await failedNew.preferenceHarness.recoverLoaded();
    newController.environmentChanged();
    await settle();
    expect(newController.getView().notice).toBe("");
    expect(failedNew.preferenceState.writes).toEqual(["1.9.18"]);
    newController.stop();
  });
});

describe("更新切片无头控制器：轮询、排程与空闲自动安装", () => {
  it("启动按 3 秒排程和 5 秒空闲轮询；忙碌快照改为 500ms 轮询，停止后清理全部计时器", async () => {
    const fake = fakeClock();
    const env = createFakeUpdateEnvironment();
    const controller = new UpdateController(env.ports, fake.clock);
    controller.start();
    await settle();
    const initialStatus = env.host.calls().status;
    fake.advance(499);
    expect(env.host.calls().status).toBe(initialStatus);
    fake.advance(1);
    await settle();
    expect(env.host.calls().status).toBe(initialStatus);
    fake.advance(4500);
    await settle();
    expect(env.host.calls().status).toBe(initialStatus + 2);
    expect(env.host.calls().check).toBe(1);
    env.host.setSnapshot({ ...emptySnapshot(), phase: "downloading", downloaded: 1, total: 10 });
    await controller.refresh();
    await settle();
    const busyStatus = env.host.calls().status;
    fake.advance(500);
    await settle();
    expect(env.host.calls().status).toBe(busyStatus + 1);
    controller.stop();
    const stoppedStatus = env.host.calls().status;
    fake.advance(60_000);
    await settle();
    expect(env.host.calls().status).toBe(stoppedStatus);
  });

  it("定时轮询连续观测到快照变化时每个周期只续约一个计时器，停止后无残留调用", async () => {
    const fake = fakeClock();
    const env = createFakeUpdateEnvironment();
    const controller = new UpdateController(env.ports, fake.clock);
    controller.start();
    await settle();
    fake.advance(5000);
    await settle();
    const initialStatus = env.host.calls().status;
    env.host.setSnapshot({ ...emptySnapshot(), phase: "downloading", downloaded: 1, total: 10 });
    fake.advance(5000);
    await settle();
    expect(env.host.calls().status).toBe(initialStatus + 1);
    for (const downloaded of [2, 3, 4]) {
      env.host.setSnapshot({ ...emptySnapshot(), phase: "downloading", downloaded, total: 10 });
      fake.advance(500);
      await settle();
      expect(env.host.calls().status).toBe(initialStatus + downloaded);
    }
    const beforeStop = env.host.calls().status;
    controller.stop();
    expect(fake.pending()).toBe(0);
    fake.advance(60_000);
    await settle();
    expect(env.host.calls().status).toBe(beforeStop);
  });

  it("空闲 30 秒倒计时到点自动准备并安装；任务变动会阻止本轮并回到等待", async () => {
    const fake = fakeClock();
    const env = createFakeUpdateEnvironment();
    const controller = new UpdateController(env.ports, fake.clock);
    controller.start();
    await settle();
    env.host.setSnapshot(ready);
    await controller.refresh();
    expect(controller.getView().auto.counting).toBe(true);
    expect(controller.getView().auto.seconds).toBe(30);
    fake.advance(AUTO_INSTALL_DELAY_MS);
    await settle();
    expect(env.host.calls().install).toBe(1);
    expect(env.observation.saveBoards).toBe(1);
    expect(env.observation.saveUi).toBe(1);
    expect(env.observation.guards[0]).toEqual(expect.any(Function));
    expect(controller.getView().state.preparing).toBe(false);
    controller.stop();

    const blocked = fakeClock();
    const env2 = createFakeUpdateEnvironment();
    env2.setFacts({ pendingTasks: 1 });
    const c2 = new UpdateController(env2.ports, blocked.clock);
    c2.start();
    await settle();
    env2.host.setSnapshot(ready);
    await c2.refresh();
    expect(c2.getView().auto.waiting).toBe(BUSY_MESSAGE);
    expect(c2.getView().auto.counting).toBe(false);
    blocked.advance(AUTO_INSTALL_DELAY_MS);
    await settle();
    expect(env2.host.calls().install).toBe(0);
    expect(c2.getView().auto.waiting).toBe(BUSY_MESSAGE);
    c2.stop();
  });
});

describe("更新切片无头控制器：显式检查与安装失败恢复", () => {
  it("显式检查成功刷新快照，失败保留可读错误；外部触发入口复用同一检查动作", async () => {
    const env = createFakeUpdateEnvironment();
    const controller = new UpdateController(env.ports, fakeClock().clock);
    controller.start();
    await settle();
    env.host.queueStatus(ready);
    const ok = await controller.checkNow();
    expect(ok).toEqual({ ok: true });
    expect(controller.getView().snapshot).toEqual(ready);
    env.host.queueCheck(new Error("网关不可达"));
    const failed = await controller.checkNow();
    expect(failed).toEqual({ ok: false, reason: "网关不可达" });
    expect(controller.getView().state.installError).toBe("网关不可达");
    controller.stop();
  });

  it("安装准备被拒保留原因，安装器失败释放保护并可重试，安装成功后重新读取快照", async () => {
    const env = createFakeUpdateEnvironment();
    env.host.setSnapshot(ready);
    env.setFacts({ pendingTasks: 1 });
    const controller = new UpdateController(env.ports, fakeClock().clock);
    controller.start();
    await settle();
    const refused = await controller.install();
    expect(refused).toEqual({ ok: false, reason: BUSY_MESSAGE });
    expect(controller.getView().state).toEqual({ preparing: false, prepareError: BUSY_MESSAGE, installError: "" });
    expect(env.host.calls().install).toBe(0);
    env.setFacts({ pendingTasks: 0 });
    env.host.queueInstall(new Error("替换失败"));
    const failed = await controller.install();
    expect(failed).toEqual({ ok: false, reason: "替换失败" });
    expect(controller.getView().state).toEqual({ preparing: false, prepareError: "", installError: "替换失败" });
    expect(env.observation.guards.at(-1)).toBeNull();
    const retried = await controller.install();
    expect(retried).toEqual({ ok: true });
    expect(env.host.calls().install).toBe(2);
    expect(controller.getView().state).toEqual({ preparing: false, prepareError: "", installError: "" });
    controller.stop();
  });

  it("能力关闭时控制器不请求本机更新端口", async () => {
    const env = createFakeUpdateEnvironment({ enabled: false });
    const controller = new UpdateController(env.ports, fakeClock().clock);
    controller.start();
    await settle();
    expect(controller.getView().enabled).toBe(false);
    expect(env.host.calls()).toMatchObject({ status: 0, check: 0, install: 0 });
    await controller.refresh();
    expect(env.host.calls().status).toBe(0);
    controller.stop();
  });
});
