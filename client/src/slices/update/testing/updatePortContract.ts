// 更新切片 UpdateShellPort 的唯一主契约：同一套断言驱动桌面生产适配器与内存同形适配器。
import { describe, expect, it } from "vitest";
import { emptySnapshot } from "../update";
import type { UpdateShellPort } from "../ports";
import type { UpdatePortHarness } from "./fakeUpdatePort";

type AggregateKey = "local" | "contributors";
type ExactAggregate = keyof UpdateShellPort extends AggregateKey
  ? AggregateKey extends keyof UpdateShellPort ? true : never
  : never;
const exactAggregate: ExactAggregate = true;
void exactAggregate;
type LocalKeys = keyof UpdateShellPort["local"];
const localKeys: Record<LocalKeys, true> = { enabled: true, status: true, check: true, install: true, openExternal: true };
void localKeys;

export function updatePortContract(name: string, createHarness: () => UpdatePortHarness | Promise<UpdatePortHarness>): void {
  describe(`${name} 的 UpdateShellPort 共享契约`, () => {
    it("启用时读取当前快照、检查与安装成功，手动下载只走显式外链入口", async () => {
      const h = await createHarness();
      expect(h.port.local.enabled).toBe(true);
      const initial = await h.port.local.status();
      expect(initial.phase).toBe("idle");
      const ready = { ...emptySnapshot(), phase: "ready" as const, version: "2.0.0", verified: true, installable: true };
      h.setSnapshot(ready);
      expect(await h.port.local.status()).toEqual(ready);
      await h.port.local.check();
      await h.port.local.install();
      h.port.local.openExternal("https://updates.example/v2");
      expect(h.openExternalLog()).toEqual(["https://updates.example/v2"]);
    });

    it("状态、检查、安装失败保留各自失败结局，不伪装成功", async () => {
      const h = await createHarness();
      h.queueStatus(new Error("读取更新状态失败"));
      await expect(h.port.local.status()).rejects.toThrow("读取更新状态失败");
      h.queueCheck(new Error("检查更新失败"));
      await expect(h.port.local.check()).rejects.toThrow("检查更新失败");
      h.queueInstall(new Error("替换失败"));
      await expect(h.port.local.install()).rejects.toThrow("替换失败");
      expect((await h.port.local.status()).phase).toBe("idle");
    });

    it("实时贡献者只读查询返回名单；底层失败静默回退空数组", async () => {
      const h = await createHarness();
      expect(await h.port.contributors.contributors()).toEqual([]);
      h.queueContributors(["甲画师", "乙画师"]);
      expect(await h.port.contributors.contributors()).toEqual(["甲画师", "乙画师"]);
      h.queueContributors(new Error("offline"));
      await expect(h.port.contributors.contributors()).resolves.toEqual([]);
    });
  });
}

export function disabledUpdatePortContract(name: string, createHarness: () => UpdatePortHarness | Promise<UpdatePortHarness>): void {
  describe(`${name} 的禁用更新契约`, () => {
    it("能力关闭时明确不可用，enabled 为 false 且三项本机操作全部拒绝", async () => {
      const h = await createHarness();
      expect(h.port.local.enabled).toBe(false);
      await expect(h.port.local.status()).rejects.toMatchObject({ kind: "unavailable" });
      await expect(h.port.local.check()).rejects.toMatchObject({ kind: "unavailable" });
      await expect(h.port.local.install()).rejects.toMatchObject({ kind: "unavailable" });
    });
  });
}
