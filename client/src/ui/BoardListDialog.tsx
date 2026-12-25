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

type RowMenuAction = "open" | "rename" | "archive" | "unarchive" | "copy" | "delete";

type PendingSetter = (value: PendingAction | null) => void;

interface RowMenuState {
  entry: BoardListEntry;
  at: { x: number; y: number };
}

function popoverStyleOf(at: { x: number; y: number } | null | undefined) {
  const view = typeof window === "undefined" ? { innerWidth: 1024, innerHeight: 768 } : window;
  const width = Math.min(420, Math.max(280, view.innerWidth - 16));
  const left = Math.max(8, Math.min(at?.x ?? view.innerWidth - width - 8, view.innerWidth - width - 8));
  const top = Math.max(8, Math.min(at?.y ?? 80, view.innerHeight - 120));
  const maxHeight = Math.min(560, Math.max(200, view.innerHeight - top - 8));
  return { left: `${Math.round(left)}px`, top: `${Math.round(top)}px`, width: `${Math.round(width)}px`, maxHeight: `${Math.round(maxHeight)}px` };
}

function isInside(ref: { current: HTMLDivElement | null }, target: Node, trigger?: HTMLElement | null): boolean {
  if (ref.current?.contains(target)) return true;
  return Boolean(trigger?.contains(target));
}

