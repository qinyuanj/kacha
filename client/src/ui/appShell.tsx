// 工作台外壳：顶栏、工具栏、画板列表、画板包菜单、提示条与工作区。
import { useCallback, useRef, useState, type ComponentProps } from "react";
import { ReactFlowProvider } from "@xyflow/react";
import { AppNotices } from "./appNotices";
import type { AppView } from "./appView";
import { BoardCanvas } from "./BoardCanvas";
import { BoardListDialog } from "./BoardListDialog";
import { BoardToolbar } from "./BoardToolbar";
import { SettingsIcon } from "./icons";
import { BoardPackImportButton } from "../slices/boardPack/BoardPackImportButton";
import { BoardPackToolbarControl } from "../slices/boardPack/BoardPackToolbarControl";
import { RunIndicator } from "./RunIndicator";
import { TabBar } from "./TabBar";
import { ThemeSwitch } from "./ThemeSwitch";
import { UpdateNoticeBar } from "../slices/update/UpdateBars";
import { UpdateToolbarControl } from "../slices/update/UpdateToolbarControl";
import { useOptionalUpdateView } from "../slices/update/context";
import type { Session } from "./useBoardSessions";
import type { ThemeControl } from "./useTheme";
import { feedbackUnreadBadgeTitle } from "../core/feedbackReceipts";

function AppTopBar(props: {
  sessions: Session[]; activeKey: string | null; userRoot: string | null;
  renameRequest: { key: string; nonce: number } | null;
  onActivate(key: string): void; onClose(key: string): void; onCloseOthers(key: string): void;
  onRename(key: string, title: string): void;
  onCreate(): void;
  onCopy(key: string): void; onArchive(key: string): void; onUnarchive(key: string): void; onNotify(message: string): void;
  onTabMenuOpenChange?(open: boolean): void;
}) {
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
          onCopy={props.onCopy}
          onArchive={props.onArchive}
          onUnarchive={props.onUnarchive}
          onNotify={props.onNotify}
          onMenuOpenChange={props.onTabMenuOpenChange}
        />
      </div>
      <UpdateNoticeBar />
    </>
  );
}

