// 反馈与排障信息切片的专属窄端口契约：界面只依赖这些窄接口，不再持有整棵 ShellPort 或借道 UiStore 诊断通道。
import type { FeedbackStatusCode } from "../../core/feedback";

export interface FeedbackAttachment { name: string; content_type: string; data: string }
export type DiagnosticsPackOutcome =
  | { kind: "saved"; name: string; contentType: string; data: string }
  | { kind: "failed"; message: string };

export interface FeedbackSpec {
  title: string; category: string; body: string; version: string; build: string; os: string;
  board_name: string; screenshots?: FeedbackAttachment[]; diagnostics_pack?: FeedbackAttachment;
}
export type FeedbackKind = "ok" | "duplicate" | "unreachable" | "unauthorized" | "rejected" | "invalid" | "too_large" | "unavailable";
export interface FeedbackOutcome { ok: boolean; kind: FeedbackKind; message: string; number?: number; url?: string }
export interface FeedbackAuthStatus { authorized: boolean; pending: boolean; message: string; user_id?: number; user_name?: string }
export interface FeedbackAuthStart { ok: boolean; url: string; message: string }
export interface FeedbackSummary {
  number: number; title: string; status: FeedbackStatusCode | string; status_label: string;
  comments: number; updated_at: string; created_at: string; html_url: string; unread: boolean;
}
export interface FeedbackListOutcome {
  ok: boolean; kind: string; message: string; identity_ready: boolean; from_cache: boolean; degraded: boolean;
  items: FeedbackSummary[]; unread_count: number; needs_info_count: number;
}
export interface FeedbackComment { id: number; body: string; author: string; created_at: string; updated_at: string }
export interface FeedbackThreadOutcome {
  ok: boolean; kind: string; message: string; number: number; title: string; body: string; html_url: string;
  status: FeedbackStatusCode | string; status_label: string; created_at: string; updated_at: string; comments: FeedbackComment[];
}
export interface FeedbackReadSpec { number: number; updated_at: string; status: FeedbackStatusCode; last_comment_id?: number }

/** 反馈提交、OAuth 状态/发起/重置、贡献者查询与已读回执查询的切片窄端口。 */
export interface FeedbackPort {
  send(spec: FeedbackSpec): Promise<FeedbackOutcome>;
  authStatus(): Promise<FeedbackAuthStatus>;
  authStart(): Promise<FeedbackAuthStart>;
  authReset(): Promise<void>;
  contributors(): Promise<string[]>;
  listMine(options?: { force?: boolean }): Promise<FeedbackListOutcome>;
  thread(number: number): Promise<FeedbackThreadOutcome>;
  markRead(spec: FeedbackReadSpec): Promise<void>;
}

export type FeedbackAuthPort = Pick<FeedbackPort, "authStatus" | "authStart" | "authReset">;
export type FeedbackReceiptsPort = Pick<FeedbackPort, "listMine" | "markRead">;

export type DiagnosticsOutcome =
  | { kind: "saved"; bytes: number }
  | { kind: "cancelled" }
  | { kind: "failed"; message: string };

/** 诊断包导出与脱敏附件包生成的切片窄端口（从 UiStore 收口）。 */
export interface FeedbackDiagnosticsPort {
  exportDiagnostics(): Promise<DiagnosticsOutcome>;
  diagnosticsPack(): Promise<DiagnosticsPackOutcome>;
}

/** 切片内部截图选取与复制文本所需的最小媒体能力。 */
export interface FeedbackMediaPort {
  pickImages(multiple: boolean): Promise<File[]>;
  copyText(text: string): Promise<void>;
}
