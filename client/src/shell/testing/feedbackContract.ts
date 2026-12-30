import { describe, expect, it } from "vitest";

import type {
  FeedbackListOutcome, FeedbackOutcome, FeedbackReadSpec, FeedbackSpec, FeedbackThreadOutcome, ShellPort,
} from "../port";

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
  ok: true,
  kind: "ok",
  message: "已提交 #17",
  number: 17,
  url: "https://gitea.test/kacha-feedback/issues/17",
};

export const FEEDBACK_FAILURE: FeedbackOutcome = {
  ok: false,
  kind: "unreachable",
  message: "Gitea 不可达，请稍后再试",
  number: undefined,
  url: undefined,
};

export const FEEDBACK_UNAUTHORIZED: FeedbackOutcome = {
  ok: false,
  kind: "unauthorized",
  message: "Gitea token 无效或权限不足",
  number: undefined,
  url: undefined,
};

export const FEEDBACK_CONTRIBUTORS: readonly string[] = Object.freeze(["实时画师", "协作画师"]);

export const FEEDBACK_LIST: FeedbackListOutcome = {
  ok: true,
  kind: "ok",
  message: "",
  identity_ready: true,
  from_cache: false,
  degraded: false,
  items: [{
    number: 17, title: "画板打开失败", status: "promoted", status_label: "已转入研发",
    comments: 1, updated_at: "2026-12-30T07:50:00Z", created_at: "2026-12-29T01:00:00Z",
    html_url: "https://gitea.test/kacha-feedback/issues/17", unread: true,
  }],
  unread_count: 1,
  needs_info_count: 0,
};

export const FEEDBACK_THREAD: FeedbackThreadOutcome = {
  ok: true,
  kind: "ok",
  message: "",
  number: 17,
  title: "画板打开失败",
  body: "启动后点不开最近画板",
  html_url: "https://gitea.test/kacha-feedback/issues/17",
  status: "promoted",
  status_label: "已转入研发",
  created_at: "2026-12-29T01:00:00Z",
  updated_at: "2026-12-30T07:50:00Z",
  comments: [{ id: 88, body: "已转入研发", author: "维护者", created_at: "2026-12-30T07:50:00Z", updated_at: "2026-12-30T07:50:00Z" }],
};

export const FEEDBACK_THREAD_FAILURE: FeedbackThreadOutcome = {
  ok: false, kind: "unreachable", message: "反馈回执暂时无法加载，请稍后重试", number: 17, title: "", body: "",
  html_url: "", status: "queued", status_label: "", created_at: "", updated_at: "", comments: [],
};

export const FEEDBACK_READ: FeedbackReadSpec = {
  number: 17, updated_at: "2026-12-30T07:50:00Z", status: "promoted", last_comment_id: 88,
};

export function markFeedbackListRead(list: FeedbackListOutcome, spec: FeedbackReadSpec): FeedbackListOutcome {
  const items = list.items.map((item) => item.number === spec.number ? { ...item, unread: false } : item);
  return { ...list, items, unread_count: items.filter((item) => item.unread).length, needs_info_count: items.filter((item) => item.unread && item.status === "needs_info").length };
}

export interface FeedbackPortHarness {
  port: ShellPort;
  lastSpec(): FeedbackSpec | undefined;
  failContributors(): void;
  setAuthReset(handler: () => Promise<void>): void;
  lastListForce(): boolean | undefined;
  lastMarkRead(): FeedbackReadSpec | undefined;
  setListOutcome(outcome: FeedbackListOutcome): void;
  setThreadOutcome(outcome: FeedbackThreadOutcome): void;
  setFeedbackEnabled(enabled: boolean): Promise<ShellPort>;
}

