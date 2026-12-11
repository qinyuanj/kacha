import { describe, expect, it, vi } from "vitest";
import { createDesktopPort, type DesktopPackOutcome } from "./desktop";
import { makeBridge } from "./testing/portContracts";

const progress = (step = "merge", done = 5, total = 10) => ({ step, done, total, detail: "", bytes_done: done, bytes_total: total });
const EXPORT_SPEC = { texts: [], task_dirs: [], files: [], omitted: [] };
const opts = (file: File, extra: Partial<Parameters<Awaited<ReturnType<typeof createDesktopPort>>["port"]["pack"]["import"]>[1]> = {}) => ({
  file, onStage: vi.fn(), openBoard: vi.fn(async () => undefined), log: vi.fn(), ...extra,
});

describe("desktopPack 导入与导出", () => {
  it("选包、进度订阅、阶段回调、完成并打开画板", async () => {
    const bridge = makeBridge();
    vi.mocked(bridge.pack.pick).mockResolvedValueOnce("C:\\packs\\a.ugcpack").mockResolvedValueOnce("");
    vi.mocked(bridge.pack.start).mockResolvedValueOnce({ ok: true, kind: "", step: "extract", message: "" });
    vi.mocked(bridge.pack.snapshot)
      .mockResolvedValueOnce({ running: true, progress: progress("extract", 1, 10), outcome: null })
      .mockResolvedValueOnce({
        running: false,
        progress: progress("boards", 10, 10),
        outcome: { ok: true, kind: "", step: "boards", message: "", report: { outcomes: [], bytes: 10, boards: ["C:/data/画板/a.ugcboard.json"], imported: 1, skipped: 0, conflicts: [], missing: [], message: "ok" } },
      });

    const { port } = await createDesktopPort(bridge);
    const seen: { done: number; total: number }[] = [];
    const unsub = await port.ui.onPackProgress((p) => seen.push(p));
    const file = await port.media.pickPackFile();
    expect(file?.name).toBe("a.ugcpack");
    expect(await port.media.pickPackFile()).toBeNull();

    const phases: string[] = [];
    const opened: string[] = [];
    const res = await port.pack.import(file!, opts(file!, {
      onPhase: (p) => phases.push(p),
      openBoard: async (p) => { opened.push(p); },
    }));
    expect(res).toMatchObject({ kind: "done", written: ["a.ugcboard.json"], writeError: null });
    expect(phases).toEqual(["extract", "boards"]);
    expect(seen.length).toBe(2);
    unsub();

    // 未选中的 File 直接返回 failed
    const unpickedFile = new File([], "x.ugcpack");
    const unpicked = await port.pack.import(unpickedFile, opts(unpickedFile));
    expect(unpicked).toMatchObject({ kind: "failed" });
  });

  it("导入各种失败结局、缺报告、打开画板异常与取消", async () => {
    const cases: [DesktopPackOutcome, string][] = [
      [{ ok: false, kind: "corrupt", step: "", message: "bad zip" }, "corrupt"],
      [{ ok: false, kind: "newer", step: "", message: "v99" }, "newer"],
      [{ ok: false, kind: "cancelled", step: "", message: "" }, "cancelled"],
      [{ ok: false, kind: "slotsFull", step: "", message: "full" }, "slotsFull"],
      [{ ok: false, kind: "conflict", step: "", message: "clash" }, "commitFailed"],
      [{ ok: false, kind: "other", step: "", message: "err" }, "failed"],
    ];
    for (const [outcome, expected] of cases) {
      const bridge = makeBridge();
      vi.mocked(bridge.pack.pick).mockResolvedValueOnce("C:/a.ugcpack");
      vi.mocked(bridge.pack.start).mockResolvedValueOnce(outcome);
      const { port } = await createDesktopPort(bridge);
      const file = (await port.media.pickPackFile())!;
      expect((await port.pack.import(file, opts(file))).kind).toBe(expected);
    }

    const bridge = makeBridge();
    vi.mocked(bridge.pack.pick).mockResolvedValue("C:/a.ugcpack");
    const { port } = await createDesktopPort(bridge);
    // 缺 outcome / 缺 report / openBoard 抛错
    vi.mocked(bridge.pack.snapshot)
      .mockResolvedValueOnce({ running: false, progress: progress(), outcome: null })
      .mockResolvedValueOnce({ running: false, progress: progress(), outcome: { ok: true, kind: "", step: "", message: "", report: null } })
      .mockResolvedValueOnce({ running: false, progress: progress(), outcome: { ok: true, kind: "", step: "", message: "", report: { outcomes: [], bytes: 1, boards: ["C:/a.ugcboard.json"], imported: 1, skipped: 0, conflicts: [], missing: [], message: "" } } });
    for (const check of [
      async (f: File) => expect((await port.pack.import(f, opts(f))).kind).toBe("failed"),
      async (f: File) => expect((await port.pack.import(f, opts(f))).kind).toBe("failed"),
      async (f: File) => expect(await port.pack.import(f, opts(f, { openBoard: async () => { throw new Error("open err"); } }))).toMatchObject({ kind: "done", writeError: "open err" }),
    ]) {
      await check((await port.media.pickPackFile())!);
    }

    await port.pack.io.cancel(false);
    expect(bridge.pack.cancel).not.toHaveBeenCalled();
    await port.pack.io.cancel(true);
    expect(bridge.pack.cancel).toHaveBeenCalledTimes(1);
    expect(bridge.pack.cancelExport).toHaveBeenCalledTimes(1);
  });

  it("导出画板包：facts、轮询成功、取消与失败结局", async () => {
    const bridge = makeBridge();
    vi.mocked(bridge.pack.facts).mockResolvedValueOnce([{ entry: "a", size: 1, sha256: "s" }]);
    vi.mocked(bridge.pack.pickExport).mockResolvedValueOnce({ path: "C:/out.ugcpack", overwrite: true });
    vi.mocked(bridge.pack.exportSnapshot)
      .mockResolvedValueOnce({ running: true, progress: progress("zip", 1, 5), outcome: null })
      .mockResolvedValueOnce({ running: false, progress: progress("zip", 5, 5), outcome: { ok: true, kind: "", step: "", message: "", result: { task_dirs: 1, bytes: 99 } } });
    const { port } = await createDesktopPort(bridge);
    expect(await port.pack.facts({ task_dirs: [], files: [] })).toHaveLength(1);
    expect(await port.pack.exportPack("a.ugcpack", EXPORT_SPEC)).toEqual({ task_dirs: 1, bytes: 99, target: "C:/out.ugcpack" });

    // 选目标取消
    vi.mocked(bridge.pack.pickExport).mockResolvedValueOnce({ path: "", overwrite: false });
    await expect(port.pack.exportPack("a.ugcpack", EXPORT_SPEC)).rejects.toMatchObject({ kind: "cancelled" });
    // start 失败
    vi.mocked(bridge.pack.pickExport).mockResolvedValue({ path: "C:/out.ugcpack", overwrite: false });
    vi.mocked(bridge.pack.exportPack).mockResolvedValueOnce({ ok: false, kind: "busy", step: "", message: "busy" });
    await expect(port.pack.exportPack("a.ugcpack", EXPORT_SPEC)).rejects.toMatchObject({ kind: "conflict" });
    // 缺 outcome / 失败 / 缺 result
    vi.mocked(bridge.pack.exportSnapshot)
      .mockResolvedValueOnce({ running: false, progress: progress(), outcome: null })
      .mockResolvedValueOnce({ running: false, progress: progress(), outcome: { ok: false, kind: "other", step: "", message: "" } })
      .mockResolvedValueOnce({ running: false, progress: progress(), outcome: { ok: true, kind: "", step: "", message: "", result: null } });
    await expect(port.pack.exportPack("a.ugcpack", EXPORT_SPEC)).rejects.toMatchObject({ kind: "failed" });
    await expect(port.pack.exportPack("a.ugcpack", EXPORT_SPEC)).rejects.toMatchObject({ kind: "failed" });
    await expect(port.pack.exportPack("a.ugcpack", EXPORT_SPEC)).rejects.toMatchObject({ kind: "failed" });
  });
});
