import { useCallback, useEffect, useRef, useState } from "react";

import { FEEDBACK_READ_FAILED, type FeedbackStatusCode } from "../core/feedback";
import { feedbackStatusKnown, sortFeedbackItems } from "../core/feedbackReceipts";
import type { FeedbackListOutcome, FeedbackReadSpec, FeedbackSummary, ShellPort } from "../shell/port";

const INITIAL_DELAY_MS = 5000;
const POLL_MS = 10 * 60 * 1000;
const RESUME_COOLDOWN_MS = 2 * 60 * 1000;

export interface FeedbackReceiptsControl {
  list: FeedbackListOutcome | null;
  loading: boolean;
  refreshing: boolean;
  unreadCount: number;
  needsInfoCount: number;
  identityReady: boolean;
  refresh(force?: boolean): Promise<void>;
  markRead(item: FeedbackSummary, lastCommentId?: number): Promise<void>;
  markAllRead(): Promise<void>;
  clear(): void;
  activate(): void;
}

const EMPTY_LIST: FeedbackListOutcome = {
  ok: false, kind: "unreachable", message: FEEDBACK_READ_FAILED, identity_ready: false,
  from_cache: false, degraded: true, items: [], unread_count: 0, needs_info_count: 0,
};

function withItems(list: FeedbackListOutcome, items: FeedbackListOutcome["items"]): FeedbackListOutcome {
  return {
    ...list, items,
    unread_count: items.filter((item) => item.unread).length,
    needs_info_count: items.filter((item) => item.unread && item.status === "needs_info").length,
  };
}

function normalizeList(next: FeedbackListOutcome): FeedbackListOutcome {
  return withItems({ ...EMPTY_LIST, ...next }, sortFeedbackItems(Array.isArray(next.items) ? next.items : []));
}

function statusOf(item: FeedbackSummary): FeedbackStatusCode {
  return feedbackStatusKnown(item.status) ? item.status : "queued";
}

function applyRead(list: FeedbackListOutcome, numbers: ReadonlySet<number>): FeedbackListOutcome {
  return withItems(list, list.items.map((item) => numbers.has(item.number) ? { ...item, unread: false } : item));
}

function readSpecOf(item: FeedbackSummary, lastCommentId?: number): FeedbackReadSpec {
  return {
    number: item.number, updated_at: item.updated_at, status: statusOf(item),
    ...(lastCommentId !== undefined ? { last_comment_id: lastCommentId } : {}),
  };
}

async function fetchListOutcome(port: ShellPort, force: boolean, previous: FeedbackListOutcome | null): Promise<FeedbackListOutcome> {
  try {
    return normalizeList(await port.feedback.listMine({ force }));
  } catch {
    return previous ? { ...previous, ok: false, kind: "unreachable", message: FEEDBACK_READ_FAILED, degraded: true } : EMPTY_LIST;
  }
}

function useFeedbackReceiptState(port: ShellPort) {
  const [list, setList] = useState<FeedbackListOutcome | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  const aliveRef = useRef(true);
  const listRef = useRef<FeedbackListOutcome | null>(null);
  const activeRef = useRef(false);
  const lastCheckedRef = useRef(0);
  const queueRef = useRef<Promise<void>>(Promise.resolve());
  listRef.current = list;

  useEffect(() => {
    aliveRef.current = true;
    return () => { aliveRef.current = false; };
  }, []);

  const fetchNow = useCallback((force: boolean, explicit: boolean) => {
    const run = async () => {
      if (explicit) setRefreshing(true);
      const next = await fetchListOutcome(port, force, listRef.current);
      if (!aliveRef.current) return;
      listRef.current = next;
      setList(next);
      activeRef.current = next.identity_ready && next.kind !== "no_identity";
      lastCheckedRef.current = Date.now();
      if (explicit) setRefreshing(false);
    };
    const next = queueRef.current.then(run, run);
    queueRef.current = next.catch(() => undefined);
    return next;
  }, [port]);

  const silentRefresh = useCallback(() => fetchNow(false, false), [fetchNow]);
  const refresh = useCallback((force = false) => {
    activeRef.current = true;
    return fetchNow(force, true);
  }, [fetchNow]);

  const activate = useCallback(() => {
    const wasInactive = !activeRef.current || listRef.current === null;
    activeRef.current = true;
    if (wasInactive) void silentRefresh();
  }, [silentRefresh]);

  const clear = useCallback(() => {
    activeRef.current = false;
    lastCheckedRef.current = 0;
    listRef.current = null;
    setList(null);
  }, []);

  return { list, setList, listRef, aliveRef, activeRef, lastCheckedRef, refreshing, silentRefresh, refresh, activate, clear };
}

