// 自动更新与更新说明的无头控制器：快照轮询、15 分钟排程、自动安装、安装前保护、
// 已读版本与更新后横幅都收口在这里；React 只订阅快照并渲染切片组件。
import { shouldShowUpdateNotice } from "./changelog";
import { emptySnapshot, sameUpdateSnapshot, type UpdateSnapshot } from "./update";
import {
  createAutoInstall, IDLE_AUTO_VIEW, sameAutoInstallView,
  type AutoInstall, type AutoInstallView, type InstallOutcome,
} from "./updateAutoInstall";
import { createUpdatePreparation, type UpdatePreparation, type UpdatePreparationPorts } from "./updatePreparation";
import { createUpdateScheduler, type UpdateScheduler } from "./updateScheduler";
import type { UpdatePorts, UpdateWorkbenchFacts } from "./ports";

const POLL_MS = 500;
const IDLE_POLL_MS = 5000;
const AUTO_INSTALL_POLL_MS = 500;

export interface InstallState {
  preparing: boolean;
  prepareError: string;
  installError: string;
}

export interface UpdateSliceView {
  readonly snapshot: UpdateSnapshot;
  readonly loaded: boolean;
  readonly state: InstallState;
  readonly auto: AutoInstallView;
  /** 更新后横幅显示的当前版本；空串表示不显示。 */
  readonly notice: string;
  readonly changelogOpen: boolean;
  /** 当前产品版本；尚未拿到时为空串。 */
  readonly version: string;
  readonly enabled: boolean;
}

export interface UpdateClock {
  now(): number;
  schedule(ms: number, run: () => void): () => void;
}

function browserClock(): UpdateClock {
  return {
    now: () => Date.now(),
    schedule: (ms, run) => {
      const timer = setTimeout(run, ms);
      return () => clearTimeout(timer);
    },
  };
}

function isBusy(phase: UpdateSnapshot["phase"]): boolean {
  return phase === "checking" || phase === "downloading" || phase === "installing";
}

function failureMessage(error: unknown, fallback: string): string {
  if (error && typeof error === "object" && "message" in error) {
    const message = (error as { message?: unknown }).message;
    if (typeof message === "string" && message) return message;
  }
  return fallback;
}

const INITIAL_INSTALL_STATE: InstallState = { preparing: false, prepareError: "", installError: "" };