function AppToolbar(props: {
  setToolbarSlot(slot: HTMLElement | null): void; canvasReady: boolean;
  runIndicator: ComponentProps<typeof RunIndicator>; activeKey: string | null; exportDisabledReason: string | null;
  boardListOpen: boolean; onOpenList(trigger: HTMLElement): void;
  settingsLoaded: boolean; onOpenSettings(): void;
  onOpenFeedback(): void; theme: ThemeControl;
  feedbackUnread?: number; feedbackNeedsInfo?: number;
}) {
  return (
    <div className="board-toolbar">
      <div ref={props.setToolbarSlot} className="board-toolbar-slot">{!props.canvasReady && <BoardToolbar disabled />}</div>
      <div className="board-toolbar-right">
        <button className="topbar-button board-list-toggle" aria-haspopup="dialog" aria-expanded={props.boardListOpen} title="打开已有画板" onClick={(e) => props.onOpenList(e.currentTarget)}>画板列表</button>
        <RunIndicator {...props.runIndicator} />
        <BoardPackToolbarControl activeKey={props.activeKey} exportDisabledReason={props.exportDisabledReason} />
        <UpdateToolbarControl />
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

export function AppWorkspace({ active, userRoot, ready, onCreate, canvasProps }: {
  active: Session | undefined; userRoot: string | null; ready: boolean;
  onCreate(): void; canvasProps: ComponentProps<typeof BoardCanvas>;
}) {
  if (!active || !userRoot) {
    return (
      <div className="empty">
        {ready ? (
          <>
            <div>没有打开的画板</div>
            <div className="empty-actions">
              <button className="primary" onClick={onCreate} disabled={!userRoot}>新建画板</button>
              <BoardPackImportButton />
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
  feedbackUnread?: number; feedbackNeedsInfo?: number;
  boardListOpen: boolean; manageBoards: boolean; settingsLoaded: boolean;
  runIndicator: ComponentProps<typeof RunIndicator>; theme: ThemeControl;
  tableError: string | null; settingsFileProblem: string | null; settingsOpen: boolean;
  canvasProps: ComponentProps<typeof BoardCanvas>;
  onActivate(key: string): void; onCloseTab(key: string): void; onCloseOtherTabs?(key: string): void;
  onRename(key: string, title: string): void;
  onCreate(): void; onOpenList(): void;
  onCopyTab?(key: string): void; onArchiveTab?(key: string): void; onUnarchiveTab?(key: string): void; onNotify?(message: string): void;
  onTabMenuOpenChange?(open: boolean): void;
  onOpenFeedback(): void; onOpenListItem(path: string): void; onCloseBoardList(): void;
  onDeleteBoard(path: string): Promise<void>; onRenameBoard?(path: string, title: string): Promise<string | null>; onArchiveBoard(path: string): Promise<void>;
  onUnarchiveBoard(path: string): Promise<string | null>; onCopyBoard(path: string): Promise<string | null>;
  onExportBoard(path: string): void;
  onDismissTableError(): void; onOpenSettings(): void; onManageBoards(): void;
  onUnarchive(): void; onCopyArchived(): void; onDismissBoardNotice(): void;
  onReload(key: string): void; onRetrySave(key: string): void;
  onCloseMissing(key: string): void; onToolbarSlot(slot: HTMLElement | null): void;
}) {
  const { view, sessions, activeKey, userRoot, ready } = props;
  const update = useOptionalUpdateView();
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
        onCopy={(k) => props.onCopyTab?.(k)}
        onArchive={(k) => props.onArchiveTab?.(k)}
        onUnarchive={(k) => props.onUnarchiveTab?.(k)}
        onNotify={(m) => props.onNotify?.(m)}
        onTabMenuOpenChange={props.onTabMenuOpenChange}
      />
      <AppToolbar setToolbarSlot={props.onToolbarSlot} canvasReady={view.openState === "ok"} runIndicator={props.runIndicator} activeKey={activeKey} exportDisabledReason={view.exportDisabled} boardListOpen={props.boardListOpen} onOpenList={(t) => openBoardListAt(t, false)} onOpenFeedback={props.onOpenFeedback} settingsLoaded={props.settingsLoaded} onOpenSettings={props.onOpenSettings} theme={props.theme} feedbackUnread={props.feedbackUnread} feedbackNeedsInfo={props.feedbackNeedsInfo} />
      {props.boardListOpen && userRoot && (
        <BoardListDialog openPaths={sessions.map((s) => s.path)} manage={props.manageBoards} at={boardListAnchor} trigger={boardListTrigger.current} onOpen={props.onOpenListItem} onDelete={props.onDeleteBoard} onRename={props.onRenameBoard} onArchive={props.onArchiveBoard} onUnarchive={props.onUnarchiveBoard} onCopy={props.onCopyBoard} onExport={props.onExportBoard} onClose={closeBoardList} />
      )}
      <AppNotices failures={view.failures} tableError={props.tableError} settingsFileProblem={props.settingsFileProblem} settingsOpen={props.settingsOpen} activeArchived={view.activeArchived} boardNotice={view.boardNotice} onDismissTableError={props.onDismissTableError} onOpenSettings={props.onOpenSettings} onManageBoards={(t) => openBoardListAt(t, true)} onUnarchive={props.onUnarchive} onCopyArchived={props.onCopyArchived} onDismissBoardNotice={props.onDismissBoardNotice} onReload={props.onReload} onRetrySave={props.onRetrySave} onCloseMissing={props.onCloseMissing} />
      <main className="workspace"><AppWorkspace active={view.active} userRoot={userRoot} ready={ready} onCreate={props.onCreate} canvasProps={{ ...props.canvasProps, modalOpen: props.canvasProps.modalOpen || (update?.changelogOpen ?? false) }} /></main>
    </div>
  );
}