function useFeedbackMarkRead(
  port: ShellPort,
  aliveRef: { current: boolean },
  listRef: { current: FeedbackListOutcome | null },
  setList: (update: (previous: FeedbackListOutcome | null) => FeedbackListOutcome | null) => void,
) {
  return useCallback(async (item: FeedbackSummary, lastCommentId?: number) => {
    await port.feedback.markRead(readSpecOf(item, lastCommentId));
    if (!aliveRef.current) return;
    setList((previous) => {
      if (!previous) return previous;
      const next = applyRead(previous, new Set([item.number]));
      listRef.current = next;
      return next;
    });
  }, [aliveRef, listRef, port, setList]);
}

function useFeedbackMarkAllRead(
  port: ShellPort,
  aliveRef: { current: boolean },
  listRef: { current: FeedbackListOutcome | null },
  setList: (update: (previous: FeedbackListOutcome | null) => FeedbackListOutcome | null) => void,
) {
  return useCallback(async () => {
    const current = listRef.current;
    if (!current) return;
    const unread = current.items.filter((item) => item.unread);
    const read = new Set<number>();
    for (const item of unread) {
      await port.feedback.markRead(readSpecOf(item));
      read.add(item.number);
    }
    if (!aliveRef.current) return;
    setList((previous) => {
      if (!previous) return previous;
      const next = applyRead(previous, read);
      listRef.current = next;
      return next;
    });
  }, [aliveRef, listRef, port, setList]);
}

function useFeedbackAutoPoll(
  silentRefresh: () => Promise<void>,
  activeRef: { current: boolean },
  lastCheckedRef: { current: number },
  enabled: boolean,
) {
  useEffect(() => {
    if (!enabled) return;
    const initial = window.setTimeout(() => { void silentRefresh(); }, INITIAL_DELAY_MS);
    const poll = window.setInterval(() => {
      if (activeRef.current) void silentRefresh();
    }, POLL_MS);
    const onVisibility = () => {
      if (document.visibilityState !== "visible") return;
      if (Date.now() - lastCheckedRef.current < RESUME_COOLDOWN_MS) return;
      void silentRefresh();
    };
    document.addEventListener("visibilitychange", onVisibility);
    return () => {
      window.clearTimeout(initial);
      window.clearInterval(poll);
      document.removeEventListener("visibilitychange", onVisibility);
    };
  }, [enabled, silentRefresh, activeRef, lastCheckedRef]);
}

/** 工作台共享的回执状态：低频静默轮询，顶栏角标与弹窗列表读写同一份数据。 */
export function useFeedbackReceipts(port: ShellPort, options: { auto?: boolean } = {}): FeedbackReceiptsControl {
  const state = useFeedbackReceiptState(port);
  const markRead = useFeedbackMarkRead(port, state.aliveRef, state.listRef, state.setList);
  const markAllRead = useFeedbackMarkAllRead(port, state.aliveRef, state.listRef, state.setList);
  useFeedbackAutoPoll(state.silentRefresh, state.activeRef, state.lastCheckedRef, options.auto !== false);
  const effective = state.list ?? EMPTY_LIST;
  return {
    list: state.list, loading: state.list === null, refreshing: state.refreshing,
    unreadCount: effective.unread_count, needsInfoCount: effective.needs_info_count,
    identityReady: effective.identity_ready,
    refresh: state.refresh, markRead, markAllRead, clear: state.clear, activate: state.activate,
  };
}
