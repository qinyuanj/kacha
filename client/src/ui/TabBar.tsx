import { useCallback, useEffect, useState } from "react";
import { ActionMenu } from "./actionMenu";
import { CloseIcon, PlusIcon } from "./icons";
import { InlineRename } from "./inlineRename";
import type { Session } from "./useBoardSessions";
import { isTabArchived, renameBlockedNotice, renameDraftOf, tabClassOf, tabMenuItems, tabTitleOf, type TabMenuAction } from "./tabView";
import { useBoardPack } from "../slices/boardPack";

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
  onCopy?: (key: string) => void;
  onArchive?: (key: string) => void;
  onUnarchive?: (key: string) => void;
  onNotify?: (message: string) => void;
  onMenuOpenChange?: (open: boolean) => void;
}

type MenuState = { key: string; at: { x: number; y: number } };

interface MenuActions {
  beginRename(s: Session): void;
  copy?: (key: string) => void;
  exportPack(key: string): void;
  archive?: (key: string) => void;
  unarchive?: (key: string) => void;
  close(key: string): void;
  closeOthers?: (key: string) => void;
}

const optionalAction = (action: ((key: string) => void) | undefined, key: string): void => {
  if (action) action(key);
};

const MENU_RUN: Record<TabMenuAction, (s: Session, m: MenuActions) => void> = {
  rename: (s, m) => m.beginRename(s),
  copy: (s, m) => optionalAction(m.copy, s.key),
  exportPack: (s, m) => m.exportPack(s.key),
  archive: (s, m) => optionalAction(m.archive, s.key),
  unarchive: (s, m) => optionalAction(m.unarchive, s.key),
  close: (s, m) => m.close(s.key),
  closeOthers: (s, m) => optionalAction(m.closeOthers, s.key),
};

function runMenuAction(s: Session, action: TabMenuAction, actions: MenuActions): void {
  MENU_RUN[action](s, actions);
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

function beginRenameGuarded(
  s: Session,
  userRoot: string | null,
  setEditing: (key: string) => void,
  onNotify?: (message: string) => void,
): void {
  const blocked = renameBlockedNotice(s, isTabArchived(s, userRoot));
  if (blocked) {
    onNotify?.(blocked);
    return;
  }
  setEditing(s.key);
}

function useTabRename(
  sessions: Session[],
  userRoot: string | null,
  renameRequest: { key: string; nonce: number } | null,
  onNotify?: (message: string) => void,
) {
  const [editing, setEditing] = useState<string | null>(null);
  const beginRename = useCallback(
    (s: Session) => beginRenameGuarded(s, userRoot, setEditing, onNotify),
    [userRoot, onNotify],
  );
  useEffect(() => {
    if (!renameRequest) return;
    const target = sessions.find((s) => s.key === renameRequest.key);
    if (target) beginRename(target);
  }, [renameRequest]);
  return { editing, setEditing, beginRename };
}

function TabBarMenuOverlay(props: {
  menu: MenuState | null;
  session: Session | undefined;
  sessionsCount: number;
  userRoot: string | null;
  actions: MenuActions;
  onClose(): void;
}) {
  const { menu, session } = props;
  if (!menu || !session) return null;
  return (
    <TabMenu
      session={session}
      archived={isTabArchived(session, props.userRoot)}
      hasOthers={props.sessionsCount > 1}
      at={menu.at}
      onPick={(action) => runMenuAction(session, action, props.actions)}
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
  onCopy,
  onArchive,
  onUnarchive,
  onNotify,
  onMenuOpenChange,
}: Props) {
  const pack = useBoardPack();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const closeMenu = useCallback(() => setMenu(null), []);
  const { editing, setEditing, beginRename } = useTabRename(sessions, userRoot, renameRequest, onNotify);
  const menuSession = menu && sessions.find((s) => s.key === menu.key);
  const menuOpen = Boolean(menu && menuSession);
  useEffect(() => {
    onMenuOpenChange?.(menuOpen);
    return () => onMenuOpenChange?.(false);
  }, [menuOpen, onMenuOpenChange]);

  const commit = (key: string, title: string) => {
    setEditing(null);
    onRename(key, title);
  };

  const actions: MenuActions = {
    beginRename,
    copy: onCopy,
    exportPack: (key) => { void pack.prepareExport(key); },
    archive: onArchive,
    unarchive: onUnarchive,
    close: onClose,
    closeOthers: onCloseOthers,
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
      <TabBarMenuOverlay
        menu={menu}
        session={menuSession ?? undefined}
        sessionsCount={sessions.length}
        userRoot={userRoot}
        actions={actions}
        onClose={closeMenu}
      />
    </nav>
  );
}
