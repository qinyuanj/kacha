import { useCallback, useEffect, useRef, useState } from "react";
import type { BoardListEntry, BoardListing } from "../shell/port";
import { errorText } from "../core/errors";
import { useShell } from "./shell";
import { ActionMenu, type ActionMenuItem } from "./actionMenu";
import { CloseIcon } from "./icons";
import { ARCHIVE_TEXT, MANAGE_BOARDS_TEXT, OVER_SLOTS_TEXT, slotsUsageText } from "./boardText";
import { boardGroups, boardRow, listDescription, listTitle, overSlots, slotsFull } from "./boardListView";
import { BoardRow, type RowActions } from "./boardListRow";
import { runArchivedAction, runConfirm, type PendingAction } from "./boardListView";

interface Props {
  openPaths: string[];
  onOpen(path: string): void;
  onDelete(path: string): Promise<void>;
  onRename?(path: string, title: string): Promise<string | null>;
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
  editingPath,
  onOpen,
  onClose,
  actions,
}: {
  entries: BoardListEntry[];
  listing: BoardListing | null;
  openPaths: string[];
  editingPath: string | null;
  onOpen(path: string): void;
  onClose(): void;
  actions: RowActions;
}) {
  if (entries.length === 0) return null;
  return (
    <ul className="board-list">
      {entries.map((entry) => (
        <BoardRow key={entry.path} entry={entry} openPaths={openPaths} listing={listing} editing={editingPath === entry.path} onOpen={onOpen} onClose={onClose} actions={actions} />
      ))}
    </ul>
  );
}

function BoardListBody({
  listing,
  error,
  manage,
  openPaths,
  editingPath,
  onOpen,
  onClose,
  actions,
}: {
  listing: BoardListing | null;
  error: string | null;
  manage: boolean;
  openPaths: string[];
  editingPath: string | null;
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
          <BoardGroup entries={groups.editable} listing={listing} openPaths={openPaths} editingPath={editingPath} onOpen={onOpen} onClose={onClose} actions={actions} />
          {groups.archived.length > 0 && (
            <>
              <div className="board-list-group muted">{ARCHIVE_TEXT.group}</div>
              <ul className="board-list board-list-archived">
                {groups.archived.map((entry) => (
                  <BoardRow key={entry.path} entry={entry} openPaths={openPaths} listing={listing} editing={false} onOpen={onOpen} onClose={onClose} actions={actions} />
                ))}
              </ul>
            </>
          )}
        </>
      )}
    </>
  );
}

