// 反馈与诊断窄端口的双端参数化契约：同一组断言驱动桌面生产适配器与切片内存同形适配器。
import { describe, expect, it } from "vitest";
import { FEEDBACK_FAILURE_MESSAGES, FEEDBACK_READ_FAILED } from "../../../core/feedback";
import type {
  DiagnosticsOutcome, DiagnosticsPackOutcome, FeedbackAuthStart, FeedbackAuthStatus, FeedbackDiagnosticsPort,
  FeedbackListOutcome, FeedbackOutcome, FeedbackPort, FeedbackReadSpec, FeedbackSpec, FeedbackThreadOutcome,
} from "../ports";

export const FEEDBACK_SPEC: FeedbackSpec = {
  title: "画板打开失败",
  category: "bug",
  body: "启动后点不开最近画板",
  version: "1.6.8",
  build: "20261121",
  os: "Windows 11",
  board_name: "角色设定",
  screenshots: [{ name: "画面.png", content_type: "image/png", data: "iVBORw0KGgo=" }],
  diagnostics_pack: { name: "diagnostics.zip", content_type: "application/zip", data: "UEsDBA==" },
};

export const FEEDBACK_SUCCESS: FeedbackOutcome = {
  ok: true, kind: "ok", message: "已提交 #17", number: 17, url: "https://gitea.test/kacha-feedback/issues/17",
};

export const FEEDBACK_FAILURE: FeedbackOutcome = {
  ok: false, kind: "unreachable", message: "Gitea 不可达，请稍后再试",
};

export const FEEDBACK_UNAUTHORIZED: FeedbackOutcome = {
  ok: false, kind: "unauthorized", message: "Gitea token 无效或权限不足",
};

export const FEEDBACK_LIST: FeedbackListOutcome = {
  ok: true, kind: "ok", message: "", identity_ready: true, from_cache: false, degraded: false,
  items: [{
    number: 17, title: "画板打开失败", status: "promoted", status_label: "已转入研发",
    comments: 1, updated_at: "2026-12-30T07:50:00Z", created_at: "2026-12-29T01:00:00Z",
    html_url: "https://gitea.test/kacha-feedback/issues/17", unread: true,
  }],
  unread_count: 1,
  needs_info_count: 0,
};

export const FEEDBACK_THREAD: FeedbackThreadOutcome = {
  ok: true, kind: "ok", message: "", number: 17, title: "画板打开失败",
  body: "启动后点不开最近画板", html_url: "https://gitea.test/kacha-feedback/issues/17",
  status: "promoted", status_label: "已转入研发", created_at: "2026-12-29T01:00:00Z", updated_at: "2026-12-30T07:50:00Z",
  comments: [{ id: 88, body: "已转入研发", author: "维护者", created_at: "2026-12-30T07:50:00Z", updated_at: "2026-12-30T07:50:00Z" }],
};

export const FEEDBACK_THREAD_FAILURE: FeedbackThreadOutcome = {
  ok: false, kind: "unreachable", message: FEEDBACK_READ_FAILED, number: 17, title: "", body: "",
  html_url: "", status: "queued", status_label: "", created_at: "", updated_at: "", comments: [],
};

export const FEEDBACK_READ: FeedbackReadSpec = {
  number: 17, updated_at: "2026-12-30T07:50:00Z", status: "promoted", last_comment_id: 88,
};

export interface FeedbackContractHarness {
  readonly feedback: FeedbackPort;
  sentSpecs(): readonly FeedbackSpec[];
  lastListForce(): boolean | undefined;
  lastMarkRead(): FeedbackReadSpec | undefined;
  listCallCount(): number;
  threadCallCount(): number;
  contributorsSourceCalls(): number;
  setAuthStatus(status: FeedbackAuthStatus): void;
  setAuthStart(result: FeedbackAuthStart): void;
  setAuthReset(handler: () => Promise<void>): void;
  setSendOutcome(outcome: FeedbackOutcome): void;
  setContributorsSource(source: () => Promise<unknown>): void;
  setListOutcome(outcome: FeedbackListOutcome): void;
  failListSource(error: Error): void;
  setThreadOutcome(outcome: FeedbackThreadOutcome): void;
  failThreadSource(error: Error): void;
}

export interface DiagnosticsContractHarness {
  readonly diagnostics: FeedbackDiagnosticsPort;
  setExportOutcome(outcome: DiagnosticsOutcome): void;
  setExportError(error?: Error): void;
  setPackOutcome(outcome: DiagnosticsPackOutcome): void;
  setPackError(error?: Error): void;
}

