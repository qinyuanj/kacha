import { describe, expect, it, vi } from "vitest";
import type { DesktopLocalBridge } from "./desktop";
import { desktopMetaStore } from "./desktopStores";
import { PortError } from "./port";

function metaWith(read: () => Promise<string | null>) {
  const ok = { ok: true, kind: "", message: "", version: "" };
  const local = {
    readSettings: read,
    readUiState: read,
    readModelsCache: read,
    readCapabilityOverride: read,
    writeSettings: vi.fn(async () => ok),
    writeUiState: vi.fn(async () => ok),
    writeModelsCache: vi.fn(async () => ok),
  } as unknown as DesktopLocalBridge;
  return desktopMetaStore(local);
}

describe("desktopStores 的 readText：缺失与零字节必须区分", () => {
  it("已存在零字节文件原样返回空串，由设置解析判为损坏而不是缺失", async () => {
    const meta = metaWith(async () => "");
    expect(await meta.readSettings()).toBe("");
    expect(await meta.readUiState()).toBe("");
    expect(await meta.readModelsCache()).toBe("");
    expect(await meta.readCapabilityOverride()).toBe("");
  });

  it("缺失才映射为 null：read 直接返回 null，或抛出 missing: 文案 / PortError", async () => {
    const directNull = metaWith(async () => null);
    expect(await directNull.readSettings()).toBeNull();
    expect(await directNull.readUiState()).toBeNull();
    expect(await directNull.readModelsCache()).toBeNull();
    expect(await directNull.readCapabilityOverride()).toBeNull();
    const fromMessage = metaWith(async () => { throw new Error("missing: open settings.json: file not found"); });
    expect(await fromMessage.readSettings()).toBeNull();
    const fromPort = metaWith(async () => {
      throw new PortError({ kind: "missing", code: "missing", message: "缺少文件", status: 0 });
    });
    expect(await fromPort.readModelsCache()).toBeNull();
  });

  it("其它 I/O 错误继续抛出为 failed PortError，不冒充缺失或空文件", async () => {
    const meta = metaWith(async () => { throw new Error("permission denied"); });
    await expect(meta.readSettings()).rejects.toMatchObject({ kind: "failed", message: "permission denied" });
    await expect(meta.readUiState()).rejects.toMatchObject({ kind: "failed" });
    const denied = metaWith(async () => {
      throw new PortError({ kind: "failed", code: "local", message: "拒绝访问", status: 0 });
    });
    await expect(denied.readCapabilityOverride()).rejects.toMatchObject({ kind: "failed", message: "拒绝访问" });
  });

  it("非空文本原样返回，不裁剪不改写", async () => {
    const meta = metaWith(async () => "{}");
    expect(await meta.readUiState()).toBe("{}");
  });
});
