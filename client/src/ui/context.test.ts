// @vitest-environment jsdom
// 图片信息缓存与读取（#137）：读过就缓存，读不到不缓存。
import { act, createElement } from "react";
import { createRoot, type Root as ReactRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cachedReadFs, useImageInfo, useMissingImages } from "./context";
import { createFakePort } from "../shell/testing/fakePort";
import type { ImageInfo } from "../shell/port";
import { ShellProvider } from "./shell";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

describe("读一张图的信息", () => {
  let container: HTMLDivElement;
  let dom: ReactRoot;

  beforeEach(() => {
    container = document.createElement("div");
    document.body.append(container);
    dom = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => dom.unmount());
    container.remove();
  });

  it("没有路径：没有信息", async () => {
    const port = createFakePort();
    let seen: unknown = "unset";
    const Probe = () => {
      seen = useImageInfo(null);
      return null;
    };
    await act(async () => dom.render(createElement(ShellProvider, { port, children: createElement(Probe) })));
    expect(seen).toBeUndefined();
  });

  it("有路径：读到信息", async () => {
    const port = createFakePort({ files: { "/a.png": new Uint8Array([137, 80, 78, 71]) } });
    let seen: unknown = "unset";
    const Probe = () => {
      seen = useImageInfo("/a.png");
      return null;
    };
    await act(async () => dom.render(createElement(ShellProvider, { port, children: createElement(Probe) })));
    await act(async () => undefined);
    expect(seen).toMatchObject({ sha256: "sha-/a.png", bytes: 10, width: 64, height: 48, format: "png", has_alpha: false });
    expect(port.calls.inspectImage).toContain("/a.png");
  });

  it("useMissingImages 直接从 imageInfos 派生：未读完为空，null 标缺图，有信息不标缺图", async () => {
    const images = [
      { key: "n-loading", absPath: "/loading.png" },
      { key: "n-missing", absPath: "/missing.png" },
      { key: "n-ok", absPath: "/ok.png" },
    ];
    const infos = new Map<string, ImageInfo | null>([
      ["/missing.png", null],
      ["/ok.png", { sha256: "s", bytes: 1, width: 8, height: 8, format: "png", has_alpha: false }],
    ]);
    let missing = new Set<string>();
    const Probe = () => {
      missing = new Set(useMissingImages(images, infos));
      return null;
    };
    await act(async () => dom.render(createElement(Probe)));
    expect([...missing]).toEqual(["n-missing"]);
  });

  it("cachedReadFs 命中缓存不重读，失败清除允许重试，超过容量上限淘汰最旧项", async () => {
    const cache = new Map<string, Promise<Uint8Array>>();
    let failOnce = true;
    const readFile = vi.fn(async (path: string) => {
      if (path === "/err" && failOnce) {
        failOnce = false;
        throw new Error("network");
      }
      return new TextEncoder().encode(path);
    });
    const fs = cachedReadFs({ readFile }, cache, 2);

    await expect(fs.readFile("/err")).rejects.toThrow("network");
    await expect(fs.readFile("/err")).resolves.toEqual(new TextEncoder().encode("/err"));
    await fs.readFile("/err");
    expect(readFile).toHaveBeenCalledTimes(2);

    await fs.readFile("/second");
    await fs.readFile("/third");
    // 容量为 2：写入 /third 后最早的 /err 被淘汰，再读 /err 会重新走端口。
    await fs.readFile("/err");
    expect(readFile).toHaveBeenCalledTimes(5);
  });
});
