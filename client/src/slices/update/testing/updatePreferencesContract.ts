// 更新切片 UpdatePreferencesPort 的唯一主契约：同一套断言驱动生产界面状态协调器与内存同形适配器。
import { describe, expect, it } from "vitest";
import type { UpdatePreferencesPort } from "../ports";

export interface UpdatePreferencesHarness {
  readonly port: UpdatePreferencesPort;
  /** 当前磁盘上的界面状态原文；写入失败时应保持原样。 */
  disk(): string | null;
  failRead(error: unknown): void;
  recoverRead(): void;
  failWrite(error: unknown): void;
  recoverWrite(): void;
  /** 模拟工作台/收藏等其他面在恢复可读后完成显式装载。 */
  recoverLoaded(): Promise<void>;
}

const INITIAL_UI_STATE = JSON.stringify({
  open_boards: ["/work/a.ugcboard.json"],
  active_board: "/work/a.ugcboard.json",
  last_seen_version: "1.9.13",
  favorite_models: ["lzxsvn/qwen-image-3.0-pro"],
  future_toggle: true,
  nested_pref: { density: "compact" },
});

function parsed(text: string | null): Record<string, unknown> {
  expect(text).not.toBeNull();
  return JSON.parse(text ?? "null") as Record<string, unknown>;
}

export function updatePreferencesContract(
  name: string,
  createHarness: (initialUiState: string | null) => UpdatePreferencesHarness | Promise<UpdatePreferencesHarness>,
): void {
  describe(`${name} 的 UpdatePreferencesPort 共享契约`, () => {
    it("读取、写入与 undefined 清理 last_seen_version，保留其他偏好字段", async () => {
      const h = await createHarness(INITIAL_UI_STATE);
      await expect(h.port.readLastSeenVersion()).resolves.toEqual({ lastSeenVersion: "1.9.13", readFailed: false });
      await expect(h.port.writeLastSeenVersion("1.9.18")).resolves.toBe("written");
      expect(parsed(h.disk())).toMatchObject({
        open_boards: ["/work/a.ugcboard.json"],
        active_board: "/work/a.ugcboard.json",
        last_seen_version: "1.9.18",
        favorite_models: ["lzxsvn/qwen-image-3.0-pro"],
        future_toggle: true,
        nested_pref: { density: "compact" },
      });
      await expect(h.port.readLastSeenVersion()).resolves.toEqual({ lastSeenVersion: "1.9.18", readFailed: false });
      await expect(h.port.writeLastSeenVersion(undefined)).resolves.toBe("written");
      expect(parsed(h.disk())).not.toHaveProperty("last_seen_version");
      expect(parsed(h.disk())).toMatchObject({
        open_boards: ["/work/a.ugcboard.json"],
        favorite_models: ["lzxsvn/qwen-image-3.0-pro"],
        future_toggle: true,
        nested_pref: { density: "compact" },
      });
      await expect(h.port.readLastSeenVersion()).resolves.toEqual({ readFailed: false });
    });

    it("初读失败期间读写不触碰磁盘，其他面恢复装载后读到原值并可写回", async () => {
      const h = await createHarness(INITIAL_UI_STATE);
      h.failRead(new Error("拒绝访问"));
      await expect(h.port.readLastSeenVersion()).resolves.toEqual({ readFailed: true });
      await expect(h.port.writeLastSeenVersion("2.0.0")).resolves.toBe("read_failed");
      expect(h.disk()).toBe(INITIAL_UI_STATE);
      h.recoverRead();
      await h.recoverLoaded();
      await expect(h.port.readLastSeenVersion()).resolves.toEqual({ lastSeenVersion: "1.9.13", readFailed: false });
      await expect(h.port.writeLastSeenVersion("2.0.0")).resolves.toBe("written");
      expect(parsed(h.disk())).toMatchObject({
        last_seen_version: "2.0.0",
        open_boards: ["/work/a.ugcboard.json"],
        future_toggle: true,
      });
    });

    it("写入失败向调用方报错且不更新磁盘，恢复后重试成功", async () => {
      const h = await createHarness(INITIAL_UI_STATE);
      await expect(h.port.readLastSeenVersion()).resolves.toEqual({ lastSeenVersion: "1.9.13", readFailed: false });
      h.failWrite(new Error("磁盘已满"));
      await expect(h.port.writeLastSeenVersion("2.0.0")).rejects.toThrow("磁盘已满");
      expect(h.disk()).toBe(INITIAL_UI_STATE);
      h.recoverWrite();
      await expect(h.port.writeLastSeenVersion("2.0.0")).resolves.toBe("written");
      expect(parsed(h.disk())).toMatchObject({ last_seen_version: "2.0.0" });
    });
  });
}
