import { describe, expect, it, vi } from "vitest";
import {
  canCheck, canInstall, CHECK_INTERVAL_MS, emptySnapshot, nextCheckDelay, progressText, sameUpdateSnapshot, STARTUP_DELAY_MS, updateText,
  type UpdatePhase, type UpdateSnapshot,
} from "./update";
import { createUpdateScheduler } from "./updateScheduler";
import { AUTO_INSTALL_DELAY_MS, autoInstallText, autoInstallView, autoStep, createAutoInstall, idleBlocker, INITIAL_AUTO_STATE, sameAutoInstallView, type AutoInstallState, type AutoInstallView, type UpdateIdleFacts } from "./updateAutoInstall";
import { BUSY_MESSAGE, createUpdatePreparation, UNSAVED_MESSAGE, type UpdatePreparationPorts } from "./updatePreparation";

function snap(phase: UpdatePhase, patch: Partial<UpdateSnapshot> = {}): UpdateSnapshot {
  return { ...emptySnapshot(), phase, ...patch };
}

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

const ready: UpdateSnapshot = snap("ready", { current: "1.8.6", version: "1.9.0", verified: true, installable: true, checked_at: "2026-01-01T00:00:00.000Z" });
const idleFacts: UpdateIdleFacts = { boardsReady: true, settingsLoaded: true, pendingTasks: 0, unsavedChanges: false };
const autoInput = (snapshot: UpdateSnapshot, patch: Partial<UpdateIdleFacts & { loaded: boolean }> = {}) => ({
  snapshot, loaded: true, ...idleFacts, ...patch,
});

describe("更新快照与状态规则", () => {
  it("空快照字段稳定，内容相同折叠快照，字段变化立即识别", () => {
    expect(emptySnapshot()).toEqual({
      phase: "idle", current: "", version: "", notes: "", page_url: "", downloaded: 0, total: 0,
      verified: false, installable: false, error: "", checked_at: "",
    });
    expect(sameUpdateSnapshot(emptySnapshot(), snap("idle"))).toBe(true);
    expect(sameUpdateSnapshot(emptySnapshot(), snap("idle", { downloaded: 1 }))).toBe(false);
  });

  it("15 分钟排程与启动延迟按阶段和已检查时刻计算", () => {
    expect(nextCheckDelay(snap("disabled"), 0, true)).toBeNull();
    expect(nextCheckDelay(snap("installing"), 0, true)).toBeNull();
    expect(nextCheckDelay(snap("checking"), 0, true)).toBeNull();
    expect(nextCheckDelay(emptySnapshot(), 0, true)).toBe(STARTUP_DELAY_MS);
    const checked = Date.parse("2026-01-01T00:00:00.000Z");
    expect(nextCheckDelay(snap("idle", { checked_at: new Date(checked).toISOString() }), checked + 1000, false)).toBe(CHECK_INTERVAL_MS - 1000);
    expect(nextCheckDelay(snap("idle", { checked_at: new Date(checked).toISOString() }), checked + CHECK_INTERVAL_MS + 1, false)).toBe(0);
    expect(nextCheckDelay(snap("idle", { checked_at: "not-a-date" }), 0, false)).toBe(STARTUP_DELAY_MS);
  });

  it("检查与安装门禁拒绝在途阶段和未验签快照", () => {
    for (const phase of ["disabled", "checking", "installing", "downloading"] as UpdatePhase[]) expect(canCheck(snap(phase))).toBe(false);
    for (const phase of ["idle", "up_to_date", "available", "ready", "error"] as UpdatePhase[]) expect(canCheck(snap(phase))).toBe(true);
    expect(canInstall(ready)).toBe(true);
    expect(canInstall({ ...ready, verified: false })).toBe(false);
    expect(canInstall({ ...ready, installable: false })).toBe(false);
    expect(canInstall({ ...ready, phase: "downloading" })).toBe(false);
  });

  it("阶段文案、错误兜底与下载百分比边界完整", () => {
    expect(updateText(snap("disabled"))).toBe("自动更新尚不可用");
    expect(updateText(snap("idle"))).toBe("尚未检查更新");
    expect(updateText(snap("checking"))).toBe("正在检查更新…");
    expect(updateText(snap("up_to_date"))).toBe("已是最新版本");
    expect(updateText(snap("available", { version: "2.0.0" }))).toContain("2.0.0");
    expect(updateText(snap("downloading", { version: "2.0.0", downloaded: 50, total: 100 }))).toContain("50%");
    expect(updateText(snap("ready", { version: "2.0.0" }))).toContain("2.0.0");
    expect(updateText(snap("installing"))).toContain("重新启动");
    expect(updateText(snap("error", { error: "替换失败" }))).toBe("替换失败");
    expect(updateText(snap("error"))).toBe("检查更新失败");
    expect(updateText(snap("unknown" as UpdatePhase))).toBe("检查更新失败");
    expect(progressText(snap("downloading", { downloaded: 50, total: 0 }))).toBe("");
    expect(progressText(snap("downloading", { downloaded: 50, total: 100 }))).toBe("（50%）");
    expect(progressText(snap("downloading", { downloaded: 500, total: 100 }))).toBe("（100%）");
  });
});

