import { useCallback, useEffect, useState } from "react";
import { ActionMenu } from "./actionMenu";
import { CloseIcon, PlusIcon } from "./icons";
import { InlineRename } from "./inlineRename";
import type { Session } from "./useBoardSessions";
import { isTabArchived, renameBlockedNotice, renameDraftOf, tabClassOf, tabMenuItems, tabTitleOf, type TabMenuAction } from "./tabView";

interface Props {
  sessions: Session[];
  activeKey: string | null;
  userRoot?: string | null;
  renameRequest?: { key: string; nonce: number } | null;
  onActivate: (key: string) => void;
  onClose: (key: string) => void;
  onCloseOthers?: (key: string) => void;
  onRename: (key: string, title: string) => void;
  onCreate: () => void;
  onExportPack: (key: string) => void;
  onCopy?: (key: string) => void;
  onArchive?: (key: string) => void;
  onUnarchive?: (key: string) => void;
  onNotify?: (message: string) => void;
}

function TabItem(props: {
  session: Session;
  activeKey: string | null;
  editing: boolean;
  onActivate(): void;
  onClose(): void;
  onStartRename(): void;
  onCommit(title: string): void;
  onCancelRename(): void;
  onMenu(at: { x: number; y: number }): void;
}) {
  const { session, activeKey, editing } = props;
  return (
    <div
      className={tabClassOf(session, activeKey)}
      title={session.path}
      onClick={props.onActivate}
      onContextMenu={(e) => {
        e.preventDefault();
        props.onMenu({ x: e.clientX, y: e.clientY });
      }}
      onDoubleClick={props.onStartRename}
    >
      {editing ? (
        <InlineRename
          className="tab-rename-input"
          label="重命名画板"
          initial={renameDraftOf(session) ?? ""}
          onCommit={props.onCommit}
          onCancel={props.onCancelRename}
        />
      ) : (
        <span className="tab-title">{tabTitleOf(session)}</span>
      )}
      <button
        className="tab-close"
        title="关闭"
        onClick={(e) => {
          e.stopPropagation();
          props.onClose();
        }}
      >
        <CloseIcon size={12} />
      </button>
    </div>
  );
}

function TabMenu(props: {
  session: Session;
  archived: boolean;
  hasOthers: boolean;
  at: { x: number; y: number };
  onPick(action: TabMenuAction): void;
  onClose(): void;
}) {
  return (
    <ActionMenu
      at={props.at}
      items={tabMenuItems(props.session, props.archived, props.hasOthers)}
      onPick={props.onPick}
      onClose={props.onClose}
    />
  );
}

export function TabBar({
  sessions,
  activeKey,
  userRoot = null,
  renameRequest = null,
  onActivate,
  onClose,
  onCloseOthers,
  onRename,
  onCreate,
  onExportPack,
  onCopy,
  onArchive,
  onUnarchive,
  onNotify,
}: Props) {
  const [editing, setEditing] = useState<string | null>(null);
  const [menu, setMenu] = useState<{ key: string; at: { x: number; y: number } } | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const menuSession = menu && sessions.find((s) => s.key === menu.key);

  const beginRename = useCallback(
    (s: Session) => {
      const blocked = renameBlockedNotice(s, isTabArchived(s, userRoot));
      if (blocked) {
        onNotify?.(blocked);
        return;
      }
      setEditing(s.key);
    },
    [userRoot, onNotify],
  );

  useEffect(() => {
    if (!renameRequest) return;
    const target = sessions.find((s) => s.key === renameRequest.key);
    if (target) beginRename(target);
  }, [renameRequest]);

  const commit = (key: string, title: string) => {
    setEditing(null);
    onRename(key, title);
  };

  const handleMenuPick = (s: Session, action: TabMenuAction) => {
    switch (action) {
      case "rename":
        beginRename(s);
        break;
      case "copy":
        onCopy?.(s.key);
        break;
      case "exportPack":
        onExportPack(s.key);
        break;
      case "archive":
        onArchive?.(s.key);
        break;
      case "unarchive":
        onUnarchive?.(s.key);
        break;
      case "close":
        onClose(s.key);
        break;
      case "closeOthers":
        onCloseOthers?.(s.key);
        break;
    }
  };

  return (
    <nav className="tabs">
      {sessions.map((s) => (
        <TabItem
          key={s.key}
          session={s}
          activeKey={activeKey}
          editing={editing === s.key}
          onActivate={() => onActivate(s.key)}
          onClose={() => onClose(s.key)}
          onStartRename={() => beginRename(s)}
          onCommit={(title) => commit(s.key, title)}
          onCancelRename={() => setEditing(null)}
          onMenu={(at) => setMenu({ key: s.key, at })}
        />
      ))}
      <button className="tab-new" title="新建画板" onClick={onCreate}>
        <PlusIcon />
      </button>
      {menuSession && menu && (
        <TabMenu
          session={menuSession}
          archived={isTabArchived(menuSession, userRoot)}
          hasOthers={sessions.length > 1}
          at={menu.at}
          onPick={(action) => handleMenuPick(menuSession, action)}
          onClose={closeMenu}
        />
      )}
    </nav>
  );
}
