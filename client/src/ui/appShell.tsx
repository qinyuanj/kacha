// 工作台外壳：顶栏、工具栏、画板列表、画板包菜单、提示条与工作区。
import { useCallback, useRef, useState, type ComponentProps } from "react";
import { ReactFlowProvider } from "@xyflow/react";
import { AppNotices } from "./appNotices";
import type { AppView } from "./appView";
import { BoardCanvas } from "./BoardCanvas";
import { BoardListDialog } from "./BoardListDialog";
import { BoardToolbar } from "./BoardToolbar";
import { ContextMenu } from "./ContextMenu";
import { ChevronDownIcon, SettingsIcon } from "./icons";
import { RunIndicator } from "./RunIndicator";
import { TabBar } from "./TabBar";
import { ThemeSwitch } from "./ThemeSwitch";
import { UpdateToolbarControl } from "./UpdateToolbarControl";
import type { UpdateStatusView } from "./updateView";
import { useUpdateNoticeTimer } from "./useAppState";
import type { Session } from "./useBoardSessions";
import type { ThemeControl } from "./useTheme";
import type { UpdateControl } from "./useUpdate";
import { feedbackUnreadBadgeTitle } from "../core/feedbackReceipts";

function AppTopBar(props: {
  sessions: Session[]; activeKey: string | null; userRoot: string | null;
  renameRequest: { key: string; nonce: number } | null;
  onActivate(key: string): void; onClose(key: string): void; onCloseOthers(key: string): void;
  onRename(key: string, title: string): void;
  onCreate(): void; onExportPack(key: string): void;
  onCopy(key: string): void; onArchive(key: string): void; onUnarchive(key: string): void; onNotify(message: string): void;
  onTabMenuOpenChange?(open: boolean): void;
  updateNotice: string | null; onOpenChangelog(): void; onCloseUpdateNotice(): void;
}) {
  const [noticeFocused, setNoticeFocused] = useState(false);
  useUpdateNoticeTimer(props.updateNotice, props.onCloseUpdateNotice, noticeFocused);
  return (
    <>
      <div className="topbar">
        <TabBar
          sessions={props.sessions}
          activeKey={props.activeKey}
          userRoot={props.userRoot}
          renameRequest={props.renameRequest}
          onActivate={props.onActivate}
          onClose={props.onClose}
          onCloseOthers={props.onCloseOthers}
          onRename={props.onRename}
          onCreate={props.onCreate}
          onExportPack={props.onExportPack}
          onCopy={props.onCopy}
          onArchive={props.onArchive}
          onUnarchive={props.onUnarchive}
          onNotify={props.onNotify}
          onMenuOpenChange={props.onTabMenuOpenChange}
        />
      </div>
      {props.updateNotice && (
        <div
          className="bar update-notice"
          role="status"
          onFocus={() => setNoticeFocused(true)}
          onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setNoticeFocused(false); }}
        >
          <span>已更新到 {props.updateNotice}</span>
          <button onClick={props.onOpenChangelog}>看看改了什么</button>
          <button className="link" onClick={props.onCloseUpdateNotice} aria-label="关闭更新提示">关闭</button>
        </div>
      )}
    </>
  );
}

function AppToolbar(props: {
  setToolbarSlot(slot: HTMLElement | null): void; canvasReady: boolean;
  runIndicator: ComponentProps<typeof RunIndicator>; packMenuOpen: boolean; packMenuDisabled: boolean;
  boardListOpen: boolean; onTogglePackMenu(at: { x: number; y: number }): void; onOpenList(trigger: HTMLElement): void;
  version: string | null; onOpenChangelog(): void; settingsLoaded: boolean; onOpenSettings(): void;
  onOpenFeedback(): void; update: UpdateControl; theme: ThemeControl;
  feedbackUnread?: number; feedbackNeedsInfo?: number;
}) {
  return (
    <div className="board-toolbar">
      <div ref={props.setToolbarSlot} className="board-toolbar-slot">{!props.canvasReady && <BoardToolbar disabled />}</div>
      <div className="board-toolbar-right">
        <button className="topbar-button board-list-toggle" aria-haspopup="dialog" aria-expanded={props.boardListOpen} title="打开已有画板" onClick={(e) => props.onOpenList(e.currentTarget)}>画板列表</button>
        <RunIndicator {...props.runIndicator} />
        <button className="topbar-button" aria-haspopup="menu" aria-expanded={props.packMenuOpen} disabled={props.packMenuDisabled} onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); props.onTogglePackMenu({ x: r.left, y: r.bottom + 2 }); }}>
          画板包 <ChevronDownIcon />
        </button>
        {props.version && <UpdateToolbarControl {...props.update} version={props.version} onOpenChangelog={props.onOpenChangelog} />}
        <button className="topbar-button feedback-entry" onClick={props.onOpenFeedback} aria-haspopup="dialog" title={feedbackUnreadBadgeTitle(props.feedbackUnread ?? 0, props.feedbackNeedsInfo ?? 0)}>
          反馈
          {(props.feedbackUnread ?? 0) > 0 && <span className={`topbar-badge${(props.feedbackNeedsInfo ?? 0) > 0 ? " needs-info" : ""}`} aria-label={`${props.feedbackUnread} 条未读反馈回执`}>{props.feedbackUnread}</span>}
        </button>
        <ThemeSwitch choice={props.theme.choice} onChoose={props.theme.choose} />
        <button type="button" className="icon-button" aria-label="高级设置" title="高级设置" aria-haspopup="dialog" onClick={props.onOpenSettings} disabled={!props.settingsLoaded}><SettingsIcon /></button>
      </div>
    </div>
  );
}