describe("更新排程器", () => {
  it("启动延迟后发起检查，随后按上次检查时刻重排，停装或已装状态不再安排", () => {
    const fake = fakeClock();
    let snapshot = emptySnapshot();
    const check = vi.fn();
    const scheduler = createUpdateScheduler({ snapshot: () => snapshot, check, schedule: fake.clock.schedule, now: fake.clock.now });
    const stop = scheduler.start();
    fake.advance(STARTUP_DELAY_MS - 1);
    expect(check).not.toHaveBeenCalled();
    fake.advance(1);
    expect(check).toHaveBeenCalledTimes(1);
    snapshot = snap("idle", { checked_at: new Date(STARTUP_DELAY_MS).toISOString() });
    scheduler.reschedule();
    fake.advance(CHECK_INTERVAL_MS - 1);
    expect(check).toHaveBeenCalledTimes(1);
    fake.advance(1);
    expect(check).toHaveBeenCalledTimes(2);
    snapshot = { ...snapshot, phase: "checking" };
    scheduler.reschedule();
    fake.advance(STARTUP_DELAY_MS);
    expect(check).toHaveBeenCalledTimes(2);
    snapshot = { ...snapshot, phase: "installing" };
    scheduler.reschedule();
    expect(fake.pending()).toBe(0);
    stop();
  });

  it("停装状态下启动不安排计时，重复停止幂等", () => {
    const fake = fakeClock();
    const check = vi.fn();
    const scheduler = createUpdateScheduler({ snapshot: () => snap("disabled"), check, schedule: fake.clock.schedule, now: fake.clock.now });
    const stop = scheduler.start();
    expect(fake.pending()).toBe(0);
    stop();
    stop();
    scheduler.reschedule();
    expect(fake.pending()).toBe(0);
    expect(check).not.toHaveBeenCalled();
  });
});

