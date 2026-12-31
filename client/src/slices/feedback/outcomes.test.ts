import { describe, expect, it } from "vitest";
import { FEEDBACK_FAILURE_MESSAGES, FEEDBACK_READ_FAILED } from "../../core/feedback";
import {
  cleanContributors, degradedFeedbackList, degradedFeedbackThread, diagnosticsOutcomeOf, diagnosticsPackOutcomeOf,
  normalizeMineOutcome, normalizeThreadOutcome, unavailableFeedbackList, unavailableFeedbackSend, unavailableFeedbackThread,
} from "./outcomes";
import { FEEDBACK_LIST, FEEDBACK_THREAD } from "./testing/feedbackPortContract";

describe("反馈与诊断结局纯映射", () => {
  it("不可用结局带稳定 code 与文案", () => {
    expect(unavailableFeedbackSend()).toEqual({ ok: false, kind: "unavailable", message: FEEDBACK_FAILURE_MESSAGES.unavailable });
    expect(unavailableFeedbackList()).toMatchObject({ ok: false, kind: "unavailable", items: [], unread_count: 0, needs_info_count: 0 });
    expect(unavailableFeedbackThread(9)).toMatchObject({ ok: false, kind: "unavailable", number: 9, comments: [] });
    expect(degradedFeedbackList()).toMatchObject({ ok: false, kind: "unreachable", message: FEEDBACK_READ_FAILED, degraded: true });
    expect(degradedFeedbackThread(9)).toMatchObject({ ok: false, kind: "unreachable", number: 9, status_label: "" });
  });

  it("normalizeMineOutcome 与 normalizeThreadOutcome 容忍空值与非数组字段", () => {
    expect(normalizeMineOutcome(null)).toEqual(degradedFeedbackList());
    expect(normalizeMineOutcome(undefined)).toEqual(degradedFeedbackList());
    expect(normalizeMineOutcome({ ...FEEDBACK_LIST, items: null as never }).items).toEqual([]);
    expect(normalizeMineOutcome(FEEDBACK_LIST)).toEqual(FEEDBACK_LIST);
    expect(normalizeThreadOutcome(17, null)).toEqual(degradedFeedbackThread(17));
    expect(normalizeThreadOutcome(17, { ...FEEDBACK_THREAD, comments: undefined as never }).comments).toEqual([]);
    expect(normalizeThreadOutcome(17, FEEDBACK_THREAD)).toEqual(FEEDBACK_THREAD);
  });

  it("诊断导出与附件包 DTO 映射保留默认文案与文件名回退", () => {
    expect(diagnosticsOutcomeOf({ ok: true, kind: "saved", message: "", bytes: 12 })).toEqual({ kind: "saved", bytes: 12 });
    expect(diagnosticsOutcomeOf({ ok: false, kind: "cancelled", message: "", bytes: 0 })).toEqual({ kind: "cancelled" });
    expect(diagnosticsOutcomeOf({ ok: false, kind: "failed", message: "", bytes: 0 })).toEqual({ kind: "failed", message: "导出诊断包失败" });
    expect(diagnosticsOutcomeOf({ ok: false, kind: "failed", message: "占用", bytes: 0 })).toEqual({ kind: "failed", message: "占用" });
    expect(diagnosticsPackOutcomeOf({ ok: true, kind: "saved", name: "", data: "QUJD" })).toEqual({ kind: "saved", name: "diagnostics.zip", contentType: "application/zip", data: "QUJD" });
    expect(diagnosticsPackOutcomeOf({ ok: true, kind: "saved", name: "a.zip", data: "QUJD" })).toEqual({ kind: "saved", name: "a.zip", contentType: "application/zip", data: "QUJD" });
    expect(diagnosticsPackOutcomeOf({ ok: true, kind: "failed", name: "", data: "QUJD", message: "bad" })).toEqual({ kind: "failed", message: "bad" });
    expect(diagnosticsPackOutcomeOf({ ok: false, kind: "failed", name: "", data: "" })).toEqual({ kind: "failed", message: "诊断包生成失败，请重试" });
    expect(diagnosticsPackOutcomeOf({ ok: true, kind: "saved", name: "a.zip", data: "" })).toEqual({ kind: "failed", message: "诊断包生成失败，请重试" });
  });

  it("cleanContributors 仅保留字符串项", () => {
    expect(cleanContributors(["甲", 1, "乙", null])).toEqual(["甲", "乙"]);
    expect(cleanContributors("甲")).toEqual([]);
    expect(cleanContributors(null)).toEqual([]);
  });
});
