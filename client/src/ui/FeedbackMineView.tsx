import { useCallback, useRef, useState } from "react";

import { FEEDBACK_NOT_FOUND, FEEDBACK_READ_FAILED, feedbackStatusLabel } from "../core/feedback";
import {
  cleanFeedbackComment, currentVersionOlder, extractReleaseVersionFromComments, feedbackTextParts,
  formatFeedbackTime, latestCommentId,
} from "../core/feedbackReceipts";
import type { FeedbackComment, FeedbackListOutcome, FeedbackSummary, FeedbackThreadOutcome, ShellPort } from "../shell/port";
import { useShell } from "./shell";
import { useOptionalUpdateView } from "../slices/update/context";
import type { UpdateTrigger } from "../slices/update/ports";
import type { FeedbackReceiptsControl } from "./useFeedbackReceipts";

function isSafeHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname);
  } catch {
    return false;
  }
}

function SafeFeedbackText({ text, onOpenUrl, className }: { text: string; onOpenUrl(url: string): void; className?: string }) {
  const parts = feedbackTextParts(text);
  return (
    <div className={className ?? "feedback-safe-text"}>
      {parts.map((part, index) => part.kind === "link" && part.url
        ? <button key={`${index}-${part.url}`} type="button" className="feedback-link-button" onClick={() => onOpenUrl(part.url!)}>{part.text}</button>
        : <span key={index}>{part.text}</span>)}
    </div>
  );
}

function FeedbackStatusBadge({ status, label, unread }: { status: string; label: string; unread?: boolean }) {
  return (
    <>
      <span className={`feedback-status feedback-status-${status}`}>{label || feedbackStatusLabel(status)}</span>
      {unread && <span className="feedback-unread-dot" aria-label="有未读更新" title="有未读更新" />}
    </>
  );
}

function FeedbackListRow({ item, onOpen }: { item: FeedbackSummary; onOpen(item: FeedbackSummary): void }) {
  return (
    <li>
      <button type="button" className={`feedback-list-item${item.unread ? " is-unread" : ""}`} onClick={() => onOpen(item)}>
        <span className="feedback-item-top">
          <span className="feedback-number">#{item.number}</span>
          <FeedbackStatusBadge status={item.status} label={item.status_label} unread={item.unread} />
        </span>
        <span className="feedback-item-title">{item.title || "（无标题）"}</span>
        <span className="feedback-item-meta">评论 {item.comments} · 更新于 {formatFeedbackTime(item.updated_at)}</span>
      </button>
    </li>
  );
}

function FeedbackListBody({ list, identityMissing, onGoSubmit, onOpen }: {
  list: FeedbackListOutcome | null; identityMissing: boolean; onGoSubmit(): void; onOpen(item: FeedbackSummary): void;
}) {
  if (identityMissing) return <FeedbackEmpty text="完成 Gitea 授权或在本机提交一条反馈后，这里会显示后续回执与进度。" onGoSubmit={onGoSubmit} />;
  if (!list || list.items.length === 0) return <FeedbackEmpty text="还没有提交过反馈。" onGoSubmit={onGoSubmit} />;
  return <ul className="feedback-list">{list.items.map((item) => <FeedbackListRow key={item.number} item={item} onOpen={onOpen} />)}</ul>;
}

function FeedbackEmpty({ text, onGoSubmit }: { text: string; onGoSubmit(): void }) {
  return <div className="feedback-empty"><p>{text}</p><button type="button" onClick={onGoSubmit}>去提交反馈</button></div>;
}

function FeedbackListToolbar({ receipts, allBusy, onRefresh, onMarkAll }: {
  receipts: FeedbackReceiptsControl; allBusy: boolean; onRefresh(): void; onMarkAll(): void;
}) {
  return (
    <div className="feedback-mine-head">
      <span className="feedback-mine-heading">我的反馈</span>
      <div className="feedback-mine-actions">
        <button type="button" disabled={receipts.refreshing} onClick={onRefresh}>{receipts.refreshing ? "刷新中…" : "刷新"}</button>
        <button type="button" disabled={allBusy || receipts.unreadCount === 0} onClick={onMarkAll}>{allBusy ? "正在标记…" : "全部标为已读"}</button>
      </div>
    </div>
  );
}