function registerListener(listeners: Set<() => void>, listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export class UpdateController {
  private readonly clock: UpdateClock;
  private readonly autoMachine: AutoInstall;
  private readonly listeners = new Set<() => void>();
  private view: UpdateSliceView;
  private snapshot: UpdateSnapshot = emptySnapshot();
  private loaded = false;
  private installState: InstallState = INITIAL_INSTALL_STATE;
  private autoView: AutoInstallView = IDLE_AUTO_VIEW;
  private notice = "";
  private lastSeenVersion: string | undefined;
  private preferencesLoaded = false;
  private preferencesReadFailed = false;
  private preferencesLoading = false;
  private changelogOpen = false;
  private started = false;
  private scheduler: UpdateScheduler | null = null;
  private stopScheduler: (() => void) | null = null;
  private cancelPoll: (() => void) | null = null;
  private cancelAutoTick: (() => void) | null = null;
  private preparation: UpdatePreparation | null = null;

  constructor(private readonly ports: UpdatePorts, clock: UpdateClock = browserClock()) {
    this.clock = clock;
    this.view = {
      snapshot: this.snapshot, loaded: false, state: INITIAL_INSTALL_STATE, auto: IDLE_AUTO_VIEW,
      notice: "", changelogOpen: false, version: ports.workbench.facts().version ?? "",
      enabled: ports.local.enabled,
    };
    this.autoMachine = createAutoInstall({
      now: () => this.clock.now(),
      install: () => this.install(),
      changed: (view) => this.setAutoView(view),
    });
  }

  readonly subscribe = (listener: () => void): (() => void) => registerListener(this.listeners, listener);

  readonly getView = (): UpdateSliceView => this.view;

  start(): void {
    if (this.started) return;
    this.started = true;
    if (this.ports.local.enabled) {
      void this.refresh();
      this.scheduler = createUpdateScheduler({
        snapshot: () => this.snapshot,
        check: () => { void this.checkNow(); },
        schedule: (ms, run) => this.clock.schedule(ms, run),
        now: () => this.clock.now(),
      });
      this.stopScheduler = this.scheduler.start();
      this.schedulePoll();
    }
    if (this.ports.workbench.facts().metadataReady) void this.loadPreferences();
    this.scheduleAutoTick();
    this.pumpAuto();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.stopScheduler?.();
    this.stopScheduler = null;
    this.scheduler = null;
    this.cancelPoll?.();
    this.cancelPoll = null;
    this.cancelAutoTick?.();
    this.cancelAutoTick = null;
  }

  /** 工作台版本、就绪状态或启动读取完成后调用；只更新横幅与已读基线。 */
  environmentChanged(): void {
    const facts = this.ports.workbench.facts();
    this.ensurePreferences(facts);
    this.reconcileEnvironment(facts);
  }

  private reconcileEnvironment(facts: UpdateWorkbenchFacts): void {
    this.recordBaseline(facts);
    this.notice = this.noticeFor(facts);
    this.publish();
  }

  private ensurePreferences(facts: UpdateWorkbenchFacts): void {
    if (this.preferencesLoaded || this.preferencesLoading || !facts.metadataReady) return;
    void this.loadPreferences();
  }

  private recordBaseline(facts: UpdateWorkbenchFacts): void {
    const firstSeen = this.lastSeenVersion === undefined && !this.preferencesReadFailed;
    if (facts.version && this.preferencesLoaded && firstSeen) this.persistLastSeen(facts.version, true);
  }

  private noticeFor(facts: UpdateWorkbenchFacts): string {
    if (!facts.ready || !facts.version) return "";
    return shouldShowUpdateNotice(facts.version, this.lastSeenVersion) ? facts.version : "";
  }

  async refresh(options: { reschedulePoll?: boolean } = {}): Promise<void> {
    if (!this.ports.local.enabled) return;
    try {
      const next = await this.ports.local.status();
      const changed = !this.loaded || !sameUpdateSnapshot(this.snapshot, next);
      this.snapshot = next;
      this.loaded = true;
      if (changed) {
        this.scheduler?.reschedule();
        if (options.reschedulePoll !== false) this.schedulePoll();
        this.pumpAuto();
        this.publish();
      }
    } catch {
      // 轮询失败不打断界面：下一次再读。
    }
  }

  async checkNow(): Promise<InstallOutcome> {
    this.setInstall({ preparing: false, prepareError: "", installError: "" });
    try {
      await this.ports.local.check();
      await this.refresh();
      return { ok: true };
    } catch (error) {
      const reason = failureMessage(error, "检查更新失败");
      this.setInstall({ preparing: false, prepareError: "", installError: reason });
      return { ok: false, reason };
    }
  }

  async install(): Promise<InstallOutcome> {
    this.setInstall({ preparing: true, prepareError: "", installError: "" });
    const preparation = this.preparation ?? createUpdatePreparation(this.preparationPorts());
    this.preparation = preparation;
    try {
      const result = await preparation.installGuard();
      if (!result.allowed) {
        const reason = result.reason ?? "更新准备失败";
        this.setInstall({ preparing: false, prepareError: reason, installError: "" });
        return { ok: false, reason };
      }
      await this.ports.local.install();
      this.setInstall({ preparing: false, prepareError: "", installError: "" });
      return { ok: true };
    } catch (error) {
      preparation.release();
      this.preparation = null;
      const reason = failureMessage(error, "安装失败");
      this.setInstall({ preparing: false, prepareError: "", installError: reason });
      return { ok: false, reason };
    } finally {
      await this.refresh();
    }
  }

  defer(): void {
    this.autoMachine.defer();
  }

  openChangelog(): void {
    const version = this.ports.workbench.facts().version;
    if (version) this.persistLastSeen(version, false);
    this.changelogOpen = true;
    this.publish();
  }

  closeChangelog(): void {
    this.changelogOpen = false;
    this.publish();
  }

  dismissNotice(): void {
    const version = this.ports.workbench.facts().version;
    if (version) this.persistLastSeen(version, false);
  }

  private persistLastSeen(version: string, recordBaseline: boolean): void {
    this.lastSeenVersion = version;
    this.notice = "";
    const write = this.ports.preferences.writeLastSeenVersion(version);
    void write.then((result) => {
      if (result === "read_failed") {
        this.preferencesReadFailed = true;
        if (recordBaseline) this.lastSeenVersion = undefined;
      }
    }).catch(() => undefined);
    this.publish();
  }

  private async loadPreferences(): Promise<void> {
    if (this.preferencesLoading || this.preferencesLoaded) return;
    this.preferencesLoading = true;
    try {
      const read = await this.ports.preferences.readLastSeenVersion();
      this.lastSeenVersion = read.lastSeenVersion;
      this.preferencesReadFailed = read.readFailed;
      this.preferencesLoaded = !read.readFailed;
    } catch {
      this.preferencesReadFailed = true;
      this.preferencesLoaded = false;
    }
    this.preferencesLoading = false;
    this.reconcileEnvironment(this.ports.workbench.facts());
  }

  private preparationPorts(): UpdatePreparationPorts {
    return {
      queue: {
        pending: () => this.ports.workbench.facts().pendingTasks,
        setSubmissionGuard: (guard) => this.ports.workbench.setSubmissionGuard(guard),
      },
      saveBoards: () => this.ports.workbench.saveBoards(),
      saveUi: () => this.ports.workbench.saveUi(),
      unsavedChanges: () => this.ports.workbench.facts().unsavedChanges,
    };
  }

  private pumpAuto(): void {
    const facts = this.ports.workbench.facts();
    const view = this.autoMachine.pump({
      snapshot: this.snapshot,
      loaded: this.loaded,
      boardsReady: facts.boardsReady,
      settingsLoaded: facts.settingsLoaded,
      pendingTasks: facts.pendingTasks,
      unsavedChanges: facts.unsavedChanges,
    });
    this.setAutoView(view);
  }

  private setAutoView(view: AutoInstallView): void {
    if (sameAutoInstallView(this.autoView, view)) return;
    this.autoView = view;
    this.publish();
  }

  private setInstall(state: InstallState): void {
    if (this.installState.preparing === state.preparing
      && this.installState.prepareError === state.prepareError
      && this.installState.installError === state.installError) return;
    this.installState = state;
    this.publish();
  }

  private schedulePoll(): void {
    this.cancelPoll?.();
    this.cancelPoll = null;
    if (!this.started || !this.ports.local.enabled) return;
    this.cancelPoll = this.clock.schedule(isBusy(this.snapshot.phase) ? POLL_MS : IDLE_POLL_MS, () => {
      this.cancelPoll = null;
      void this.refresh({ reschedulePoll: false }).then(() => { this.schedulePoll(); });
    });
  }

  private scheduleAutoTick(): void {
    if (!this.started) return;
    this.cancelAutoTick = this.clock.schedule(AUTO_INSTALL_POLL_MS, () => {
      this.cancelAutoTick = null;
      this.pumpAuto();
      this.environmentChanged();
      this.scheduleAutoTick();
    });
  }

  private publish(): void {
    const facts = this.ports.workbench.facts();
    const next: UpdateSliceView = {
      snapshot: this.snapshot,
      loaded: this.loaded,
      state: this.installState,
      auto: this.autoView,
      notice: this.notice,
      changelogOpen: this.changelogOpen,
      version: facts.version ?? "",
      enabled: this.ports.local.enabled,
    };
    const prev = this.view;
    if (prev.snapshot === next.snapshot && prev.loaded === next.loaded && prev.state === next.state
      && prev.auto === next.auto && prev.notice === next.notice && prev.changelogOpen === next.changelogOpen
      && prev.version === next.version && prev.enabled === next.enabled) return;
    this.view = next;
    for (const listener of this.listeners) listener();
  }
}
