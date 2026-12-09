// 迁移本机数据位置的一步（#161）：拦下 → 选目标 → 确认 → 准备 → 迁移 → 重映射界面状态 → 收尾。
// 搬字节与校验在 Go 侧（internal/storage + internal/moveroot）；这里只管顺序与页面状态。
import { moveBlockedReason, moveMessageOf, remapUiState, type MoveGuard } from "../core/dataRoot";
import { parseUiState, serializeUiState } from "../core/uiState";
import { portFailureOf, type ShellPort } from "../shell/port";

/** 迁移前后的准备与收尾由工作台给：落盘、拦新提交、重新载入。 */
export interface DataRootActions {
	/** 迁移前：把未落盘的画板全部写完，并阻止新的冲突操作。 */
	prepare(): Promise<void>;
	/** 迁移结束（成败都调）：解除准备期的阻止；moved 时重新载入页面，让数据根地址重新读一次。 */
	finish(moved: boolean): void;
	/** 现在能不能开始迁移。 */
	guard(): MoveGuard;
}

const CANCELLED = moveMessageOf({ kind: "cancelled" });

export function confirmTextOf(target: string): string {
	return `把本机数据迁到 ${target}？\n\n数据会完整复制到新位置，确认无误后再切换；旧位置会保留不动。`;
}

/** 界面状态里存的是绝对路径：换根之后它们要跟着搬到新位置，否则重启恢复会找不到画板。 */
async function rebaseUiState(port: ShellPort, from: string, to: string): Promise<void> {
	const text = await port.meta.readUiState();
	if (text === null) return;
	await port.meta.writeUiState(serializeUiState(remapUiState(parseUiState(text), from, to)));
}

/** 迁移并报告结局；失败时抛出去，由调用方决定怎么说。 */
async function moveAndRebase(port: ShellPort, target: string, from: string): Promise<string> {
	const result = await port.dataRoot.move(target);
	await rebaseUiState(port, from, result.root);
	return moveMessageOf({ kind: "moved", root: result.root, files: result.files });
}

/** 组装迁移前后的准备、收尾与忙碌判定；仅在迁移期内持有提交守卫，避免误清更新准备守卫。 */
export function createDataRootActions(input: {
	movingRef: { current: boolean };
	flushAll(): Promise<void>;
	hasUnsavedChanges(): boolean;
	pendingCount(): number;
	packBusy: boolean;
	setSubmissionGuard(guard: (() => void) | null): void;
	toast(message: string): void;
	reload(): void;
}): DataRootActions {
	const release = () => {
		if (!input.movingRef.current) return;
		input.movingRef.current = false;
		input.setSubmissionGuard(null);
	};
	return {
		prepare: async () => {
			input.movingRef.current = true;
			input.setSubmissionGuard(() => input.toast("正在迁移数据位置，请等它结束"));
			await input.flushAll();
			if (input.hasUnsavedChanges()) {
				release();
				throw new Error("仍有未保存的画板改动，请先保存后再迁移数据位置");
			}
		},
		finish: (moved: boolean) => {
			release();
			if (moved) input.reload();
		},
		guard: () => ({
			pending: input.pendingCount(),
			packBusy: input.packBusy,
			moving: input.movingRef.current,
		}),
	};
}

/** 已经拦过、选过、确认过：先落盘再迁移，成败都解除准备期阻止。 */
async function runPrepared(port: ShellPort, actions: DataRootActions, target: string, from: string, report: (message: string) => void): Promise<void> {
	try {
		await actions.prepare();
		report(await moveAndRebase(port, target, from));
		actions.finish(true);
	} catch (e) {
		// 失败时数据根没动：解除准备期的阻止，让用户接着干活。
		report(moveMessageOf({ kind: "failed", message: portFailureOf(e).message || "迁移失败" }));
		actions.finish(false);
	}
}

/** 走完一步迁移；每一步的结局都用 report 说出来，不吞成成功。 */
export async function performMove(port: ShellPort, actions: DataRootActions, report: (message: string) => void): Promise<void> {
	const blocked = moveBlockedReason(actions.guard());
	if (blocked) return report(blocked);
	const target = await port.dataRoot.pick();
	if (target === "") return report(CANCELLED);
	const from = (await port.dataRoot.status()).root;
	if (!(await port.ui.ask(confirmTextOf(target)))) return report(CANCELLED);
	await runPrepared(port, actions, target, from, report);
}