export function AppPackMenu({ at, exportDisabledReason, onPick, onClose }: {
  at: { x: number; y: number }; exportDisabledReason: string | null;
  onPick(action: "importPack" | "exportPack"): void; onClose(): void;
}) {
  return (
    <ContextMenu
      at={at}
      items={[{ action: "importPack", label: "导入画板包…", disabledReason: null }, { action: "exportPack", label: "导出画板包…", disabledReason: exportDisabledReason }]}
      onPick={(action) => onPick(action as "importPack" | "exportPack")}
      onClose={onClose}
    />
  );
}

export function AppWorkspace({ active, userRoot, ready, onCreate, onImportPack, canvasProps }: {
  active: Session | undefined; userRoot: string | null; ready: boolean;
  onCreate(): void; onImportPack(): void; canvasProps: ComponentProps<typeof BoardCanvas>;
}) {
  if (!active || !userRoot) {
    return (
      <div className="empty">
        {ready ? (
          <>
            <div>没有打开的画板</div>
            <div className="empty-actions">
              <button className="primary" onClick={onCreate} disabled={!userRoot}>新建画板</button>
              <button onClick={onImportPack} disabled={!userRoot}>导入画板包…</button>
            </div>
          </>
        ) : "正在加载…"}
      </div>
    );
  }
  if (active.status === "newer") return <div className="empty">该画板由更新版本创建，当前版本无法打开；原文件未被改动。<div className="mono muted">{active.path}</div></div>;
  if (active.status === "corrupt") return <div className="empty">画板文件已损坏且没有可用备份：{active.reason}<div className="mono muted">{active.path}</div></div>;
  return <ReactFlowProvider key={active.key}><BoardCanvas {...canvasProps} /></ReactFlowProvider>;
}

