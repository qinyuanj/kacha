import { describe, expect, it } from "vitest";
import type { RemoteTaskRecord } from "../core/remoteTask";
import type { ResumeRequest, RunTarget } from "../core/runner";

import { planVideoResume } from "./appRunHooks";

const TEAM = { prefix: "lzxsvn", base_url: "https://team.example/v1", protocol: "openai-compatible" as const };
const OPENAI = { prefix: "openai", base_url: "https://api.openai.com/v1", protocol: "openai-compatible" as const };

function target(overrides: Partial<RunTarget> = {}): RunTarget {
  return {
    boardKey: "b1", boardFile: "a.ugcboard.json", table: {} as RunTarget["table"], userRoot: "/data",
    baseUrl: TEAM.base_url, apiKey: "",
    sources: [TEAM],
    sourceKeys: { lzxsvn: false },
    ...overrides,
  };
}

function request(remote: Partial<RemoteTaskRecord> = {}, hasLocalVideo = false): ResumeRequest {
  return {
    taskNodeId: "t1", taskId: "20261226T080000Z-aabbccdd",
    remote: {
      remote_task_id: "remote-1", submitted_at: "2026-12-26T08:00:00.000Z",
      request_shape: "happywan_openai_video", model: "happywan", source_prefix: "openai", base_url: OPENAI.base_url,
      ...remote,
    },
    ...(hasLocalVideo ? { hasLocalVideo: true } : {}),
  };
}

describe("重开画板时按每条 remote.json 冻结来源分类续查", () => {
  it("删掉最后有密钥的自带来源、全局无密钥时仍交运行器按原记录失败，而不是卡在待配密钥", () => {
    const byok = request();
    const plan = planVideoResume(target(), [byok], false);
    expect(plan.toResume).toEqual([byok]);
    expect(plan.waiting).toBe(0);
  });

  it("原来源地址已变更时即使缺密钥也交运行器明确失败", () => {
    const byok = request({ base_url: "https://old-video.example/v1" });
    expect(planVideoResume(target({ sources: [TEAM, OPENAI], sourceKeys: { lzxsvn: true, openai: false } }), [byok], false)).toEqual({ toResume: [byok], waiting: 0, deferred: 0 });
  });

  it("同址自带来源缺自己的密钥即使别的来源有密钥也等待；该来源配置后恢复续查", () => {
    const byok = request();
    const missing = target({ sources: [TEAM, OPENAI], sourceKeys: { lzxsvn: true, openai: false }, sourceCredentials: { lzxsvn: "rev-team", openai: "" } });
    expect(planVideoResume(missing, [byok], true)).toEqual({ toResume: [], waiting: 1, deferred: 0 });
    const configured = target({ sources: [TEAM, OPENAI], sourceKeys: { lzxsvn: true, openai: true }, sourceCredentials: { lzxsvn: "rev-team", openai: "rev-openai-1" } });
    expect(planVideoResume(configured, [byok], true)).toEqual({ toResume: [byok], waiting: 0, deferred: 0 });
  });

  it("同址来源已配置但凭据修订尚未取得时暂缓入队，修订恢复后原远端任务恢复续查", () => {
    const byok = request();
    const pendingRevision = target({
      sources: [TEAM, OPENAI],
      sourceKeys: { lzxsvn: true, openai: true },
      sourceCredentials: { lzxsvn: "rev-team", openai: "" },
    });
    expect(planVideoResume(pendingRevision, [byok], true)).toEqual({ toResume: [], waiting: 0, deferred: 1 });
    const recovered = { ...pendingRevision, sourceCredentials: { lzxsvn: "rev-team", openai: "rev-openai-1" } };
    expect(planVideoResume(recovered, [byok], true)).toEqual({ toResume: [byok], waiting: 0, deferred: 0 });
    // 已有本地成片无需联网，不被空修订暂缓。
    const localByok = request({}, true);
    expect(planVideoResume(pendingRevision, [localByok], true)).toEqual({ toResume: [localByok], waiting: 0, deferred: 0 });
  });

  it("遗留单来源沿用全局密钥等待；地址变更仍交运行器失败；本地成片始终直接恢复", () => {
    const legacy = target({ sources: undefined, sourceKeys: undefined, baseUrl: TEAM.base_url });
    const old = request({ source_prefix: undefined, base_url: TEAM.base_url });
    expect(planVideoResume(legacy, [old, request({ source_prefix: undefined, base_url: TEAM.base_url }, true)], false)).toEqual({ toResume: [request({ source_prefix: undefined, base_url: TEAM.base_url }, true)], waiting: 1, deferred: 0 });
    expect(planVideoResume(legacy, [old], true)).toEqual({ toResume: [old], waiting: 0, deferred: 0 });
    const moved = request({ source_prefix: undefined, base_url: "https://old-team.example/v1" });
    expect(planVideoResume(legacy, [moved], false)).toEqual({ toResume: [moved], waiting: 0, deferred: 0 });
    const localByok = request({ source_prefix: "deleted" }, true);
    expect(planVideoResume(target(), [localByok], false)).toEqual({ toResume: [localByok], waiting: 0, deferred: 0 });
  });

  it("导出的脱敏记录必须直接交运行器落失败，不能因本机同来源有密钥或全局无密钥而停在等待", () => {
    for (const [t, hasApiKey] of [
      [target({ sources: [TEAM, OPENAI], sourceKeys: { lzxsvn: true, openai: true } }), true],
      [target(), false],
    ] as const) {
      const exported = request({ base_url: undefined, base_url_redacted: true });
      expect(planVideoResume(t, [exported], hasApiKey)).toEqual({ toResume: [exported], waiting: 0, deferred: 0 });
    }
  });
});
