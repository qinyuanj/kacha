// 数据根迁移切片的内存同形端口替身：独立于桌面壳替身，供控制器、界面与双端端口契约使用。
import { PortError } from "../../../shell/port";
import { dataRootFailureKind, type DataRootMoveResult, type DataRootStatus, type DataRootStore } from "../ports";

export interface FakeDataRootStoreOptions {
  readonly root?: string;
  readonly status?: Partial<DataRootStatus>;
  readonly pickTargets?: readonly string[];
  readonly moveFiles?: number;
  readonly moveBytes?: number;
  /** 持续性的迁移失败，供壳端口替身模拟固定故障配置。 */
  readonly moveFailure?: { readonly kind: string; readonly message: string };
}

export interface DataRootPortHarness {
  readonly port: DataRootStore;
  readonly fake?: FakeDataRootStore;
  setStatus(next: Partial<DataRootStatus>): void;
  queueStatus(outcome: DataRootStatus | Error): void;
  queuePick(outcome: string | Error): void;
  queueMove(outcome: DataRootMoveResult | Error): void;
  queueMoveFailure(kind: string, message: string): void;
  calls(): { status: number; pick: number; move: number };
  moveTargets(): readonly string[];
}

type MoveQueueOutcome =
  | { kind: "result"; result: DataRootMoveResult }
  | { kind: "failure"; failureKind: string; message: string }
  | { kind: "error"; error: Error };

function cloneStatus(status: DataRootStatus): DataRootStatus {
  return { ...status };
}

function cloneResult(result: DataRootMoveResult): DataRootMoveResult {
  return { ...result };
}

function asPortError(error: Error): PortError {
  if (error instanceof PortError) return error;
  return new PortError({ kind: "failed", code: "local", message: error.message, status: 0 });
}

export class FakeDataRootStore implements DataRootStore {
  private current: DataRootStatus;
  private readonly statusQueue: (DataRootStatus | Error)[] = [];
  private readonly pickQueue: (string | Error)[] = [];
  private readonly moveQueue: MoveQueueOutcome[] = [];
  private readonly counts = { status: 0, pick: 0, move: 0 };
  private readonly targets: string[] = [];

  constructor(private readonly options: FakeDataRootStoreOptions = {}) {
    const root = options.status?.root ?? options.root ?? "/~";
    this.current = { moving: false, done: 0, total: 0, ...options.status, root };
    this.pickQueue.push(...(options.pickTargets ?? []));
  }

  setStatus(next: Partial<DataRootStatus>): void {
    this.current = { ...this.current, ...next };
  }

  queueStatus(outcome: DataRootStatus | Error): void { this.statusQueue.push(outcome); }
  queuePick(outcome: string | Error): void { this.pickQueue.push(outcome); }
  queueMove(outcome: DataRootMoveResult | Error): void {
    this.moveQueue.push(outcome instanceof Error ? { kind: "error", error: outcome } : { kind: "result", result: outcome });
  }
  queueMoveFailure(kind: string, message: string): void {
    this.moveQueue.push({ kind: "failure", failureKind: kind, message });
  }

  calls() { return { ...this.counts }; }
  moveTargets(): readonly string[] { return [...this.targets]; }

  async status(): Promise<DataRootStatus> {
    this.counts.status += 1;
    const outcome = this.statusQueue.shift();
    if (outcome instanceof Error) throw asPortError(outcome);
    if (outcome) this.current = cloneStatus(outcome);
    return cloneStatus(this.current);
  }

  async pick(): Promise<string> {
    this.counts.pick += 1;
    const outcome = this.pickQueue.shift();
    if (outcome instanceof Error) throw asPortError(outcome);
    return outcome ?? "";
  }

  async move(target: string): Promise<DataRootMoveResult> {
    this.counts.move += 1;
    this.targets.push(target);
    const outcome = this.moveQueue.shift() ?? (this.options.moveFailure ? {
      kind: "failure" as const, failureKind: this.options.moveFailure.kind, message: this.options.moveFailure.message,
    } : undefined);
    if (outcome?.kind === "error") throw asPortError(outcome.error);
    if (outcome?.kind === "failure") {
      throw new PortError({ kind: dataRootFailureKind(outcome.failureKind), code: outcome.failureKind, message: outcome.message, status: 0 });
    }
    const result = outcome?.kind === "result"
      ? cloneResult(outcome.result)
      : { root: target, files: this.options.moveFiles ?? 0, bytes: this.options.moveBytes ?? 0 };
    this.current = { ...this.current, root: result.root };
    return result;
  }
}

export function createFakeDataRootStore(options: FakeDataRootStoreOptions = {}): DataRootPortHarness {
  const fake = new FakeDataRootStore(options);
  return {
    port: fake,
    fake,
    setStatus: (next) => fake.setStatus(next),
    queueStatus: (outcome) => fake.queueStatus(outcome),
    queuePick: (outcome) => fake.queuePick(outcome),
    queueMove: (outcome) => fake.queueMove(outcome),
    queueMoveFailure: (kind, message) => fake.queueMoveFailure(kind, message),
    calls: () => fake.calls(),
    moveTargets: () => fake.moveTargets(),
  };
}