/** 反馈窄端口主契约：结果、透传参数、结构化降级、贡献者清洗与特性关闭边界双端同判据。 */
export function feedbackPortContract(
  name: string,
  createHarness: (options: { enabled: boolean }) => FeedbackContractHarness | Promise<FeedbackContractHarness>,
): void {
  describe(`${name} 的 FeedbackPort 窄端口契约`, () => {
    it("send 原样透传规格与成功/失败同形结局，并记录到达底层的请求", async () => {
      const h = await createHarness({ enabled: true });
      for (const outcome of [FEEDBACK_SUCCESS, FEEDBACK_FAILURE, FEEDBACK_UNAUTHORIZED]) {
        h.setSendOutcome(outcome);
        const got = await h.feedback.send(FEEDBACK_SPEC);
        expect(got).toEqual(outcome);
        expect(typeof got.ok).toBe("boolean");
        expect(typeof got.kind).toBe("string");
        expect(typeof got.message).toBe("string");
      }
      expect(h.sentSpecs()).toEqual([FEEDBACK_SPEC, FEEDBACK_SPEC, FEEDBACK_SPEC]);
    });

    it("反馈特性关闭时 send 返回结构化不可用且不触达底层发送", async () => {
      const h = await createHarness({ enabled: false });
      const got = await h.feedback.send(FEEDBACK_SPEC);
      expect(got).toEqual({ ok: false, kind: "unavailable", message: FEEDBACK_FAILURE_MESSAGES.unavailable });
      expect(h.sentSpecs()).toEqual([]);
    });

    it("OAuth 状态与发起授权透传底层结果，不受反馈提交开关拦截", async () => {
      for (const enabled of [true, false]) {
        const h = await createHarness({ enabled });
        const status: FeedbackAuthStatus = { authorized: true, pending: false, message: "已授权", user_id: 7, user_name: "画师" };
        const start: FeedbackAuthStart = { ok: true, url: "https://gitea.test/oauth", message: "请确认授权" };
        h.setAuthStatus(status);
        h.setAuthStart(start);
        expect(await h.feedback.authStatus()).toEqual(status);
        expect(await h.feedback.authStart()).toEqual(start);
      }
    });

    it("authReset 等待底层复位完成并在底层拒绝时原样透传失败", async () => {
      const h = await createHarness({ enabled: true });
      let releaseReset!: () => void;
      let resetCalls = 0;
      h.setAuthReset(() => {
        resetCalls += 1;
        return new Promise<void>((resolve) => { releaseReset = resolve; });
      });
      let settled = false;
      const resetPromise = h.feedback.authReset();
      resetPromise.then(() => { settled = true; }, () => { settled = true; });
      expect(resetCalls).toBe(1);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      releaseReset();
      await expect(resetPromise).resolves.toBeUndefined();
      expect(settled).toBe(true);

      let rejectReset!: (reason?: unknown) => void;
      const failure = new Error("reset failed");
      h.setAuthReset(() => new Promise<void>((_resolve, reject) => { resetCalls += 1; rejectReset = reject; }));
      let failureSettled = false;
      const failingReset = h.feedback.authReset();
      failingReset.then(() => { failureSettled = true; }, () => { failureSettled = true; });
      expect(resetCalls).toBe(2);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(failureSettled).toBe(false);
      rejectReset(failure);
      await expect(failingReset).rejects.toBe(failure);
      expect(failureSettled).toBe(true);
    });

    it("contributors 过滤非字符串、容忍空值与异常并在特性关闭时不请求底层", async () => {
      const h = await createHarness({ enabled: true });
      h.setContributorsSource(async () => ["实时画师", "协作画师"]);
      expect(await h.feedback.contributors()).toEqual(["实时画师", "协作画师"]);
      h.setContributorsSource(async () => ["有效画师", 42, null]);
      expect(await h.feedback.contributors()).toEqual(["有效画师"]);
      h.setContributorsSource(async () => null);
      expect(await h.feedback.contributors()).toEqual([]);
      h.setContributorsSource(async () => { throw new Error("rpc down"); });
      expect(await h.feedback.contributors()).toEqual([]);

      const off = await createHarness({ enabled: false });
      off.setContributorsSource(async () => ["不应返回"]);
      expect(await off.feedback.contributors()).toEqual([]);
      expect(off.contributorsSourceCalls()).toBe(0);
    });

    it("listMine 透传 force 并返回结构化回执列表", async () => {
      const h = await createHarness({ enabled: true });
      h.setListOutcome(FEEDBACK_LIST);
      const got = await h.feedback.listMine({ force: true });
      expect(got).toEqual(FEEDBACK_LIST);
      expect(h.lastListForce()).toBe(true);
      expect(Array.isArray(got.items)).toBe(true);
      expect(got.unread_count).toBe(1);
    });

    it("listMine 底层抛错时降级为统一结构化离线结局", async () => {
      const h = await createHarness({ enabled: true });
      h.failListSource(new Error("network boom"));
      const got = await h.feedback.listMine();
      expect(got).toEqual({
        ok: false, kind: "unreachable", message: FEEDBACK_READ_FAILED, identity_ready: false,
        from_cache: false, degraded: true, items: [], unread_count: 0, needs_info_count: 0,
      });
      expect(h.listCallCount()).toBe(1);
    });

    it("thread 返回完整线程或结构化失败，底层抛错同样转为温和降级", async () => {
      const h = await createHarness({ enabled: true });
      h.setThreadOutcome(FEEDBACK_THREAD);
      expect(await h.feedback.thread(17)).toEqual(FEEDBACK_THREAD);
      h.setThreadOutcome(FEEDBACK_THREAD_FAILURE);
      const failed = await h.feedback.thread(17);
      expect(failed.ok).toBe(false);
      expect(failed.kind).toBe("unreachable");
      expect(failed.message).toBe(FEEDBACK_READ_FAILED);
      expect(failed.comments).toEqual([]);
      h.failThreadSource(new Error("thread rpc fail"));
      const thrown = await h.feedback.thread(23);
      expect(thrown).toMatchObject({ ok: false, kind: "unreachable", message: FEEDBACK_READ_FAILED, number: 23, comments: [] });
    });

    it("markRead 持久化已读快照后列表未读数立即归零", async () => {
      const h = await createHarness({ enabled: true });
      h.setListOutcome(FEEDBACK_LIST);
      await h.feedback.markRead(FEEDBACK_READ);
      expect(h.lastMarkRead()).toEqual(FEEDBACK_READ);
      const got = await h.feedback.listMine();
      expect(got.items.find((item) => item.number === 17)?.unread).toBe(false);
      expect(got.unread_count).toBe(0);
    });

    it("离线降级仍以返回值保留已有缓存条目", async () => {
      const h = await createHarness({ enabled: true });
      h.setListOutcome({ ...FEEDBACK_LIST, ok: false, kind: "unreachable", message: FEEDBACK_READ_FAILED, from_cache: true, degraded: true });
      const got = await h.feedback.listMine();
      expect(got.ok).toBe(false);
      expect(got.degraded).toBe(true);
      expect(got.items).toHaveLength(1);
    });

    it("反馈特性关闭时 listMine/thread 返回结构化不可用且不发起底层读取", async () => {
      const h = await createHarness({ enabled: false });
      h.setListOutcome(FEEDBACK_LIST);
      h.setThreadOutcome(FEEDBACK_THREAD);
      const list = await h.feedback.listMine({ force: true });
      expect(list.ok).toBe(false);
      expect(list.kind).toBe("unavailable");
      expect(list.items).toEqual([]);
      const thread = await h.feedback.thread(17);
      expect(thread.ok).toBe(false);
      expect(thread.kind).toBe("unavailable");
      expect(h.listCallCount()).toBe(0);
      expect(h.threadCallCount()).toBe(0);
    });
  });
}