function FeedbackListView({ receipts, actionError, allBusy, onRefresh, onMarkAll, onOpen, onGoSubmit }: {
  receipts: FeedbackReceiptsControl; actionError: string; allBusy: boolean;
  onRefresh(): void; onMarkAll(): void; onOpen(item: FeedbackSummary): void; onGoSubmit(): void;
}) {
  const list = receipts.list;
  const identityMissing = !list || list.kind === "no_identity" || !list.identity_ready;
  const degraded = Boolean(list && (list.degraded || !list.ok));
  return (
    <div className="feedback-mine">
      <FeedbackListToolbar receipts={receipts} allBusy={allBusy} onRefresh={onRefresh} onMarkAll={onMarkAll} />
      {receipts.refreshing && <div className="feedback-loading" role="status">正在刷新反馈回执…</div>}
      {degraded && (
        <div className="feedback-offline" role="status">
          <span>{list?.message || FEEDBACK_READ_FAILED}</span>
          <button type="button" onClick={onRefresh}>重试</button>
        </div>
      )}
      {actionError && <div className="form-alert form-alert-error" role="alert">{actionError}</div>}
      <FeedbackListBody list={list} identityMissing={identityMissing} onGoSubmit={onGoSubmit} onOpen={onOpen} />
    </div>
  );
}

function FeedbackCommentList({ comments, onOpenUrl }: { comments: readonly FeedbackComment[]; onOpenUrl(url: string): void }) {
  const cleaned = comments
    .map((comment) => ({ ...comment, clean: cleanFeedbackComment(comment.body) }))
    .filter((comment) => comment.clean.length > 0);
  if (cleaned.length === 0) return <p className="form-row-hint">暂无面向用户的回执内容。</p>;
  return (
    <ol className="feedback-comments">
      {cleaned.map((comment) => (
        <li className="feedback-comment" key={comment.id}>
          <div className="feedback-comment-meta"><span>{comment.author || "维护者"}</span><time dateTime={comment.created_at}>{formatFeedbackTime(comment.created_at)}</time></div>
          <SafeFeedbackText text={comment.clean} onOpenUrl={onOpenUrl} />
        </li>
      ))}
    </ol>
  );
}

function ReleaseUpdateAction({ thread, version, updateEnabled, updateBusy, onCheckUpdate }: {
  thread: FeedbackThreadOutcome; version: string; updateEnabled: boolean; updateBusy: boolean; onCheckUpdate(): void;
}) {
  if (thread.status !== "released") return null;
  const releaseVersion = extractReleaseVersionFromComments(thread.comments);
  if (!releaseVersion) return null;
  if (!currentVersionOlder(version, releaseVersion)) return <span className="form-row-hint">当前版本已包含此更新</span>;
  if (!updateEnabled) return null;
  return <button type="button" className="primary" disabled={updateBusy} onClick={onCheckUpdate}>{updateBusy ? "正在检查更新…" : "检查更新"}</button>;
}

function FeedbackThreadActions({ thread, version, updateEnabled, updateBusy, updateMessage, actionError, onOpenUrl, onCheckUpdate }: {
  thread: FeedbackThreadOutcome; version: string; updateEnabled: boolean; updateBusy: boolean; updateMessage: string; actionError: string;
  onOpenUrl(url: string): void; onCheckUpdate(): void;
}) {
  const needsInfo = thread.status === "needs_info";
  return (
    <>
      {actionError && <div className="form-alert form-alert-error" role="alert">{actionError}</div>}
      <div className="feedback-thread-actions">
        {isSafeHttpUrl(thread.html_url) && <button type="button" onClick={() => onOpenUrl(thread.html_url)}>{needsInfo ? "在 Gitea 中查看并回复" : "在 Gitea 中打开"}</button>}
        <ReleaseUpdateAction thread={thread} version={version} updateEnabled={updateEnabled} updateBusy={updateBusy} onCheckUpdate={onCheckUpdate} />
        {updateMessage && <span className="form-row-hint" role="status">{updateMessage}</span>}
      </div>
    </>
  );
}

