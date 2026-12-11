import { useCallback, useEffect, useRef, useState } from "react";
import type { BoardListEntry, BoardListing } from "../shell/port";
import { errorText } from "../core/errors";
import { useShell } from "./shell";
import { CloseIcon } from "./icons";
import { ARCHIVE_TEXT, MANAGE_BOARDS_TEXT, OVER_SLOTS_TEXT, slotsUsageText } from "./boardText";
import { boardGroups, boardRow, listDescription, listTitle, overSlots, slotsFull } from "./boardListView";
import { BoardRow, type RowActions } from "./boardListRow";
import { runArchivedAction, runConfirm, type PendingAction } from "./boardListView";

interface Props {
  openPaths: string[];
  onOpen(path: string): void;
  onDelete(path: string): Promise<void>;
  onExport(path: string): void;
  onClose(): void;
  onArchive(path: string): Promise<void>;
  onUnarchive(path: string): Promise<string | null>;
  onCopy(path: string): Promise<string | null>;
  manage?: boolean;
  at?: { x: number; y: number } | null;
  trigger?: HTMLElement | null;
}

function popoverStyleOf(at: { x: number; y: number } | null | undefined) {
  const view = typeof window === "undefined" ? { innerWidth: 1024, innerHeight: 768 } : window;
  const width = Math.min(420, Math.max(280, view.innerWidth - 16));
  const left = Math.max(8, Math.min(at?.x ?? view.innerWidth - width - 8, view.innerWidth - width - 8));
  const top = Math.max(8, Math.min(at?.y ?? 80, view.innerHeight - 120));
  const maxHeight = Math.min(560, Math.max(200, view.innerHeight - top - 8));
  return { left: `${Math.round(left)}px`, top: `${Math.round(top)}px`, width: `${Math.round(width)}px`, maxHeight: `${Math.round(maxHeight)}px` };
}

function usePopoverDismiss(enabled: boolean, onClose: () => void, trigger: HTMLElement | null) {
  const ref = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    if (!enabled) return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.stopPropagation();
        onClose();
      }
    };
    const onOutside = (event: MouseEvent) => {
      const target = event.target as Node | null;
      if (target && !ref.current?.contains(target) && !trigger?.contains(target)) onClose();
    };
    document.addEventListener("keydown", onKeyDown);
    document.addEventListener("mousedown", onOutside);
    return () => {
      document.removeEventListener("keydown", onKeyDown);
      document.removeEventListener("mousedown", onOutside);
    };
  }, [enabled, onClose, trigger]);
  return ref;
}

function SlotsRow({ listing, error }: { listing: BoardListing | null; error: string | null }) {
  if (!listing || error) return null;
  return (
    <div className="board-list-slots" data-slots-full={slotsFull(listing)}>
      <span className={slotsFull(listing) ? "board-list-slots-full" : "muted"}>{slotsUsageText(listing.slots)}</span>
      {overSlots(listing) && <span className="board-list-over" role="status">{OVER_SLOTS_TEXT}</span>}
    </div>
  );
}

function BoardGroup({
  entries,
  listing,
  openPaths,
  onOpen,
  onClose,
  actions,
}: {
  entries: BoardListEntry[];
  listing: BoardListing | null;
  openPaths: string[];
  onOpen(path: string): void;
  onClose(): void;
  actions: RowActions;
}) {
  if (entries.length === 0) return null;
  return (
    <ul className="board-list">
      {entries.map((entry) => (
        <BoardRow key={entry.path} entry={entry} openPaths={openPaths} listing={listing} onOpen={onOpen} onClose={onClose} actions={actions} />
      ))}
    </ul>
  );
}

