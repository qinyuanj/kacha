// 反馈与诊断结局的纯数据归一化：零 DOM、零桥接依赖，桌面适配器与内存同形适配器共用同一组形状。
import { FEEDBACK_FAILURE_MESSAGES, FEEDBACK_READ_FAILED } from "../../core/feedback";
import type {
  DiagnosticsOutcome, DiagnosticsPackOutcome, FeedbackListOutcome, FeedbackOutcome,
  FeedbackThreadOutcome,
} from "./ports";

export function unavailableFeedbackSend(): FeedbackOutcome {
  return { ok: false, kind: "unavailable", message: FEEDBACK_FAILURE_MESSAGES.unavailable };
}

export function degradedFeedbackList(): FeedbackListOutcome {
  return {
    ok: false, kind: "unreachable", message: FEEDBACK_READ_FAILED, identity_ready: false,
    from_cache: false, degraded: true, items: [], unread_count: 0, needs_info_count: 0,
  };
}

export function unavailableFeedbackList(): FeedbackListOutcome {
  return {
    ok: false, kind: "unavailable", message: FEEDBACK_FAILURE_MESSAGES.unavailable, identity_ready: false,
    from_cache: false, degraded: true, items: [], unread_count: 0, needs_info_count: 0,
  };
}

export function unavailableFeedbackThread(number: number): FeedbackThreadOutcome {
  return {
    ok: false, kind: "unavailable", message: FEEDBACK_FAILURE_MESSAGES.unavailable, number, title: "", body: "",
    html_url: "", status: "queued", status_label: "", created_at: "", updated_at: "", comments: [],
  };
}

export function degradedFeedbackThread(number: number): FeedbackThreadOutcome {
  return {
    ok: false, kind: "unreachable", message: FEEDBACK_READ_FAILED, number, title: "", body: "",
    html_url: "", status: "queued", status_label: "", created_at: "", updated_at: "", comments: [],
  };
}

export function normalizeMineOutcome(result: FeedbackListOutcome | null | undefined): FeedbackListOutcome {
  if (!result || typeof result !== "object") return degradedFeedbackList();
  return { ...degradedFeedbackList(), ...result, items: Array.isArray(result.items) ? result.items : [] };
}

export function normalizeThreadOutcome(number: number, result: FeedbackThreadOutcome | null | undefined): FeedbackThreadOutcome {
  if (!result || typeof result !== "object") return degradedFeedbackThread(number);
  return { ...degradedFeedbackThread(number), ...result, comments: Array.isArray(result.comments) ? result.comments : [] };
}

export function diagnosticsOutcomeOf(o: { ok: boolean; kind: string; message: string; bytes: number }): DiagnosticsOutcome {
  if (o.ok) return { kind: "saved", bytes: o.bytes };
  if (o.kind === "cancelled") return { kind: "cancelled" };
  return { kind: "failed", message: o.message || "导出诊断包失败" };
}

export function diagnosticsPackOutcomeOf(r: { ok: boolean; kind: string; message?: string; name: string; data: string }): DiagnosticsPackOutcome {
  if (!r.ok || r.kind !== "saved" || !r.data) return { kind: "failed", message: r.message || "诊断包生成失败，请重试" };
  return { kind: "saved", name: r.name || "diagnostics.zip", contentType: "application/zip", data: r.data };
}

export function cleanContributors(names: unknown): string[] {
  return Array.isArray(names) ? names.filter((name): name is string => typeof name === "string") : [];
}