function FeedbackThreadBody({ thread, version, updateEnabled, updateBusy, updateMessage, actionError, onOpenUrl, onCheckUpdate }: {
  thread: FeedbackThreadOutcome; version: string; updateEnabled: boolean; updateBusy: boolean; updateMessage: string; actionError: string;
  onOpenUrl(url: string): void; onCheckUpdate(): void;
}) {
  const comments = [...thread.comments].sort((a, b) => {
    if (a.created_at !== b.created_at) return a.created_at < b.created_at ? -1 : 1;
    return a.id - b.id;
  });
  return (
    <>
      <div className="feedback-thread-summary">
        <div className="feedback-thread-title-row">
          <h3>{thread.title || "（无标题）"}</h3>
          <FeedbackStatusBadge status={thread.status} label={thread.status_label} />
        </div>
        <p className="feedback-meta">提交于 {formatFeedbackTime(thread.created_at)} · 更新于 {formatFeedbackTime(thread.updated_at)}</p>
      </div>
      <section className="feedback-thread-section">
        <h4>原始反馈</h4>
        <SafeFeedbackText text={thread.body || "（无正文）"} onOpenUrl={onOpenUrl} className="feedback-safe-text feedback-body-text" />
      </section>
      <section className="feedback-thread-section">
        <h4>回执与评论（{comments.length}）</h4>
        <FeedbackCommentList comments={comments} onOpenUrl={onOpenUrl} />
      </section>
      <FeedbackThreadActions thread={thread} version={version} updateEnabled={updateEnabled} updateBusy={updateBusy} updateMessage={updateMessage} actionError={actionError} onOpenUrl={onOpenUrl} onCheckUpdate={onCheckUpdate} />
    </>
  );
}

interface ThreadSelection {
  selected: FeedbackSummary | null; thread: FeedbackThreadOutcome | null; loading: boolean; error: string;
  open(item: FeedbackSummary): Promise<void>; back(): void;
}

function threadFailureMessage(result: FeedbackThreadOutcome): string {
  return result.message || (result.kind === "not_found" ? FEEDBACK_NOT_FOUND : FEEDBACK_READ_FAILED);
}

async function markOpenedThread(item: FeedbackSummary, result: FeedbackThreadOutcome, markRead: FeedbackReceiptsControl["markRead"]): Promise<boolean> {
  const changed = item.unread || result.updated_at !== item.updated_at || result.status !== item.status || result.comments.length !== item.comments;
  if (!changed) return true;
  try {
    await markRead({ ...item, updated_at: result.updated_at, status: result.status, comments: result.comments.length }, latestCommentId(result.comments));
    return true;
  } catch {
    return false;
  }
}

function useThreadSelection(port: ShellPort, markRead: FeedbackReceiptsControl["markRead"], setActionError: (message: string) => void): ThreadSelection {
  const [selected, setSelected] = useState<FeedbackSummary | null>(null);
  const [thread, setThread] = useState<FeedbackThreadOutcome | null>(null);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState("");
  const requestSeq = useRef(0);
  const open = useCallback(async (item: FeedbackSummary) => {
    const seq = ++requestSeq.current;
    setSelected(item); setThread(null); setError(""); setActionError(""); setLoading(true);
    try {
      const result = await port.feedback.thread(item.number);
      if (seq !== requestSeq.current) return;
      setThread(result);
      if (!result.ok) {
        setError(threadFailureMessage(result));
        return;
      }
      const readSaved = await markOpenedThread(item, result, markRead);
      if (!readSaved && seq === requestSeq.current) setActionError("已读状态保存失败，请稍后刷新重试");
    } catch {
      if (seq === requestSeq.current) setError(FEEDBACK_READ_FAILED);
    } finally {
      if (seq === requestSeq.current) setLoading(false);
    }
  }, [markRead, port, setActionError]);
  const back = useCallback(() => {
    requestSeq.current += 1; setSelected(null); setThread(null); setError(""); setLoading(false);
  }, []);
  return { selected, thread, loading, error, open, back };
}