describe("空闲自动安装状态机", () => {
  it("空闲判定按载入、任务和未保存分层给原因", () => {
    expect(idleBlocker(idleFacts)).toBe("");
    expect(idleBlocker({ ...idleFacts, boardsReady: false })).toBe("等工作台载入完成再更新");
    expect(idleBlocker({ ...idleFacts, settingsLoaded: false })).toBe("等工作台载入完成再更新");
    expect(idleBlocker({ ...idleFacts, pendingTasks: 1 })).toBe(BUSY_MESSAGE);
    expect(idleBlocker({ ...idleFacts, unsavedChanges: true })).toBe(UNSAVED_MESSAGE);
  });

  it("未 loaded 不推进；启动即就绪直接装；推迟或在装清空计时", () => {
    const held = autoStep(INITIAL_AUTO_STATE, autoInput(ready, { loaded: false }), 100);
    expect(held.install).toBe(false);
    expect(held.state).toEqual(INITIAL_AUTO_STATE);
    const startup = autoStep(INITIAL_AUTO_STATE, autoInput(ready), Date.parse("2026-01-01T00:00:00Z"));
    expect(startup.install).toBe(true);
    expect(startup.state.startup).toBe("other");
    const deferred = autoStep({ ...INITIAL_AUTO_STATE, deferred: true, deadline: 10 }, autoInput(ready), 100);
    expect(deferred.install).toBe(false);
    expect(deferred.state.deadline).toBeNull();
    const installing = autoStep({ ...INITIAL_AUTO_STATE, installing: true, deadline: 10 }, autoInput(ready), 100);
    expect(installing.state.waiting).toBe("");
    expect(installing.state.deadline).toBeNull();
    expect(autoStep(INITIAL_AUTO_STATE, autoInput(snap("idle")), 100).state.startup).toBe("other");
  });

  it("任务或未保存降级为等待，载入未完成保留启动直接安装资格", () => {
    const busy = autoStep(INITIAL_AUTO_STATE, autoInput(ready, { pendingTasks: 1 }), 100);
    expect(busy.install).toBe(false);
    expect(busy.state.waiting).toBe(BUSY_MESSAGE);
    expect(busy.state.startup).toBe("other");
    const notReady = autoStep(INITIAL_AUTO_STATE, autoInput(ready, { boardsReady: false }), 100);
    expect(notReady.state.waiting).toBe("等工作台载入完成再更新");
    expect(notReady.state.startup).toBe("ready");
  });

  it("条件就绪后倒计时 30 秒，到点才安装；中途等待会重置倒计时", () => {
    const start = autoStep(INITIAL_AUTO_STATE, autoInput(snap("idle")), 0);
    const waiting = autoStep(start.state, autoInput(ready), 1000);
    expect(waiting.install).toBe(false);
    expect(waiting.state.deadline).toBe(1000 + AUTO_INSTALL_DELAY_MS);
    const counting = autoStep(waiting.state, autoInput(ready), 1001);
    expect(counting.install).toBe(false);
    expect(counting.state.waiting).toBe("");
    const blocked = autoStep(counting.state, autoInput(ready, { unsavedChanges: true }), 2000);
    expect(blocked.state.deadline).toBeNull();
    expect(blocked.state.waiting).toBe(UNSAVED_MESSAGE);
    const restarted = autoStep(blocked.state, autoInput(ready), 3000);
    expect(restarted.state.deadline).toBe(3000 + AUTO_INSTALL_DELAY_MS);
    const due = autoStep(restarted.state, autoInput(ready), 3000 + AUTO_INSTALL_DELAY_MS);
    expect(due.install).toBe(true);
    expect(due.state.deadline).toBeNull();
    expect(due.state.startup).toBe("other");
  });

  it("自动安装视图与主界面文案覆盖等待、推迟、倒计时和安装中", () => {
    const view = (patch: Partial<AutoInstallState>): AutoInstallView => autoInstallView({ ...INITIAL_AUTO_STATE, ...patch }, 1000);
    expect(view({ deadline: 42_000 })).toMatchObject({ counting: true, seconds: 41 });
    expect(view({ deadline: 100 })).toMatchObject({ counting: true, seconds: 0 });
    expect(sameAutoInstallView(view({}), view({}))).toBe(true);
    expect(sameAutoInstallView(view({}), view({ deferred: true }))).toBe(false);
    expect(autoInstallText(view({ installing: true }), ready)).toContain("正在保存并重启安装");
    expect(autoInstallText(view({}), snap("downloading", { version: "2" }))).toContain("正在下载");
    expect(autoInstallText(view({ deferred: true }), ready)).toContain("本次不再自动安装");
    expect(autoInstallText(view({ deadline: 31_000 }), ready)).toContain("30 秒后");
    expect(autoInstallText(view({ waiting: BUSY_MESSAGE }), ready)).toContain(BUSY_MESSAGE);
    expect(autoInstallText(view({}), ready)).toBe(updateText(ready));
  });

  it("自动安装失败回到等待原因，手动稍后停止本轮；成功安装进入安装中", async () => {
    const changes: AutoInstallView[] = [];
    let now = 0;
    const install = vi.fn<() => Promise<{ ok: true } | { ok: false; reason?: string }>>().mockResolvedValueOnce({ ok: false, reason: BUSY_MESSAGE }).mockResolvedValueOnce({ ok: true });
    const machine = createAutoInstall({ now: () => now, install, changed: (v) => changes.push(v) });
    const installed = machine.pump(autoInput(ready));
    expect(installed.installing).toBe(true);
    await Promise.resolve();
    await Promise.resolve();
    expect(machine.view()).toMatchObject({ installing: false, waiting: BUSY_MESSAGE });
    now = AUTO_INSTALL_DELAY_MS;
    machine.pump(autoInput(ready));
    now = AUTO_INSTALL_DELAY_MS * 2;
    machine.pump(autoInput(ready));
    await Promise.resolve();
    await Promise.resolve();
    expect(machine.view().installing).toBe(true);
    expect(install).toHaveBeenCalledTimes(2);
    machine.defer();
    expect(machine.view()).toMatchObject({ deferred: true, counting: false, seconds: 0 });
    expect(changes.length).toBeGreaterThanOrEqual(4);
  });
});

