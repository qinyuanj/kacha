// 数据根迁移切片的无头控制器：自管迁移中状态、提交阻断、落盘与重映射顺序，并把结局写入视图。
import { errorText } from "../../core/errors";
import type { DataRootPorts } from "./ports";
import {
  confirmTextOf,
  DATA_ROOT_BLOCKED_TOAST,
  DATA_ROOT_UNSAVED_MESSAGE,
  moveBlockedReason,
  moveMessageOf,
  type MoveGuard,
} from "./rules";

const CANCELLED = moveMessageOf({ kind: "cancelled" });

export interface DataRootSliceView {
  readonly root: string | null;
  readonly busy: boolean;
  readonly moving: boolean;
  readonly message: string | null;
}

const INITIAL_VIEW: DataRootSliceView = { root: null, busy: false, moving: false, message: null };

export class DataRootController {
  private readonly watchers = new Set<() => void>();
  private view: DataRootSliceView = INITIAL_VIEW;
  private refreshSeq = 0;

  constructor(private readonly ports: DataRootPorts) {}

  readonly subscribe = (listener: () => void): (() => void) => {
    const bucket = this.watchers;
    bucket.add(listener);
    return () => {
      bucket.delete(listener);
    };
  };

  readonly getView = (): DataRootSliceView => this.view;

  private publish(patch: Partial<DataRootSliceView>): void {
    this.view = { ...this.view, ...patch };
    for (const listener of [...this.watchers]) listener();
  }

  /** 读取当前数据根；只接受最后一次请求的结果，读失败显示空地址而不伪装读到了位置。 */
  async refresh(): Promise<void> {
    const mine = ++this.refreshSeq;
    try {
      const status = await this.ports.store.status();
      if (mine !== this.refreshSeq) return;
      this.publish({ root: status.root });
    } catch {
      if (mine !== this.refreshSeq) return;
      this.publish({ root: "" });
    }
  }

  private currentGuard(): MoveGuard {
    const workbench = this.ports.workbench;
    return { pending: workbench.pendingTasks(), packBusy: workbench.packBusy(), moving: this.view.moving };
  }

  private release(): void {
    if (!this.view.moving) return;
    this.publish({ moving: false });
    this.ports.workbench.setSubmissionGuard(null);
  }

  private finish(moved: boolean): void {
    this.release();
    if (moved) this.ports.reload();
  }

  private beginPreparation(): void {
    this.publish({ moving: true });
    this.ports.workbench.setSubmissionGuard(() => this.ports.notify(DATA_ROOT_BLOCKED_TOAST));
  }

  private reportFailure(error: unknown): void {
    this.publish({ message: moveMessageOf({ kind: "failed", message: errorText(error) || "迁移失败" }) });
  }

  private async runPrepared(target: string, fromRoot: string): Promise<void> {
    try {
      this.beginPreparation();
      await this.ports.workbench.flushBoards();
      if (this.ports.workbench.hasUnsavedChanges()) throw new Error(DATA_ROOT_UNSAVED_MESSAGE);
      const result = await this.ports.store.move(target);
      await this.ports.preferences.remapDataRoot(fromRoot, result.root);
      this.publish({ root: result.root, message: moveMessageOf({ kind: "moved", root: result.root, files: result.files }) });
      this.finish(true);
    } catch (error) {
      this.reportFailure(error);
      this.finish(false);
    }
  }

  /** 一步迁移：空闲检查 → 选目标 → 读旧根 → 确认 → 落盘 → 迁移 → 重映射 → 释放并重载。 */
  async move(): Promise<void> {
    if (this.view.busy) return;
    this.publish({ busy: true, message: null });
    try {
      const blocked = moveBlockedReason(this.currentGuard());
      if (blocked) { this.publish({ message: blocked }); return; }
      const target = await this.ports.store.pick();
      if (target === "") { this.publish({ message: CANCELLED }); return; }
      const fromRoot = (await this.ports.store.status()).root;
      this.publish({ root: fromRoot });
      if (!(await this.ports.confirm(confirmTextOf(target)))) { this.publish({ message: CANCELLED }); return; }
      await this.runPrepared(target, fromRoot);
    } catch (error) {
      this.reportFailure(error);
    } finally {
      this.release();
      this.publish({ busy: false });
    }
  }
}