function BoardListBody({
  listing,
  error,
  manage,
  openPaths,
  onOpen,
  onClose,
  actions,
}: {
  listing: BoardListing | null;
  error: string | null;
  manage: boolean;
  openPaths: string[];
  onOpen(path: string): void;
  onClose(): void;
  actions: RowActions;
}) {
  const groups = boardGroups(listing, manage);
  return (
    <>
      <SlotsRow listing={listing} error={error} />
      {listing === null ? (
        <div>正在加载…</div>
      ) : listing.boards.length === 0 ? (
        <div>还没有画板</div>
      ) : (
        <>
          <BoardGroup entries={groups.editable} listing={listing} openPaths={openPaths} onOpen={onOpen} onClose={onClose} actions={actions} />
          {groups.archived.length > 0 && (
            <>
              <div className="board-list-group muted">{ARCHIVE_TEXT.group}</div>
              <ul className="board-list board-list-archived">
                {groups.archived.map((entry) => (
                  <BoardRow key={entry.path} entry={entry} openPaths={openPaths} listing={listing} onOpen={onOpen} onClose={onClose} actions={actions} />
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </>
  );
}

function DeleteConfirm({
  title,
  busy,
  error,
  onExport,
  onConfirm,
  onCancel,
}: {
  title: string;
  busy: boolean;
  error: string | null;
  onExport(): void;
  onConfirm(): void;
  onCancel(): void;
}) {
  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        e.stopPropagation();
        if (!busy) onCancel();
      }}
    >
      <div className="modal" role="dialog" aria-label="删除画板" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>删除画板「{title}」？</h2>
          <button className="icon-button" aria-label="关闭" onClick={onCancel} disabled={busy}>
            <CloseIcon />
          </button>
        </div>
        <ul className="delete-notes">
          <li>画板里的生成结果仍保留在任务目录中，删除画板不会删除图片。</li>
          <li>删除后不能在客户端撤销，请先备份数据根。</li>
        </ul>
        {error && <div className="bar bar-error">删除失败：{error}</div>}
        <div className="modal-foot">
          <button onClick={onExport} disabled={busy}>
            先导出画板包
          </button>
          <button className="danger" onClick={onConfirm} disabled={busy}>
            {busy ? "正在删除…" : "删除"}
          </button>
          <button onClick={onCancel} disabled={busy}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
}

function ArchiveConfirm({
  title,
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  title: string;
  busy: boolean;
  error: string | null;
  onConfirm(): void;
  onCancel(): void;
}) {
  return (
    <div
      className="modal-backdrop"
      onClick={(e) => {
        e.stopPropagation();
        if (!busy) onCancel();
      }}
    >
      <div className="modal" role="dialog" aria-label="归档画板" onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>归档画板「{title}」？</h2>
          <button className="icon-button" aria-label="关闭" onClick={onCancel} disabled={busy}>
            <CloseIcon />
          </button>
        </div>
        <p className="archive-confirm-text">{ARCHIVE_TEXT.confirm}</p>
        {error && <div className="bar bar-error">归档失败：{error}</div>}
        <div className="modal-foot">
          <button className="primary" onClick={onConfirm} disabled={busy}>
            {busy ? "正在归档…" : ARCHIVE_TEXT.action}
          </button>
          <button onClick={onCancel} disabled={busy}>
            取消
          </button>
        </div>
      </div>
    </div>
  );
}

function useBoardListing() {
  const port = useShell();
  const [listing, setListing] = useState<BoardListing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const refresh = useCallback(() => {
    setError(null);
    port.board.list().then(setListing, (e) => {
      setListing({ boards: [], slots: { used: 0, total: 0 }, size_lines: { warn: Infinity, alert: Infinity } });
      setError(errorText(e));
    });
  }, []);
  useEffect(refresh, [refresh]);
  return { listing, error, refresh };
}

function useBoardConfirm(refresh: () => void) {
  const [deleting, setDeleting] = useState<PendingAction | null>(null);
  const [archiving, setArchiving] = useState<PendingAction | null>(null);
  const confirmDelete = async (onDelete: (path: string) => Promise<void>) => {
    if (!deleting || deleting.busy) return;
    setDeleting({ ...deleting, busy: true, error: null });
    const result = await runConfirm(deleting, (entry) => onDelete(entry.path));
    if (result.ok) setDeleting(null);
    else setDeleting({ ...deleting, busy: false, error: result.error });
    refresh();
  };
  const confirmArchive = async (onArchive: (path: string) => Promise<void>) => {
    if (!archiving || archiving.busy) return;
    setArchiving({ ...archiving, busy: true, error: null });
    const result = await runConfirm(archiving, (entry) => onArchive(entry.path));
    if (result.ok) setArchiving(null);
    else setArchiving({ ...archiving, busy: false, error: result.error });
    refresh();
  };
  return { deleting, setDeleting, archiving, setArchiving, confirmDelete, confirmArchive };
}

export function BoardListDialog({ openPaths, onOpen, onDelete, onExport, onClose, onArchive, onUnarchive, onCopy, manage = false, at, trigger }: Props) {
  const { listing, error, refresh } = useBoardListing();
  const confirm = useBoardConfirm(refresh);
  const { deleting, setDeleting, archiving, setArchiving } = confirm;
  const [actionError, setActionError] = useState<string | null>(null);

  const runArchived = async (action: (path: string) => Promise<string | null>, entry: BoardListEntry) => {
    setActionError(null);
    const refusal = await runArchivedAction(action, entry);
    if (refusal) setActionError(refusal);
    refresh();
  };

  const actions: RowActions = {
    archive: (entry) => setArchiving({ entry, busy: false, error: null }),
    unarchive: (entry) => void runArchived(onUnarchive, entry),
    copy: (entry) => void runArchived(onCopy, entry),
    remove: (entry) => setDeleting({ entry, busy: false, error: null }),
  };
  const title = listTitle(manage, MANAGE_BOARDS_TEXT);
  const popoverRef = usePopoverDismiss(deleting === null && archiving === null, onClose, trigger ?? null);
  return (
    <>
      <div ref={popoverRef} className="board-list-popover" role="dialog" aria-label={title} style={popoverStyleOf(at)}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon-button" aria-label="关闭" onClick={onClose}>
            <CloseIcon />
          </button>
        </div>
        <p className="muted">{listDescription(manage)}</p>
        {error && <div className="bar bar-error">读取画板列表失败：{error}</div>}
        {actionError && (
          <div className="bar bar-error" role="alert">
            <span>{actionError}</span>
            <button className="link" onClick={() => setActionError(null)}>知道了</button>
          </div>
        )}
        <BoardListBody listing={listing} error={error} manage={manage} openPaths={openPaths} onOpen={onOpen} onClose={onClose} actions={actions} />
        <div className="modal-foot">
          <button onClick={refresh}>刷新</button>
          <button onClick={onClose}>关闭</button>
        </div>
      </div>
      {deleting && (
        <DeleteConfirm
          title={boardRow(deleting.entry, openPaths, listing).title}
          busy={deleting.busy}
          error={deleting.error}
          onExport={() => onExport(deleting.entry.path)}
          onConfirm={() => void confirm.confirmDelete(onDelete)}
          onCancel={() => setDeleting(null)}
        />
      )}
      {archiving && (
        <ArchiveConfirm
          title={boardRow(archiving.entry, openPaths, listing).title}
          busy={archiving.busy}
          error={archiving.error}
          onConfirm={() => void confirm.confirmArchive(onArchive)}
          onCancel={() => setArchiving(null)}
        />
      )}
    </>
  );
}
