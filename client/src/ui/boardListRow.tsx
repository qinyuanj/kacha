import type { BoardListEntry, BoardListing } from "../shell/port";
import { approxSizeText, ARCHIVE_TEXT } from "./boardText";
import { boardRow } from "./boardListView";

export interface RowActions {
  archive(entry: BoardListEntry): void;
  unarchive(entry: BoardListEntry): void;
  copy(entry: BoardListEntry): void;
  remove(entry: BoardListEntry): void;
}

export function BoardRow({ entry, openPaths, listing, onOpen, onClose, actions }: { entry: BoardListEntry; openPaths: string[]; listing: BoardListing | null; onOpen(path: string): void; onClose(): void; actions: RowActions }) {
  const row = boardRow(entry, openPaths, listing);
  return (
    <li key={entry.path}>
      <button
        className="board-list-open"
        onClick={() => {
          onOpen(entry.path);
          onClose();
        }}
      >
        {row.title}
      </button>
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
        <button className="board-list-action" aria-label={`${ARCHIVE_TEXT.action}「${row.title}」`} onClick={() => actions.archive(entry)}>
          {ARCHIVE_TEXT.action}
        </button>
      )}
      <button className="board-list-delete" aria-label={`删除「${row.title}」`} onClick={() => actions.remove(entry)}>
        删除
      </button>
    </li>
  );
}
