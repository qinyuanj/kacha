// 画板包切片的无头控制器：自管弹窗、体量预览、进度、忙碌态、菜单与临时提示。
import { errorText } from "../../core/errors";
import { confirmDialog, exportPackStep, exportPlanStep, IMPORT_PHASES, packImportOutcome, progressDialog } from "./ops";
import type { BoardPackBoards, BoardPackPort, PackProgress } from "./ports";
import type { PackDialogState } from "./view";

export interface BoardPackSliceView {
  readonly dialog: PackDialogState | null;
  readonly menu: { x: number; y: number } | null;
  /** 导入或导出正在执行进度阶段：供数据根迁移读取的只读忙碌态。 */
  readonly packBusy: boolean;
  readonly modalOpen: boolean;
  readonly progress: PackProgress;
  readonly notice: string | null;
  readonly userRoot: string | null;
}

const EMPTY_PROGRESS: PackProgress = { done: 0, total: 0 };
const NOTICE_MS = 4000;

export class BoardPackController {
  private readonly listeners = new Set<() => void>();
  private view: BoardPackSliceView;
  private unsubscribeProgress: (() => void) | null = null;
  private started = false;
  private noticeTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(private readonly port: BoardPackPort, private readonly boards: BoardPackBoards) {
    this.view = {
      dialog: null, menu: null, packBusy: false, modalOpen: false,
      progress: EMPTY_PROGRESS, notice: null, userRoot: port.userRoot,
    };
    this.start();
  }

  readonly subscribe = (listener: () => void): (() => void) => { this.listeners.add(listener); return () => { this.listeners.delete(listener); }; };

  readonly getView = (): BoardPackSliceView => this.view;

  private publish(patch: Partial<BoardPackSliceView>): void {
    const next = { ...this.view, ...patch, userRoot: this.port.userRoot };
    next.packBusy = next.dialog?.stage === "progress";
    next.modalOpen = next.dialog !== null || next.menu !== null;
    this.view = next;
    for (const listener of [...this.listeners]) listener();
  }

  private showProgress(title: string): void {
    this.publish({ dialog: progressDialog(title), progress: EMPTY_PROGRESS });
  }

  private setDialog(dialog: PackDialogState | null): void {
    this.publish({ dialog });
  }

  private setNotice(text: string): void {
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.publish({ notice: text });
    this.noticeTimer = setTimeout(() => { this.noticeTimer = null; this.publish({ notice: null }); }, NOTICE_MS);
  }

  dismissNotice(): void {
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = null;
    this.publish({ notice: null });
  }

  /** 导出前预览：先让画板落盘，再计算体量与缺图清单。 */
  async prepareExport(key: string): Promise<void> {
    const userRoot = this.port.userRoot;
    if (!userRoot || this.view.packBusy) return;
    try {
      await this.boards.flushAll();
      const board = this.boards.getBoard(key);
      const boardFile = this.boards.boardFileName(key);
      if (!board || !boardFile) return;
      const step = await exportPlanStep(this.port, board, boardFile, userRoot, (title) => this.showProgress(title));
      if (step.kind === "failed") { this.setDialog(null); this.setNotice(step.text); return; }
      this.setDialog(confirmDialog(step.boardFile, step.plan, step.contents));
    } catch (e) {
      this.setDialog(null);
      this.setNotice(`无法导出画板包：${errorText(e)}`);
    }
  }

  async confirmExport(): Promise<void> {
    const userRoot = this.port.userRoot;
    const state = this.view.dialog;
    if (!userRoot || state?.stage !== "confirmExport") return;
    const result = await exportPackStep(this.port, state.boardFile, state.plan, state.contents, (title) => this.showProgress(title));
    this.setDialog(null);
    this.setNotice(result.text);
  }

  async importPack(): Promise<void> {
    if (!this.port.userRoot || this.view.packBusy) return;
    const outcome = await packImportOutcome(
      this.port,
      this.boards,
      (title) => this.showProgress(title),
      (phase) => {
        const dialog = this.view.dialog;
        if (dialog?.stage === "progress") this.publish({ dialog: { ...dialog, detail: IMPORT_PHASES[phase] } });
      },
    );
    if (outcome.kind === "dialog") { this.setDialog(outcome.state); return; }
    if (outcome.kind === "message") { this.setDialog(null); await this.port.message(outcome.text); return; }
    this.setDialog(null);
    if (outcome.text) this.setNotice(outcome.text);
  }

  toggleMenu(at: { x: number; y: number }): void {
    this.publish({ menu: this.view.menu ? null : at });
  }

  closeMenu(): void {
    if (this.view.menu) this.publish({ menu: null });
  }

  pickMenu(action: "importPack" | "exportPack", activeKey: string | null): void {
    this.closeMenu();
    if (action === "importPack") { void this.importPack(); return; }
    if (activeKey) void this.prepareExport(activeKey);
  }

  cancelProgress(): void {
    if (this.view.dialog?.stage === "progress") void this.port.store.io.cancel(true);
  }

  closeDialog(): void {
    if (this.view.dialog?.stage === "progress") return;
    this.setDialog(null);
  }

  start(): void {
    if (this.started) return;
    this.started = true;
    this.unsubscribeProgress = this.port.onProgress((progress) => this.publish({ progress }));
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.unsubscribeProgress?.();
    this.unsubscribeProgress = null;
    if (this.noticeTimer) clearTimeout(this.noticeTimer);
    this.noticeTimer = null;
  }
}
