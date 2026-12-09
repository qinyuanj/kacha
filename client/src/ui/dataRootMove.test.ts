// 迁移一步的接线（#161）：确认文案、界面状态缺席时的行为、失败时的收尾。
import { describe, expect, it, vi } from "vitest";
import { createFakePort } from "../shell/testing/fakePort";
import { confirmTextOf, createDataRootActions, performMove, type DataRootActions } from "./dataRootMove";

function actions(): DataRootActions {
	return { prepare: vi.fn(async () => undefined), finish: vi.fn(), guard: () => ({ pending: 0, packBusy: false, moving: false }) };
}

describe("迁移一步", () => {
	it("确认文案说清目标、复制完成后再切换与旧位置保留", () => {
		const text = confirmTextOf("D:\\新位置");
		expect(text).toContain("D:\\新位置");
		expect(text).toContain("复制");
		expect(text).toContain("旧位置");
		expect(text).not.toContain("逐字节校验");
	});

	it("没有界面状态可写时照样迁移完成，不因重映射失败而中断", async () => {
		const port = createFakePort({ userRoot: "C:\\data", pickTargets: ["D:\\新位置"], moveFiles: 2 });
		port.meta.readUiState = async () => null;
		const a = actions();
		const report = vi.fn();
		await performMove(port, a, report);
		expect(port.calls.moveTargets).toEqual(["D:\\新位置"]);
		expect(report).toHaveBeenCalledWith(expect.stringContaining("2"));
		expect(a.finish).toHaveBeenCalledWith(true);
		expect(port.calls.uiStateWrites).toEqual([]);
	});

	it("用户否认确认时不落盘也不迁移", async () => {
		const port = createFakePort({ pickTargets: ["D:\\新位置"] });
		port.ui.ask = async () => false;
		const a = actions();
		const report = vi.fn();
		await performMove(port, a, report);
		expect(a.prepare).not.toHaveBeenCalled();
		expect(port.calls.moveTargets ?? []).toEqual([]);
		expect(report).toHaveBeenCalledWith(expect.stringContaining("取消"));
	});

	it("准备阶段存在未落盘改动时拒绝迁移并释放守卫，非迁移期 finish 不误清既有守卫", async () => {
		const movingRef = { current: false };
		const guards: (((() => void) | null))[] = [];
		const reloaded = vi.fn();
		const toasts: string[] = [];
		let unsaved = true;
		let pending = 2;
		const built = createDataRootActions({
			movingRef,
			flushAll: async () => undefined,
			hasUnsavedChanges: () => unsaved,
			pendingCount: () => pending,
			packBusy: false,
			setSubmissionGuard: (g) => guards.push(g),
			toast: (m) => toasts.push(m),
			reload: reloaded,
		});
		expect(built.guard()).toEqual({ pending: 2, packBusy: false, moving: false });
		built.finish(false);
		expect(guards).toEqual([]);

		pending = 0;
		const port = createFakePort({ userRoot: "C:\\data", pickTargets: ["D:\\新位置"] });
		const report = vi.fn();
		await performMove(port, built, report);
		expect(report).toHaveBeenCalledWith(expect.stringContaining("未保存"));
		expect(movingRef.current).toBe(false);
		expect(guards.at(-1)).toBeNull();

		unsaved = false;
		await built.prepare();
		guards.at(-1)?.();
		expect(toasts).toEqual(["正在迁移数据位置，请等它结束"]);
		built.finish(true);
		expect(reloaded).toHaveBeenCalledTimes(1);
	});
});