describe("安装前严格保存与提交保护", () => {
  function ports(patch: Partial<UpdatePreparationPorts> = {}) {
    const guard = vi.fn();
    const base: UpdatePreparationPorts = {
      queue: { pending: () => 0, setSubmissionGuard: guard },
      saveBoards: vi.fn(async () => undefined),
      saveUi: vi.fn(async () => undefined),
      unsavedChanges: () => false,
      ...patch,
    };
    return { base, guard };
  }

  it("有任务时直接拒绝且不挂保护", async () => {
    const { base, guard } = ports({ queue: { pending: () => 2, setSubmissionGuard: vi.fn() } });
    const prep = createUpdatePreparation(base);
    expect(await prep.prepare()).toEqual({ ok: false, reason: BUSY_MESSAGE });
    expect(guard).not.toHaveBeenCalled();
  });

  it("准备期间挡住新提交，画板与界面严格落盘，并发调用合并", async () => {
    const { base, guard } = ports();
    const prep = createUpdatePreparation(base);
    const first = prep.prepare();
    const second = prep.prepare();
    expect(second).toBe(first);
    expect(guard).toHaveBeenCalledWith(expect.any(Function));
    expect(await first).toEqual({ ok: true });
    expect(base.saveBoards).toHaveBeenCalledTimes(1);
    expect(base.saveUi).toHaveBeenCalledTimes(1);
    expect(await prep.installGuard()).toEqual({ allowed: true });
    prep.release();
    expect(guard).toHaveBeenLastCalledWith(null);
  });

  it("落盘后仍有未保存改动、任一块保存抛错或队列读取抛错都失败并立刻解除保护", async () => {
    for (const scenario of [
      { patch: { unsavedChanges: () => true }, contains: UNSAVED_MESSAGE },
      { patch: { saveBoards: vi.fn(async () => { throw new Error("disk"); }), saveUi: vi.fn(async () => undefined) }, contains: "保存画板失败：disk" },
      { patch: { saveBoards: vi.fn(async () => undefined), saveUi: vi.fn(async () => { throw new Error("ui"); }) }, contains: "保存界面状态失败：ui" },
      { patch: { unsavedChanges: () => { throw new Error("check"); } }, contains: "更新准备失败：check" },
    ]) {
      const { base, guard } = ports(scenario.patch);
      const prep = createUpdatePreparation(base);
      const result = await prep.installGuard();
      expect(result.allowed).toBe(false);
      expect(result.reason).toContain(scenario.contains);
      expect(guard).toHaveBeenLastCalledWith(null);
    }
  });

  it("有未完成任务时 installGuard 也返回可读拒绝原因", async () => {
    const { base } = ports({ queue: { pending: () => 1, setSubmissionGuard: vi.fn() } });
    const prep = createUpdatePreparation(base);
    expect(await prep.installGuard()).toEqual({ allowed: false, reason: BUSY_MESSAGE });
    prep.release();
  });
});
