import type { BoardListEntry, BoardListing } from "../shell/port";
import { approxSizeText, ARCHIVE_TEXT } from "./boardText";
import { boardRow } from "./boardListView";
import { InlineRename } from "./inlineRename";

export interface RowActions {
  startRename(entry: BoardListEntry): void;
  commitRename(entry: BoardListEntry, title: string): void;
  cancelRename(): void;
  archive(entry: BoardListEntry): void;
  unarchive(entry: BoardListEntry): void;
  copy(entry: BoardListEntry): void;
  remove(entry: BoardListEntry): void;
  menu(entry: BoardListEntry, at: { x: number; y: number }): void;
}

export function BoardRow({
  entry,
  openPaths,
  listing,
  editing,
  onOpen,
  onClose,
  actions,
}: {
  entry: BoardListEntry;
  openPaths: string[];
  listing: BoardListing | null;
  editing: boolean;
  onOpen(path: string): void;
  onClose(): void;
  actions: RowActions;
}) {
  const row = boardRow(entry, openPaths, listing);
  return (
    <li
      key={entry.path}
      onContextMenu={(e) => {
        e.preventDefault();
        actions.menu(entry, { x: e.clientX, y: e.clientY });
      }}
    >
      {editing ? (
        <InlineRename
          className="board-list-rename-input"
          label={`重命名「${row.title}」`}
          initial={row.title}
          onCommit={(title) => actions.commitRename(entry, title)}
          onCancel={actions.cancelRename}
        />
      ) : (
        <button
          className="board-list-open"
          onClick={() => {
            onOpen(entry.path);
            onClose();
          }}
        >
          {row.title}
        </button>
      )}
      {row.isOpen && <span className="muted">已打开</span>}
      <span className={`board-list-size${row.tier ? ` size-${row.tier}` : ""}`} data-size-tier={row.tier ?? "none"}>
        {entry.bytes === null ? "大小未知" : approxSizeText(entry.bytes)}
      </span>
      {row.archived ? (
        <>
          <button className="board-list-action" onClick={() => actions.unarchive(entry)}>
            {ARCHIVE_TEXT.unarchive}
          </button>
          <button className="board-list-action" onClick={() => actions.copy(entry)}>
            {ARCHIVE_TEXT.copy}
          </button>
        </>
      ) : (
        <>
          <button className="board-list-action" aria-label={`重命名「${row.title}」`} onClick={() => actions.startRename(entry)}>
            重命名
          </button>
          <button className="board-list-action" aria-label={`${ARCHIVE_TEXT.action}「${row.title}」`} onClick={() => actions.archive(entry)}>
            {ARCHIVE_TEXT.action}
          </button>
        </>
      )}
      <button className="board-list-delete" aria-label={`删除「${row.title}」`} onClick={() => actions.remove(entry)}>
        删除
      </button>
    </li>
  );
}