/** 诊断包窄端口主契约：导出结局与附件包结局在桌面适配器与内存适配器上同形。 */
export function feedbackDiagnosticsPortContract(
  name: string,
  createHarness: () => DiagnosticsContractHarness | Promise<DiagnosticsContractHarness>,
): void {
  describe(`${name} 的 FeedbackDiagnosticsPort 窄端口契约`, () => {
    it("exportDiagnostics 返回 saved/cancelled/failed 同形结局并透传底层异常", async () => {
      const h = await createHarness();
      for (const outcome of [
        { kind: "saved", bytes: 42 } as const,
        { kind: "cancelled" } as const,
        { kind: "failed", message: "磁盘不可写" } as const,
      ]) {
        h.setExportOutcome(outcome);
        expect(await h.diagnostics.exportDiagnostics()).toEqual(outcome);
      }
      const failure = new Error("export rpc failed");
      h.setExportError(failure);
      await expect(h.diagnostics.exportDiagnostics()).rejects.toBe(failure);
      h.setExportError(undefined);
    });

    it("diagnosticsPack 返回附件包或失败结局并透传底层异常", async () => {
      const h = await createHarness();
      h.setPackOutcome({ kind: "saved", name: "diag.zip", contentType: "application/zip", data: "UEs=" });
      expect(await h.diagnostics.diagnosticsPack()).toEqual({ kind: "saved", name: "diag.zip", contentType: "application/zip", data: "UEs=" });
      h.setPackOutcome({ kind: "failed", message: "诊断包生成失败，请重试" });
      expect(await h.diagnostics.diagnosticsPack()).toEqual({ kind: "failed", message: "诊断包生成失败，请重试" });
      const failure = new Error("pack rpc failed");
      h.setPackError(failure);
      await expect(h.diagnostics.diagnosticsPack()).rejects.toBe(failure);
    });
  });
}