function useMineActions(receipts: FeedbackReceiptsControl, trigger: UpdateTrigger | null, setActionError: (message: string) => void) {
  const [allBusy, setAllBusy] = useState(false);
  const [updateBusy, setUpdateBusy] = useState(false);
  const [updateMessage, setUpdateMessage] = useState("");
  const refresh = useCallback(async () => {
    setActionError("");
    try { await receipts.refresh(true); } catch { setActionError(FEEDBACK_READ_FAILED); }
  }, [receipts, setActionError]);
  const markAllRead = useCallback(async () => {
    if (allBusy) return;
    setAllBusy(true); setActionError("");
    try { await receipts.markAllRead(); } catch { setActionError("部分已读状态保存失败，请刷新后重试"); } finally { setAllBusy(false); }
  }, [allBusy, receipts, setActionError]);
  const checkUpdate = useCallback(async () => {
    if (updateBusy) return;
    setUpdateBusy(true); setUpdateMessage("");
    try {
      const result = trigger ? await trigger.checkNow() : { ok: false as const, reason: "更新尚不可用" };
      setUpdateMessage(result.ok ? "已发起检查更新" : (result.reason ?? "检查更新失败，请稍后重试"));
    } catch { setUpdateMessage("检查更新失败，请稍后重试"); } finally { setUpdateBusy(false); }
  }, [trigger, updateBusy]);
  return { allBusy, updateBusy, updateMessage, refresh, markAllRead, checkUpdate };
}

interface FeedbackMineViewProps { receipts: FeedbackReceiptsControl; version: string; onGoSubmit(): void }

export function FeedbackMineView({ receipts, version, onGoSubmit }: FeedbackMineViewProps) {
  const port = useShell();
  const update = useOptionalUpdateView();
  const [actionError, setActionError] = useState("");
  const selection = useThreadSelection(port, receipts.markRead, setActionError);
  const actions = useMineActions(receipts, update?.trigger ?? null, setActionError);
  const openUrl = (url: string) => { if (isSafeHttpUrl(url)) port.ui.openExternal(url); };
  if (selection.selected) {
    return (
      <div className="feedback-mine feedback-thread">
        <div className="feedback-mine-head">
          <button type="button" onClick={selection.back}>返回列表</button>
          <span className="feedback-mine-heading">反馈 #{selection.selected.number}</span>
        </div>
        {selection.loading && <div className="feedback-loading" role="status">正在读取反馈详情…</div>}
        {selection.error && (
          <div className="feedback-offline" role="alert">
            <span>{selection.error}</span>
            <button type="button" onClick={() => void selection.open(selection.selected!)}>重试</button>
          </div>
        )}
        {selection.thread?.ok && (
          <FeedbackThreadBody thread={selection.thread} version={version} updateEnabled={update?.enabled === true} updateBusy={actions.updateBusy} updateMessage={actions.updateMessage} actionError={actionError} onOpenUrl={openUrl} onCheckUpdate={() => void actions.checkUpdate()} />
        )}
      </div>
    );
  }
  return (
    <FeedbackListView
      receipts={receipts} actionError={actionError} allBusy={actions.allBusy}
      onRefresh={() => void actions.refresh()} onMarkAll={() => void actions.markAllRead()}
      onOpen={(item) => void selection.open(item)} onGoSubmit={onGoSubmit}
    />
  );
}
