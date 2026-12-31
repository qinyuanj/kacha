import { describe, expect, it, vi } from "vitest";
import { createUpdatePreparation } from "../slices/update/updatePreparation";
import { createSubmissionGuardHub, type SubmissionGuard } from "./submissionGuards";

type Install = (guard: SubmissionGuard | null) => void;

function hubWithSpy() {
  const install = vi.fn<Install>();
  return { hub: createSubmissionGuardHub(install), install };
}

function latestGuard(install: ReturnType<typeof vi.fn<Install>>): SubmissionGuard {
  const guard = install.mock.calls.at(-1)?.[0];
  expect(guard).toBeTruthy();
  return guard!;
}

describe("独立作用域提交阻断", () => {
  it("多个作用域同时阻断时合成调用全部守卫；清除一个不误清另一个，全清才向运行器传 null", () => {
    const { hub, install } = hubWithSpy();
    const update = hub.scope("update");
    const dataRoot = hub.scope("data-root");
    expect(hub.scope("update")).toBe(update);
    const updateGuard = vi.fn();
    const dataRootGuard = vi.fn();

    update.set(updateGuard);
    dataRoot.set(dataRootGuard);
    expect(install).toHaveBeenCalledTimes(2);
    latestGuard(install)();
    expect(updateGuard).toHaveBeenCalledTimes(1);
    expect(dataRootGuard).toHaveBeenCalledTimes(1);

    dataRoot.set(null);
    const remaining = latestGuard(install);
    remaining();
    expect(updateGuard).toHaveBeenCalledTimes(2);
    expect(dataRootGuard).toHaveBeenCalledTimes(1);

    update.set(null);
    expect(install).toHaveBeenLastCalledWith(null);
    update.set(null);
    dataRoot.set(null);
    expect(install).toHaveBeenCalledTimes(4);
  });

  it("自动更新准备清除自己的守卫时保留数据根守卫；数据根清除时也保留更新准备守卫", async () => {
    const { hub, install } = hubWithSpy();
    const update = hub.scope("update");
    const dataRoot = hub.scope("data-root");
    const preparation = createUpdatePreparation({
      queue: { pending: () => 0, setSubmissionGuard: update.set },
      saveBoards: async () => undefined,
      saveUi: async () => undefined,
      unsavedChanges: () => false,
    });
    await expect(preparation.prepare()).resolves.toEqual({ ok: true });
    const rootGuard = vi.fn();
    dataRoot.set(rootGuard);

    preparation.release();
    const kept = latestGuard(install);
    kept();
    expect(rootGuard).toHaveBeenCalledTimes(1);

    await expect(preparation.prepare()).resolves.toEqual({ ok: true });
    dataRoot.set(null);
    latestGuard(install)();
    expect(rootGuard).toHaveBeenCalledTimes(1);
    preparation.release();
    expect(install).toHaveBeenLastCalledWith(null);
  });
});
