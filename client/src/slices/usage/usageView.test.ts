import { describe, expect, it, vi } from "vitest";
import type { Usage } from "./ports";
import { canClean, cleanUnreferenced, cleanupNote, limitDraftOf, parseLimitDraft, unreadableNotice, unreferencedSummary, usageBreakdown, usageByDate, usageLimitText, usageNoticeOf, usageNoticeVisible } from "./usageView";

const sampleUsage = (patch: Partial<Usage> = {}): Usage => ({
  total_bytes: 1024, boards_bytes: 512, meta_bytes: 256, last_access: 1700000000,
  by_date: [{ date: "2026-01-01", bytes: 512 }], unreferenced: [{ dir: "d1", bytes: 512, last_write: 1 }],
  unreadable_board: null, limit_bytes: 2048, limit_level: "warn", ...patch,
});

describe("存储用量与回收区纯规则", () => {
  it("上限档位提醒、忽略语义与阈值草稿解析", () => {
    expect(usageNoticeOf(sampleUsage())).toEqual({ level: "warn", total: 1024, limit: 2048 });
    expect(usageNoticeOf(sampleUsage({ limit_level: null }))).toBeNull();
    expect(usageNoticeOf(sampleUsage({ limit_bytes: null }))).toBeNull();
    expect(usageNoticeVisible("warn", "warn")).toBe(false);
    expect(usageNoticeVisible("alert", "warn")).toBe(true);
    expect(usageNoticeVisible("warn", "alert")).toBe(false);
    expect(usageLimitText("alert", 2048, 1024)).toContain("用量已满");
    expect(usageLimitText("warn", 1024, 2048)).toContain("用量接近上限");
    expect(limitDraftOf(null)).toBe("");
    expect(limitDraftOf(1024 * 1024 * 1.5)).toBe("1.5");
    expect(parseLimitDraft("  ")).toEqual({ ok: true, bytes: 0 });
    expect(parseLimitDraft("2")).toEqual({ ok: true, bytes: 2 * 1024 * 1024 });
    expect(parseLimitDraft("-1").ok).toBe(false);
    expect(parseLimitDraft("1e20").ok).toBe(false);
  });

  it("不可读画板阻断清理，未引用摘要与清理结果保持原文案", async () => {
    expect(unreferencedSummary([])).toBe("没有未引用任务目录");
    expect(unreferencedSummary([{ dir: "d1", bytes: 512, last_write: 1 }])).toContain("1 个未引用任务目录");
    expect(cleanupNote({ moved: [], skipped: [] })).toContain("0 个任务目录");
    expect(cleanupNote({ moved: [], skipped: ["a"] })).toContain("未动");
    expect(canClean(null, false)).toBe(false);
    expect(canClean(sampleUsage(), true)).toBe(false);
    expect(canClean(sampleUsage({ unreadable_board: "a" }), false)).toBe(false);
    expect(canClean(sampleUsage(), false)).toBe(true);
    expect(unreadableNotice("a")).toContain("a");
    expect(usageBreakdown(sampleUsage())).toContain("画板");
    expect(usageByDate(sampleUsage())).toContain("2026-01-01");
    expect(usageByDate(sampleUsage({ by_date: [] }))).toBe("还没有任务目录");
    const uport = { cleanupUnreferenced: vi.fn(async () => ({ ok: true, kind: "", message: "", moved: [{ dir: "d1", bytes: 1, last_write: 1 }], skipped: [], failed: [] })) };
    expect(await cleanUnreferenced(uport, null)).toEqual({ kind: "done", note: "" });
    expect(await cleanUnreferenced(uport, sampleUsage())).toMatchObject({ kind: "done" });
    uport.cleanupUnreferenced.mockRejectedValueOnce(new Error("fail"));
    expect(await cleanUnreferenced(uport, sampleUsage())).toEqual({ kind: "failed", error: "fail" });
  });
});
