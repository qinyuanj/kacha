// 工作台顶部提示条：更新状态、保存失败、配置告警、用量上限、归档与画板提示。
import type { Board } from "../core/board";
import type { SizeTier } from "../core/boardSize";
import { saveFailureNotice } from "./appHelpers";
import { ARCHIVE_TEXT, MANAGE_BOARDS_TEXT, usageLimitText } from "./boardText";
import type { UpdateStatusView } from "./updateView";

export interface SaveFailure { key: string; board: Board; saveError: string; missing: boolean; conflicted: boolean }

export interface AppNoticesProps {
  failures: SaveFailure[];
  tableError: string | null;
  settingsFileProblem: string | null;
  settingsOpen: boolean;
  usageNotice: { level: SizeTier; total: number; limit: number } | null;
  activeArchived: boolean;
  boardNotice: string | null;
  updateStatus: UpdateStatusView;
  onDismissTableError(): void;
  onOpenSettings(): void;
  onManageBoards(trigger: HTMLElement): void;
  onDismissUsage(): void;
  onUnarchive(): void;
  onCopyArchived(): void;
  onDismissBoardNotice(): void;
  onDeferUpdate(): void;
  onReload(key: string): void;
  onRetrySave(key: string): void;
  onExportPack(key: string): void;
  onCloseMissing(key: string): void;
}

export function SaveFailureBar({ board, saveError, missing, conflicted, onReload, onRetry, onExport, onClose }: {
  board: Board; saveError: string; missing: boolean; conflicted: boolean;
  onReload(): void; onRetry(): void; onExport(): void; onClose(): void;
}) {
  const notice = saveFailureNotice({ saveError, missing, conflicted });
  return (
    <div className="bar bar-error">
      <span>「{board.title}」{saveError}{notice.note}</span>
      {notice.actions.includes("reload") && <button onClick={onReload}>重新载入</button>}
      {notice.actions.includes("retry") && <button onClick={onRetry}>重试保存</button>}
      {notice.actions.includes("export") && <button onClick={onExport}>导出画板包</button>}
      {notice.actions.includes("close") && <button onClick={onClose}>关闭</button>}
    </div>
  );
}

export function UsageLimitBar({ level, total, limit, onManage, onDismiss }: {
  level: SizeTier; total: number; limit: number; onManage(trigger: HTMLElement): void; onDismiss(): void;
}) {
  return (
    <div className={`bar ${level === "alert" ? "bar-alert" : "bar-warn"} usage-limit-notice`} role="status" data-usage-level={level}>
      <span>{usageLimitText(level, total, limit)}</span>
      <button onClick={(e) => onManage(e.currentTarget)}>{MANAGE_BOARDS_TEXT}</button>
      <button className="link" aria-label="关闭用量提醒" onClick={onDismiss}>关闭</button>
    </div>
  );
}

export function ArchivedBar({ onUnarchive, onCopy }: { onUnarchive(): void; onCopy(): void }) {
  return (
    <div className="bar bar-info archived-notice" role="status">
      <span>{ARCHIVE_TEXT.banner}</span>
      <button onClick={onUnarchive}>{ARCHIVE_TEXT.unarchive}</button>
      <button onClick={onCopy}>{ARCHIVE_TEXT.copy}</button>
    </div>
  );
}

function UpdateStatusBar({ view, onDefer }: { view: UpdateStatusView; onDefer(): void }) {
  return (
    <div className="bar bar-info update-status" role="status" data-update-phase={view.phase}>
      <span>{view.text}</span>
      {view.canDefer && <button onClick={onDefer}>稍后</button>}
    </div>
  );
}

function ConfigWarnings({ tableError, settingsFileProblem, settingsOpen, onDismissTableError, onOpenSettings }: {
  tableError: string | null; settingsFileProblem: string | null; settingsOpen: boolean;
  onDismissTableError(): void; onOpenSettings(): void;
}) {
  return (
    <>
      {tableError && (
        <div className="bar bar-warn">
          <span>{tableError}（已改用默认模型配置）</span>
          <button onClick={onDismissTableError}>知道了</button>
        </div>
      )}
      {settingsFileProblem && !settingsOpen && (
        <div className="bar bar-warn">
          <span>{settingsFileProblem}</span>
          <button onClick={onOpenSettings}>打开高级设置</button>
        </div>
      )}
    </>
  );
}

export function AppNotices(props: AppNoticesProps) {
  return (
    <>
      {props.updateStatus.visible && <UpdateStatusBar view={props.updateStatus} onDefer={props.onDeferUpdate} />}
      {props.failures.map((f) => (
        <SaveFailureBar
          key={f.key} board={f.board} saveError={f.saveError} missing={f.missing} conflicted={f.conflicted}
          onReload={() => props.onReload(f.key)} onRetry={() => props.onRetrySave(f.key)}
          onExport={() => props.onExportPack(f.key)} onClose={() => props.onCloseMissing(f.key)}
        />
      ))}
      <ConfigWarnings
        tableError={props.tableError} settingsFileProblem={props.settingsFileProblem} settingsOpen={props.settingsOpen}
        onDismissTableError={props.onDismissTableError} onOpenSettings={props.onOpenSettings}
      />
      {props.usageNotice && (
        <UsageLimitBar
          level={props.usageNotice.level} total={props.usageNotice.total} limit={props.usageNotice.limit}
          onManage={props.onManageBoards} onDismiss={props.onDismissUsage}
        />
      )}
      {props.activeArchived && <ArchivedBar onUnarchive={props.onUnarchive} onCopy={props.onCopyArchived} />}
      {props.boardNotice && (
        <div className="bar bar-warn">
          <span>{props.boardNotice}</span>
          <button onClick={props.onDismissBoardNotice}>知道了</button>
        </div>
      )}
    </>
  );
}