export function AppShell(props: {
  view: AppView; sessions: Session[]; activeKey: string | null; userRoot: string | null; ready: boolean;
  renameRequest?: { key: string; nonce: number } | null;
  version: string | null; updateNotice: string | null; packMenu: { x: number; y: number } | null;
  feedbackUnread?: number; feedbackNeedsInfo?: number;
  boardListOpen: boolean; manageBoards: boolean; settingsLoaded: boolean;
  runIndicator: ComponentProps<typeof RunIndicator>; updateStatus: UpdateStatusView; update: UpdateControl; theme: ThemeControl;
  onDeferUpdate(): void; tableError: string | null; settingsFileProblem: string | null; settingsOpen: boolean;
  usageNotice: { level: "warn" | "alert"; total: number; limit: number } | null;
  canvasProps: ComponentProps<typeof BoardCanvas>;
  onActivate(key: string): void; onCloseTab(key: string): void; onCloseOtherTabs?(key: string): void;
  onRename(key: string, title: string): void;
  onCreate(): void; onOpenList(): void; onExportPack(key: string): void;
  onCopyTab?(key: string): void; onArchiveTab?(key: string): void; onUnarchiveTab?(key: string): void; onNotify?(message: string): void;
  onTabMenuOpenChange?(open: boolean): void;
  onOpenChangelog(): void;
  onOpenFeedback(): void; onCloseUpdateNotice(): void; onOpenListItem(path: string): void; onCloseBoardList(): void;
  onDeleteBoard(path: string): Promise<void>; onRenameBoard?(path: string, title: string): Promise<string | null>; onArchiveBoard(path: string): Promise<void>;
  onUnarchiveBoard(path: string): Promise<string | null>; onCopyBoard(path: string): Promise<string | null>;
  onExportBoard(path: string): void; onTogglePackMenu(at: { x: number; y: number }): void;
  onPackMenuPick(action: "importPack" | "exportPack"): void; onPackMenuClose(): void;
  onDismissTableError(): void; onOpenSettings(): void; onManageBoards(): void; onDismissUsage(): void;
  onUnarchive(): void; onCopyArchived(): void; onDismissBoardNotice(): void;
  onReload(key: string): void; onRetrySave(key: string): void; onExportFailure(key: string): void;
  onCloseMissing(key: string): void; onImportPack(): void; onToolbarSlot(slot: HTMLElement | null): void;
}) {
  const { view, sessions, activeKey, userRoot, ready } = props;
  const [boardListAnchor, setBoardListAnchor] = useState<{ x: number; y: number } | null>(null);
  const boardListTrigger = useRef<HTMLElement | null>(null);
  const openBoardListAt = useCallback((trigger: HTMLElement, manage: boolean) => {
    const rect = trigger.getBoundingClientRect();
    boardListTrigger.current = trigger;
    setBoardListAnchor({ x: rect.left, y: rect.bottom + 2 });
    if (manage) props.onManageBoards();
    else props.onOpenList();
  }, [props.onManageBoards, props.onOpenList]);
  const closeBoardList = useCallback(() => {
    props.onCloseBoardList();
    const trigger = boardListTrigger.current;
    boardListTrigger.current = null;
    if (trigger?.isConnected) trigger.focus();
  }, [props.onCloseBoardList]);

  return (
    <div className="app">
      <AppTopBar
        sessions={sessions}
        activeKey={activeKey}
        userRoot={userRoot}
        renameRequest={props.renameRequest ?? null}
        onActivate={props.onActivate}
        onClose={props.onCloseTab}
        onCloseOthers={(k) => props.onCloseOtherTabs?.(k)}
        onRename={props.onRename}
        onCreate={props.onCreate}
        onExportPack={props.onExportPack}
        onCopy={(k) => props.onCopyTab?.(k)}
        onArchive={(k) => props.onArchiveTab?.(k)}
        onUnarchive={(k) => props.onUnarchiveTab?.(k)}
        onNotify={(m) => props.onNotify?.(m)}
        onTabMenuOpenChange={props.onTabMenuOpenChange}
        updateNotice={props.updateNotice}
        onOpenChangelog={props.onOpenChangelog}
        onCloseUpdateNotice={props.onCloseUpdateNotice}
      />
      <AppToolbar setToolbarSlot={props.onToolbarSlot} canvasReady={view.openState === "ok"} runIndicator={props.runIndicator} packMenuOpen={props.packMenu !== null} packMenuDisabled={!userRoot} boardListOpen={props.boardListOpen} onTogglePackMenu={props.onTogglePackMenu} onOpenList={(t) => openBoardListAt(t, false)} version={props.version} onOpenChangelog={props.onOpenChangelog} onOpenFeedback={props.onOpenFeedback} settingsLoaded={props.settingsLoaded} onOpenSettings={props.onOpenSettings} update={props.update} theme={props.theme} feedbackUnread={props.feedbackUnread} feedbackNeedsInfo={props.feedbackNeedsInfo} />
      {props.boardListOpen && userRoot && (
        <BoardListDialog openPaths={sessions.map((s) => s.path)} manage={props.manageBoards} at={boardListAnchor} trigger={boardListTrigger.current} onOpen={props.onOpenListItem} onDelete={props.onDeleteBoard} onRename={props.onRenameBoard} onArchive={props.onArchiveBoard} onUnarchive={props.onUnarchiveBoard} onCopy={props.onCopyBoard} onExport={props.onExportBoard} onClose={closeBoardList} />
      )}
      {props.packMenu && <AppPackMenu at={props.packMenu} exportDisabledReason={view.exportDisabled} onPick={props.onPackMenuPick} onClose={props.onPackMenuClose} />}
      <AppNotices failures={view.failures} tableError={props.tableError} settingsFileProblem={props.settingsFileProblem} settingsOpen={props.settingsOpen} usageNotice={props.usageNotice} activeArchived={view.activeArchived} boardNotice={view.boardNotice} updateStatus={props.updateStatus} onDeferUpdate={props.onDeferUpdate} onDismissTableError={props.onDismissTableError} onOpenSettings={props.onOpenSettings} onManageBoards={(t) => openBoardListAt(t, true)} onDismissUsage={props.onDismissUsage} onUnarchive={props.onUnarchive} onCopyArchived={props.onCopyArchived} onDismissBoardNotice={props.onDismissBoardNotice} onReload={props.onReload} onRetrySave={props.onRetrySave} onExportPack={props.onExportFailure} onCloseMissing={props.onCloseMissing} />
      <main className="workspace"><AppWorkspace active={view.active} userRoot={userRoot} ready={ready} onCreate={props.onCreate} onImportPack={props.onImportPack} canvasProps={props.canvasProps} /></main>
    </div>
  );
}