function ConfirmModal({ label, heading, busy, error, errorPrefix, confirmClass, confirmLabel, onExport, onConfirm, onCancel, children }: {
  label: string; heading: string; busy: boolean; error: string | null; errorPrefix: string;
  confirmClass: string; confirmLabel: string; onExport?: () => void; onConfirm(): void; onCancel(): void; children: React.ReactNode;
}) {
  return (
    <div className="modal-backdrop" onClick={(e) => { e.stopPropagation(); if (!busy) onCancel(); }}>
      <div className="modal" role="dialog" aria-label={label} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <h2>{heading}</h2>
          <button className="icon-button" aria-label="关闭" onClick={onCancel} disabled={busy}><CloseIcon /></button>
        </div>
        {children}
        {error && <div className="bar bar-error">{errorPrefix}：{error}</div>}
        <div className="modal-foot">
          {onExport && <button onClick={onExport} disabled={busy}>先导出画板包</button>}
          <button className={confirmClass} onClick={onConfirm} disabled={busy}>{confirmLabel}</button>
          <button onClick={onCancel} disabled={busy}>取消</button>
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
  const run = async (pending: PendingAction | null, set: (v: PendingAction | null) => void, fn: (path: string) => Promise<void>) => {
    if (!pending || pending.busy) return;
    set({ ...pending, busy: true, error: null });
    const res = await runConfirm(pending, (e) => fn(e.path));
    set(res.ok ? null : { ...pending, busy: false, error: res.error });
    refresh();
  };
  return {
    deleting, setDeleting, archiving, setArchiving,
    confirmDelete: (fn: (path: string) => Promise<void>) => run(deleting, setDeleting, fn),
    confirmArchive: (fn: (path: string) => Promise<void>) => run(archiving, setArchiving, fn),
  };
}

type RowMenuAction = "open" | "rename" | "archive" | "unarchive" | "copy" | "delete";

function rowMenuItems(entry: BoardListEntry): ActionMenuItem<RowMenuAction>[] {
  if (entry.archived) {
    return [
      { action: "open", label: "打开", disabledReason: null },
      { action: "unarchive", label: ARCHIVE_TEXT.unarchive, disabledReason: null, separatorBefore: true },
      { action: "copy", label: ARCHIVE_TEXT.copy, disabledReason: null },
      { action: "delete", label: "删除", disabledReason: null, separatorBefore: true },
    ];
  }
  return [
    { action: "open", label: "打开", disabledReason: null },
    { action: "rename", label: "重命名", disabledReason: null },
    { action: "archive", label: ARCHIVE_TEXT.action, disabledReason: null, separatorBefore: true },
    { action: "delete", label: "删除", disabledReason: null, separatorBefore: true },
  ];
}

export function BoardListDialog({ openPaths, onOpen, onDelete, onRename, onExport, onClose, onArchive, onUnarchive, onCopy, manage = false, at, trigger }: Props) {
  const { listing, error, refresh } = useBoardListing();
  const confirm = useBoardConfirm(refresh);
  const { deleting, setDeleting, archiving, setArchiving } = confirm;
  const [actionError, setActionError] = useState<string | null>(null);
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const [rowMenu, setRowMenu] = useState<{ entry: BoardListEntry; at: { x: number; y: number } } | null>(null);
  const closeRowMenu = useCallback(() => setRowMenu(null), []);

  const runArchived = async (action: (path: string) => Promise<string | null>, entry: BoardListEntry) => {
    setActionError(null);
    const refusal = await runArchivedAction(action, entry);
    if (refusal) setActionError(refusal);
    refresh();
  };

  const commitRename = async (entry: BoardListEntry, title: string) => {
    setEditingPath(null);
    if (!onRename) return;
    setActionError(null);
    try {
      const err = await onRename(entry.path, title);
      if (err) setActionError(err);
    } catch (e) {
      setActionError(errorText(e));
    }
    refresh();
  };

  const actions: RowActions = {
    startRename: (entry) => { if (!entry.archived) setEditingPath(entry.path); },
    commitRename: (entry, title) => void commitRename(entry, title),
    cancelRename: () => setEditingPath(null),
    archive: (entry) => setArchiving({ entry, busy: false, error: null }),
    unarchive: (entry) => void runArchived(onUnarchive, entry),
    copy: (entry) => void runArchived(onCopy, entry),
    remove: (entry) => setDeleting({ entry, busy: false, error: null }),
    menu: (entry, pos) => setRowMenu({ entry, at: pos }),
  };

  const pickRowMenu = (entry: BoardListEntry, action: RowMenuAction) => {
    switch (action) {
      case "open": onOpen(entry.path); onClose(); break;
      case "rename": actions.startRename(entry); break;
      case "archive": actions.archive(entry); break;
      case "unarchive": actions.unarchive(entry); break;
      case "copy": actions.copy(entry); break;
      case "delete": actions.remove(entry); break;
    }
  };

  const title = listTitle(manage, MANAGE_BOARDS_TEXT);
  const popoverRef = usePopoverDismiss(deleting === null && archiving === null && editingPath === null && rowMenu === null, onClose, trigger ?? null);
  return (
    <>
      <div ref={popoverRef} className="board-list-popover" role="dialog" aria-label={title} style={popoverStyleOf(at)}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon-button" aria-label="关闭" onClick={onClose}><CloseIcon /></button>
        </div>
        <p className="muted">{listDescription(manage)}</p>
        {error && <div className="bar bar-error">读取画板列表失败：{error}</div>}
        {actionError && <div className="bar bar-error" role="alert"><span>{actionError}</span><button className="link" onClick={() => setActionError(null)}>知道了</button></div>}
        <BoardListBody listing={listing} error={error} manage={manage} openPaths={openPaths} editingPath={editingPath} onOpen={onOpen} onClose={onClose} actions={actions} />
        <div className="modal-foot"><button onClick={refresh}>刷新</button><button onClick={onClose}>关闭</button></div>
      </div>
      {rowMenu && (
        <ActionMenu
          at={rowMenu.at}
          items={rowMenuItems(rowMenu.entry)}
          onPick={(action) => pickRowMenu(rowMenu.entry, action)}
          onClose={closeRowMenu}
        />
      )}
      {deleting && (
        <ConfirmModal label="删除画板" heading={`删除画板「${boardRow(deleting.entry, openPaths, listing).title}」？`} busy={deleting.busy} error={deleting.error} errorPrefix="删除失败" confirmClass="danger" confirmLabel={deleting.busy ? "正在删除…" : "删除"} onExport={() => onExport(deleting.entry.path)} onConfirm={() => void confirm.confirmDelete(onDelete)} onCancel={() => setDeleting(null)}>
          <ul className="delete-notes"><li>画板里的生成结果仍保留在任务目录中，删除画板不会删除图片。</li><li>删除后不能在客户端撤销，请先备份数据根。</li></ul>
        </ConfirmModal>
      )}
      {archiving && (
        <ConfirmModal label="归档画板" heading={`归档画板「${boardRow(archiving.entry, openPaths, listing).title}」？`} busy={archiving.busy} error={archiving.error} errorPrefix="归档失败" confirmClass="primary" confirmLabel={archiving.busy ? "正在归档…" : ARCHIVE_TEXT.action} onConfirm={() => void confirm.confirmArchive(onArchive)} onCancel={() => setArchiving(null)}>
          <p className="archive-confirm-text">{ARCHIVE_TEXT.confirm}</p>
        </ConfirmModal>
      )}
    </>
  );
}
