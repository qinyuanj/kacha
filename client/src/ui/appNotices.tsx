import type { Board } from "../core/board";
import { saveFailureNotice } from "./appHelpers";
import { ARCHIVE_TEXT } from "./boardText";
import { UpdateStatusBar } from "../slices/update/UpdateBars";
import { UsageLimitBar } from "../slices/usage/UsageLimitBar";
import { useBoardPack } from "../slices/boardPack";

export interface SaveFailure { key: string; board: Board; saveError: string; missing: boolean; conflicted: boolean }

export interface AppNoticesProps {
  failures: SaveFailure[];
  tableError: string | null;
  settingsFileProblem: string | null;
  settingsOpen: boolean;
  activeArchived: boolean;
  boardNotice: string | null;
  onDismissTableError(): void;
  onOpenSettings(): void;
  onManageBoards(trigger: HTMLElement): void;
  onUnarchive(): void;
  onCopyArchived(): void;
  onDismissBoardNotice(): void;
  onReload(key: string): void;
  onRetrySave(key: string): void;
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


export function ArchivedBar({ onUnarchive, onCopy }: { onUnarchive(): void; onCopy(): void }) {
  return (
    <div className="bar bar-info archived-notice" role="status">
      <span>{ARCHIVE_TEXT.banner}</span>
      <button onClick={onUnarchive}>{ARCHIVE_TEXT.unarchive}</button>
      <button onClick={onCopy}>{ARCHIVE_TEXT.copy}</button>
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
  const pack = useBoardPack();
  return (
    <>
      <UpdateStatusBar />
      {props.failures.map((f) => (
        <SaveFailureBar
          key={f.key} board={f.board} saveError={f.saveError} missing={f.missing} conflicted={f.conflicted}
          onReload={() => props.onReload(f.key)} onRetry={() => props.onRetrySave(f.key)}
          onExport={() => void pack.prepareExport(f.key)} onClose={() => props.onCloseMissing(f.key)}
        />
      ))}
      <ConfigWarnings
        tableError={props.tableError} settingsFileProblem={props.settingsFileProblem} settingsOpen={props.settingsOpen}
        onDismissTableError={props.onDismissTableError} onOpenSettings={props.onOpenSettings}
      />
      <UsageLimitBar onManage={props.onManageBoards} />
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