function usePopoverDismiss(enabled: boolean, onClose: () => void, trigger: HTMLElement | null | undefined) {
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
      if (target && !isInside(ref, target, trigger)) onClose();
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

async function runPendingConfirm(
  pending: PendingAction,
  set: PendingSetter,
  run: (entry: BoardListEntry) => Promise<void>,
  refresh: () => void,
): Promise<void> {
  set({ ...pending, busy: true, error: null });
  const res = await runConfirm(pending, run);
  set(res.ok ? null : { ...pending, busy: false, error: res.error });
  refresh();
}

function useBoardConfirm(refresh: () => void) {
  const [deleting, setDeleting] = useState<PendingAction | null>(null);
  const [archiving, setArchiving] = useState<PendingAction | null>(null);
  const run = (pending: PendingAction | null, set: PendingSetter, fn: (path: string) => Promise<void>) => {
    if (!pending || pending.busy) return;
    void runPendingConfirm(pending, set, (e) => fn(e.path), refresh);
  };
  return {
    deleting, setDeleting, archiving, setArchiving,
    confirmDelete: (fn: (path: string) => Promise<void>) => run(deleting, setDeleting, fn),
    confirmArchive: (fn: (path: string) => Promise<void>) => run(archiving, setArchiving, fn),
  };
}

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

function startRenameEntry(entry: BoardListEntry, setEditingPath: (path: string | null) => void): void {
  if (!entry.archived) setEditingPath(entry.path);
}

async function renameBy(
  onRename: (path: string, title: string) => Promise<string | null>,
  path: string,
  title: string,
): Promise<string | null> {
  try {
    return await onRename(path, title);
  } catch (e) {
    return errorText(e);
  }
}

function useRenameEditor(onRename: Props["onRename"], refresh: () => void, setActionError: (message: string | null) => void) {
  const [editingPath, setEditingPath] = useState<string | null>(null);
  const start = (entry: BoardListEntry) => startRenameEntry(entry, setEditingPath);
  const cancel = () => setEditingPath(null);
  const commit = async (entry: BoardListEntry, title: string) => {
    setEditingPath(null);
    if (!onRename) return;
    setActionError(null);
    const failure = await renameBy(onRename, entry.path, title);
    if (failure) setActionError(failure);
    refresh();
  };
  return { editingPath, start, cancel, commit };
}

async function runArchivedRow(
  action: (path: string) => Promise<string | null>,
  entry: BoardListEntry,
  setActionError: (message: string | null) => void,
  refresh: () => void,
): Promise<void> {
  setActionError(null);
  const refusal = await runArchivedAction(action, entry);
  if (refusal) setActionError(refusal);
  refresh();
}

interface MenuHandlers {
  open(entry: BoardListEntry): void;
  rename(entry: BoardListEntry): void;
  archive(entry: BoardListEntry): void;
  unarchive(entry: BoardListEntry): void;
  copy(entry: BoardListEntry): void;
  remove(entry: BoardListEntry): void;
}

const ROW_MENU_RUN: Record<RowMenuAction, (entry: BoardListEntry, h: MenuHandlers) => void> = {
  open: (entry, h) => h.open(entry),
  rename: (entry, h) => h.rename(entry),
  archive: (entry, h) => h.archive(entry),
  unarchive: (entry, h) => h.unarchive(entry),
  copy: (entry, h) => h.copy(entry),
  delete: (entry, h) => h.remove(entry),
};

function DeleteConfirmDialog({ pending, openPaths, listing, onExport, onConfirm, onCancel }: {
  pending: PendingAction | null;
  openPaths: string[];
  listing: BoardListing | null;
  onExport(path: string): void;
  onConfirm(): void;
  onCancel(): void;
}) {
  if (!pending) return null;
  const entry = pending.entry;
  return (
    <ConfirmModal label="删除画板" heading={`删除画板「${boardRow(entry, openPaths, listing).title}」？`} busy={pending.busy} error={pending.error} errorPrefix="删除失败" confirmClass="danger" confirmLabel={pending.busy ? "正在删除…" : "删除"} onExport={() => onExport(entry.path)} onConfirm={onConfirm} onCancel={onCancel}>
      <ul className="delete-notes"><li>画板里的生成结果仍保留在任务目录中，删除画板不会删除图片。</li><li>删除后不能在客户端撤销，请先备份数据根。</li></ul>
    </ConfirmModal>
  );
}

function ArchiveConfirmDialog({ pending, openPaths, listing, onConfirm, onCancel }: {
  pending: PendingAction | null;
  openPaths: string[];
  listing: BoardListing | null;
  onConfirm(): void;
  onCancel(): void;
}) {
  if (!pending) return null;
  return (
    <ConfirmModal label="归档画板" heading={`归档画板「${boardRow(pending.entry, openPaths, listing).title}」？`} busy={pending.busy} error={pending.error} errorPrefix="归档失败" confirmClass="primary" confirmLabel={pending.busy ? "正在归档…" : ARCHIVE_TEXT.action} onConfirm={onConfirm} onCancel={onCancel}>
      <p className="archive-confirm-text">{ARCHIVE_TEXT.confirm}</p>
    </ConfirmModal>
  );
}

function ActionErrorBar({ message, onDismiss }: { message: string | null; onDismiss(): void }) {
  if (!message) return null;
  return (
    <div className="bar bar-error" role="alert"><span>{message}</span><button className="link" onClick={onDismiss}>知道了</button></div>
  );
}

function dialogIdle(deleting: PendingAction | null, archiving: PendingAction | null, editingPath: string | null, menu: RowMenuState | null): boolean {
  return deleting === null && archiving === null && editingPath === null && menu === null;
}

function RowContextMenu({ menu, handlers, onClose }: { menu: RowMenuState; handlers: MenuHandlers; onClose(): void }) {
  return (
    <ActionMenu
      at={menu.at}
      items={rowMenuItems(menu.entry)}
      onPick={(action) => ROW_MENU_RUN[action](menu.entry, handlers)}
      onClose={onClose}
    />
  );
}

export function BoardListDialog({ openPaths, onOpen, onDelete, onRename, onExport, onClose, onArchive, onUnarchive, onCopy, manage = false, at, trigger }: Props) {
  const { listing, error, refresh } = useBoardListing();
  const confirm = useBoardConfirm(refresh);
  const { deleting, setDeleting, archiving, setArchiving } = confirm;
  const [actionError, setActionError] = useState<string | null>(null);
  const editor = useRenameEditor(onRename, refresh, setActionError);
  const [menuState, setMenuState] = useState<RowMenuState | null>(null);
  const closeRowMenu = useCallback(() => setMenuState(null), []);
  const dismissActionError = useCallback(() => setActionError(null), []);

  const menuHandlers: MenuHandlers = {
    open: (entry) => { onOpen(entry.path); onClose(); },
    rename: (entry) => editor.start(entry),
    archive: (entry) => setArchiving({ entry, busy: false, error: null }),
    unarchive: (entry) => void runArchivedRow(onUnarchive, entry, setActionError, refresh),
    copy: (entry) => void runArchivedRow(onCopy, entry, setActionError, refresh),
    remove: (entry) => setDeleting({ entry, busy: false, error: null }),
  };

  const actions: RowActions = {
    startRename: editor.start,
    commitRename: (entry, title) => void editor.commit(entry, title),
    cancelRename: editor.cancel,
    archive: menuHandlers.archive,
    unarchive: menuHandlers.unarchive,
    copy: menuHandlers.copy,
    remove: menuHandlers.remove,
    menu: (entry, pos) => setMenuState({ entry, at: pos }),
  };

  const title = listTitle(manage, MANAGE_BOARDS_TEXT);
  const popoverRef = usePopoverDismiss(dialogIdle(deleting, archiving, editor.editingPath, menuState), onClose, trigger);
  return (
    <>
      <div ref={popoverRef} className="board-list-popover" role="dialog" aria-label={title} style={popoverStyleOf(at)}>
        <div className="modal-head">
          <h2>{title}</h2>
          <button className="icon-button" aria-label="关闭" onClick={onClose}><CloseIcon /></button>
        </div>
        <p className="muted">{listDescription(manage)}</p>
        {error && <div className="bar bar-error">读取画板列表失败：{error}</div>}
        <ActionErrorBar message={actionError} onDismiss={dismissActionError} />
        <BoardListBody listing={listing} error={error} manage={manage} openPaths={openPaths} editingPath={editor.editingPath} onOpen={onOpen} onClose={onClose} actions={actions} />
        <div className="modal-foot"><button onClick={refresh}>刷新</button><button onClick={onClose}>关闭</button></div>
      </div>
      {menuState && (
        <RowContextMenu menu={menuState} handlers={menuHandlers} onClose={closeRowMenu} />
      )}
      <DeleteConfirmDialog pending={deleting} openPaths={openPaths} listing={listing} onExport={onExport} onConfirm={() => confirm.confirmDelete(onDelete)} onCancel={() => setDeleting(null)} />
      <ArchiveConfirmDialog pending={archiving} openPaths={openPaths} listing={listing} onConfirm={() => confirm.confirmArchive(onArchive)} onCancel={() => setArchiving(null)} />
    </>
  );
}
