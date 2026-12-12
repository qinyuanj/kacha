// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDesktopVideoPosterExtractor } from "./videoPoster";

const drawImageMock = vi.fn();
const encodeCanvasMock = vi.fn();

vi.mock("./imageCodec", () => ({
  canvasOf: (width: number, height: number) => ({
    canvas: { width, height },
    ctx: { drawImage: drawImageMock },
  }),
  encodeCanvas: (...args: unknown[]) => encodeCanvasMock(...args),
}));

const JPG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);

interface FakeVideoOptions {
  width?: number;
  height?: number;
  duration?: number;
  behavior: "loaded" | "error" | "hang";
  errorMessage?: string;
}

function stubVideoElement(opts: FakeVideoOptions) {
  const realCreate = document.createElement.bind(document);
  const pauseMock = vi.fn();
  const loadCalls: string[] = [];
  let currentSrc = "";

  const spy = vi.spyOn(document, "createElement").mockImplementation(((tagName: string) => {
    if (tagName !== "video") return realCreate(tagName);
    const el = realCreate("video");
    Object.defineProperties(el, {
      videoWidth: { value: opts.width ?? 1280, configurable: true },
      videoHeight: { value: opts.height ?? 720, configurable: true },
      duration: { value: opts.duration ?? 5.126, configurable: true },
      error: {
        value: opts.errorMessage ? { message: opts.errorMessage } : null,
        configurable: true,
      },
      src: {
        get: () => currentSrc,
        set: (v: string) => {
          currentSrc = v;
        },
        configurable: true,
      },
    });
    const origRemoveAttr = el.removeAttribute.bind(el);
    el.removeAttribute = (name: string) => {
      if (name === "src") currentSrc = "";
      origRemoveAttr(name);
    };
    el.pause = pauseMock;
    el.load = () => {
      loadCalls.push(currentSrc);
      if (!currentSrc) return;
      queueMicrotask(() => {
        if (opts.behavior === "loaded") el.dispatchEvent(new Event("loadeddata"));
        else if (opts.behavior === "error") el.dispatchEvent(new Event("error"));
      });
    };
    return el;
  }) as typeof document.createElement);

  return { spy, pauseMock, loadCalls };
}

afterEach(() => {
  vi.restoreAllMocks();
  drawImageMock.mockReset();
  encodeCanvasMock.mockReset();
});

describe("createDesktopVideoPosterExtractor", () => {
  it("首帧解码成功时返回 JPEG 字节、时长与分辨率，并在 finally 中清空 src 释放句柄", async () => {
    encodeCanvasMock.mockResolvedValue(JPG);
    const { pauseMock, loadCalls } = stubVideoElement({ width: 1280, height: 720, duration: 5.126, behavior: "loaded" });

    const extract = createDesktopVideoPosterExtractor("/data");
    const result = await extract({ absPath: "/data/tasks/t1/result.mp4", relPath: "tasks/t1/result.mp4" });

    expect(result).toEqual({
      posterBytes: JPG,
      durationSec: 5.13,
      resolution: "1280x720",
    });
    expect(drawImageMock).toHaveBeenCalledTimes(1);
    expect(encodeCanvasMock).toHaveBeenCalledWith({ width: 1280, height: 720 }, "jpeg", 0.85);
    expect(pauseMock).toHaveBeenCalledTimes(1);
    // 首次 load 带媒体 URL，finally 释放时再次 load 且 src 已清空
    expect(loadCalls).toHaveLength(2);
    expect(loadCalls[0]).toContain("tasks/t1/result.mp4");
    expect(loadCalls[1]).toBe("");
  });

  it("视频帧尺寸为 0x0 时降级返回空字节与失败原因", async () => {
    stubVideoElement({ width: 0, height: 0, duration: Number.NaN, behavior: "loaded" });

    const extract = createDesktopVideoPosterExtractor("/data");
    const result = await extract({ absPath: "/data/tasks/t2/result.mp4", relPath: "tasks/t2/result.mp4" });

    expect(result).toEqual({
      posterBytes: null,
      durationSec: null,
      resolution: null,
      reason: "视频帧尺寸无效",
    });
    expect(drawImageMock).not.toHaveBeenCalled();
  });

  it("视频解码触发 error 事件时优雅降级返回错误原因", async () => {
    stubVideoElement({ behavior: "error", errorMessage: "MEDIA_ERR_DECODE" });

    const extract = createDesktopVideoPosterExtractor("/data");
    const result = await extract({ absPath: "/data/tasks/t3/result.mp4", relPath: "tasks/t3/result.mp4" });

    expect(result).toEqual({ posterBytes: null, reason: "MEDIA_ERR_DECODE" });
  });

  it("首帧加载超时与取消（预取消 / 在途取消）均按降级路径返回并释放视频句柄", async () => {
    const { loadCalls: timeoutLoads } = stubVideoElement({ behavior: "hang" });
    const extractShort = createDesktopVideoPosterExtractor("/data", 15);
    const timedOut = await extractShort({ absPath: "/data/tasks/t4/result.mp4", relPath: "tasks/t4/result.mp4" });
    expect(timedOut).toEqual({ posterBytes: null, reason: "视频首帧加载超时" });
    expect(timeoutLoads.at(-1)).toBe("");

    vi.restoreAllMocks();
    stubVideoElement({ behavior: "hang" });
    const preAborted = new AbortController();
    preAborted.abort();
    const resPre = await extractShort({ absPath: "/data/tasks/t5/result.mp4", relPath: "tasks/t5/result.mp4", signal: preAborted.signal });
    expect(resPre).toEqual({ posterBytes: null, reason: "已取消封面提取" });

    vi.restoreAllMocks();
    stubVideoElement({ behavior: "hang" });
    const midAbort = new AbortController();
    const pending = createDesktopVideoPosterExtractor("/data", 5_000)({
      absPath: "/data/tasks/t6/result.mp4",
      relPath: "tasks/t6/result.mp4",
      signal: midAbort.signal,
    });
    midAbort.abort();
    expect(await pending).toEqual({ posterBytes: null, reason: "已取消封面提取" });
  });
});