/** 真实端口与内存替身共用这一组断言：失败是返回值，不靠异常或 HTTP 状态分支。 */
export function feedbackPortContract(
  name: string,
  createHarness: (outcome: FeedbackOutcome, contributors?: string[]) => Promise<FeedbackPortHarness> | FeedbackPortHarness,
): void {
  describe(`${name} 的 Feedback.send 端口契约（#205）`, () => {
    it("成功与失败都返回 ok/kind/message/number/url 同形结局", async () => {
      for (const outcome of [FEEDBACK_SUCCESS, FEEDBACK_FAILURE, FEEDBACK_UNAUTHORIZED]) {
        const { port } = await createHarness(outcome);
        const got = await port.feedback.send(FEEDBACK_SPEC);
        expect(got).toEqual(outcome);
        expect(typeof got.ok).toBe("boolean");
        expect(typeof got.kind).toBe("string");
        expect(typeof got.message).toBe("string");
      }
    });

    it("send(spec) 把标题、分类、正文、环境、画板名与附件原样交下去", async () => {
      const harness = await createHarness(FEEDBACK_SUCCESS);
      await harness.port.feedback.send(FEEDBACK_SPEC);
      expect(harness.lastSpec()).toEqual(FEEDBACK_SPEC);
    });

    it("contributors() 成功时原样透传外部输入的实时贡献者名单", async () => {
      const input = [...FEEDBACK_CONTRIBUTORS];
      const expected = [...FEEDBACK_CONTRIBUTORS];
      const { port } = await createHarness(FEEDBACK_SUCCESS, input);
      const got = await port.feedback.contributors();
      expect(got).toEqual(expected);
      expect(got).not.toBe(input);
      got.push("调用方篡改");
      expect(input).toEqual(expected);
      expect(await port.feedback.contributors()).toEqual(expected);
    });

    it("contributors() 联网异常时静默兑现空数组", async () => {
      const harness = await createHarness(FEEDBACK_SUCCESS);
      harness.failContributors();
      await expect(harness.port.feedback.contributors()).resolves.toEqual([]);
    });

    it("authReset() 等待底层复位完成并在底层拒绝时原样透传失败", async () => {
      const harness = await createHarness(FEEDBACK_SUCCESS);
      let releaseReset!: () => void;
      let resetCalls = 0;
      harness.setAuthReset(() => {
        resetCalls += 1;
        return new Promise<void>((resolve) => { releaseReset = resolve; });
      });
      let settled = false;
      const resetPromise = harness.port.feedback.authReset();
      resetPromise.then(() => { settled = true; }, () => { settled = true; });
      expect(resetCalls).toBe(1);
      // 跨过真实事件循环宏任务以排空微任务链，证实底层仍待决时不会提前完成。
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(settled).toBe(false);
      releaseReset();
      await expect(resetPromise).resolves.toBeUndefined();
      expect(settled).toBe(true);

      let rejectReset!: (reason?: unknown) => void;
      const failure = new Error("reset failed");
      harness.setAuthReset(() => {
        resetCalls += 1;
        return new Promise<void>((_resolve, reject) => { rejectReset = reject; });
      });
      let failureSettled = false;
      const failingReset = harness.port.feedback.authReset();
      failingReset.then(() => { failureSettled = true; }, () => { failureSettled = true; });
      expect(resetCalls).toBe(2);
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      expect(failureSettled).toBe(false);
      rejectReset(failure);
      await expect(failingReset).rejects.toBe(failure);
      expect(failureSettled).toBe(true);
    });
  });

  describe(`${name} 的反馈回执端口契约`, () => {
    it("listMine 返回结构化回执并透传 force 强制刷新", async () => {
      const harness = await createHarness(FEEDBACK_SUCCESS);
      harness.setListOutcome(FEEDBACK_LIST);
      const got = await harness.port.feedback.listMine({ force: true });
      expect(got).toEqual(FEEDBACK_LIST);
      expect(harness.lastListForce()).toBe(true);
      expect(Array.isArray(got.items)).toBe(true);
      expect(got.unread_count).toBe(1);
    });

    it("thread 返回完整线程，降级时保持结构化失败而不抛异常", async () => {
      const harness = await createHarness(FEEDBACK_SUCCESS);
      harness.setThreadOutcome(FEEDBACK_THREAD);
      expect(await harness.port.feedback.thread(17)).toEqual(FEEDBACK_THREAD);
      harness.setThreadOutcome(FEEDBACK_THREAD_FAILURE);
      const failed = await harness.port.feedback.thread(17);
      expect(failed.ok).toBe(false);
      expect(failed.kind).toBe("unreachable");
      expect(failed.message).toBe("反馈回执暂时无法加载，请稍后重试");
      expect(failed.comments).toEqual([]);
    });

    it("markRead 持久化已读快照后列表未读数立即归零", async () => {
      const harness = await createHarness(FEEDBACK_SUCCESS);
      harness.setListOutcome(FEEDBACK_LIST);
      await harness.port.feedback.markRead(FEEDBACK_READ);
      expect(harness.lastMarkRead()).toEqual(FEEDBACK_READ);
      const got = await harness.port.feedback.listMine();
      expect(got.items.find((item) => item.number === 17)?.unread).toBe(false);
      expect(got.unread_count).toBe(0);
    });

    it("离线降级仍以返回值保留已有缓存条目", async () => {
      const harness = await createHarness(FEEDBACK_SUCCESS);
      harness.setListOutcome({ ...FEEDBACK_LIST, ok: false, kind: "unreachable", message: "反馈回执暂时无法加载，请稍后重试", from_cache: true, degraded: true });
      const got = await harness.port.feedback.listMine();
      expect(got.ok).toBe(false);
      expect(got.degraded).toBe(true);
      expect(got.items).toHaveLength(1);
    });

    it("反馈特性关闭时返回结构化不可用且不发起读取", async () => {
      const harness = await createHarness(FEEDBACK_SUCCESS);
      const port = await harness.setFeedbackEnabled(false);
      expect(port.features.feedback).toBe(false);
      const list = await port.feedback.listMine({ force: true });
      expect(list.ok).toBe(false);
      expect(list.kind).toBe("unavailable");
      expect(list.items).toEqual([]);
      const thread = await port.feedback.thread(17);
      expect(thread.ok).toBe(false);
      expect(thread.kind).toBe("unavailable");
      expect(harness.lastListForce()).toBeUndefined();
    });
  });
}
