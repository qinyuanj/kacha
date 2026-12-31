// 画板包切片 BoardPackPort 的唯一双端主契约：同一套断言驱动桌面适配器与内存同形适配器。
import { describe, expect, it } from "vitest";
import type { PackEntryFact } from "../../../core/boardPack";
import type { BoardPackPort, ImportOptions, ImportResult, PackSlots } from "../ports";

export type NonDoneImportResult = Exclude<ImportResult, { kind: "done" }>;
export interface BoardPackPortCalls {
  pick: number; slots: number; imports: number; facts: number; exports: number; cancel: number; log: number; message: number;
}
export interface BoardPackPortHarness {
  readonly port: BoardPackPort;
  readonly version: string;
  readonly userRoot: string;
  queuePickFile(name: string | null): void;
  queueSlots(slots: PackSlots | null): void;
  queueImportDone(summary: { imported: number; skipped: number; conflicts: string[]; message: string }, written: string[]): void;
  queueImportResult(result: NonDoneImportResult): void;
  queueImportMissingOutcome(): void;
  queueImportMissingReport(): void;
  queueFacts(facts: PackEntryFact[]): void;
  queueExportSuccess(result: { task_dirs: number; bytes: number; target: string }): void;
  queueExportPickCancelled(): void;
  queueExportStartFailure(kind: "busy" | "other", message: string): void;
  queueExportMissingOutcome(): void;
  queueExportFailed(message: string): void;
  queueExportMissingResult(): void;
  calls(): BoardPackPortCalls;
  logs(): readonly Record<string, unknown>[];
  messages(): readonly string[];
}

const EXPORT_SPEC = { texts: [], task_dirs: [], files: [], omitted: [] };
const options = (file: File, extra: Partial<ImportOptions> = {}): ImportOptions => ({
  file, onStage: () => undefined, openBoard: async () => undefined, log: () => undefined, ...extra,
});

export function boardPackPortContract(name: string, createHarness: () => BoardPackPortHarness | Promise<BoardPackPortHarness>): void {
  describe(`${name} 的 BoardPackPort 共享契约`, () => {
    it("暴露数据根与版本，选择画板包与读取画板位", async () => {
      const h = await createHarness();
      expect(h.port.userRoot).toBe(h.userRoot);
      expect(await h.port.version()).toBe(h.version);
      h.queuePickFile("a.ugcpack");
      expect((await h.port.pickFile())?.name).toBe("a.ugcpack");
      h.queuePickFile(null);
      expect(await h.port.pickFile()).toBeNull();
      h.queueSlots({ used: 2, total: 20 });
      expect(await h.port.listSlots()).toEqual({ used: 2, total: 20 });
      h.queueSlots(null);
      expect(await h.port.listSlots()).toBeNull();
    });

    it("导入成功：打开画板、回报阶段与进度，取消订阅后不再收到进度", async () => {
      const h = await createHarness();
      h.queuePickFile("a.ugcpack");
      const file = (await h.port.pickFile())!;
      h.queueImportDone({ imported: 1, skipped: 2, conflicts: ["c"], message: "ok" }, ["C:/data/画板/a.ugcboard.json"]);
      const seen: { done: number; total: number }[] = [];
      const unsub = h.port.onProgress((p) => seen.push(p));
      const phases: string[] = [];
      const opened: string[] = [];
      const result = await h.port.store.import(file, options(file, {
        onPhase: (p) => phases.push(p),
        openBoard: async (p) => { opened.push(p); },
      }));
      expect(result).toMatchObject({ kind: "done", summary: { imported: 1, skipped: 2, conflicts: ["c"], message: "ok" }, written: ["a.ugcboard.json"], writeError: null });
      expect(opened).toEqual(["C:/data/画板/a.ugcboard.json"]);
      expect(phases).toEqual(["extract", "boards"]);
      expect(seen.length).toBeGreaterThan(0);
      unsub();
      const before = seen.length;
      h.queueImportDone({ imported: 1, skipped: 0, conflicts: [], message: "ok" }, ["C:/data/画板/b.ugcboard.json"]);
      await h.port.store.import(file, options(file));
      expect(seen.length).toBe(before);
    });

    it("导入结局映射与未选中文件拒绝", async () => {
      const h = await createHarness();
      h.queuePickFile("a.ugcpack");
      const file = (await h.port.pickFile())!;
      const cases: [NonDoneImportResult, string][] = [
        [{ kind: "newer", message: "v9" }, "newer"],
        [{ kind: "corrupt", reason: "bad zip" }, "corrupt"],
        [{ kind: "cancelled" }, "cancelled"],
        [{ kind: "slotsFull", message: "full" }, "slotsFull"],
        [{ kind: "commitFailed", error: "clash" }, "commitFailed"],
        [{ kind: "failed", error: "err" }, "failed"],
      ];
      for (const [outcome, kind] of cases) {
        h.queueImportResult(outcome);
        const result = await h.port.store.import(file, options(file));
        expect(result.kind).toBe(kind);
        if (outcome.kind === "newer") expect(result).toMatchObject({ message: "v9" });
        if (outcome.kind === "corrupt") expect(result).toMatchObject({ reason: "bad zip" });
        if (outcome.kind === "slotsFull") expect(result).toMatchObject({ message: "full" });
        if (outcome.kind === "commitFailed") expect(result).toMatchObject({ error: "clash" });
        if (outcome.kind === "failed") expect(result).toMatchObject({ error: "err" });
      }
      h.queueImportMissingOutcome();
      expect((await h.port.store.import(file, options(file))).kind).toBe("failed");
      h.queueImportMissingReport();
      expect((await h.port.store.import(file, options(file))).kind).toBe("failed");
      const unpicked = new File([], "x.ugcpack");
      expect((await h.port.store.import(unpicked, options(unpicked))).kind).toBe("failed");
    });

    it("画板已导入但打开失败时保留 writeError，不丢掉已完成的导入", async () => {
      const h = await createHarness();
      h.queuePickFile("a.ugcpack");
      const file = (await h.port.pickFile())!;
      h.queueImportDone({ imported: 1, skipped: 0, conflicts: [], message: "ok" }, ["C:/data/画板/a.ugcboard.json"]);
      const result = await h.port.store.import(file, options(file, { openBoard: async () => { throw new Error("open err"); } }));
      expect(result).toMatchObject({ kind: "done", written: [], writeError: "open err" });
    });

    it("导出事实、成功目标、取消与失败结局", async () => {
      const h = await createHarness();
      h.queueFacts([{ entry: "a", size: 1, sha256: "s" }]);
      expect(await h.port.store.facts({ task_dirs: [], files: [] })).toEqual([{ entry: "a", size: 1, sha256: "s" }]);
      h.queueExportSuccess({ task_dirs: 1, bytes: 99, target: "C:/out.ugcpack" });
      const seen: { done: number; total: number }[] = [];
      const unsub = h.port.onProgress((p) => seen.push(p));
      expect(await h.port.store.exportPack("a.ugcpack", EXPORT_SPEC)).toEqual({ task_dirs: 1, bytes: 99, target: "C:/out.ugcpack" });
      expect(seen.length).toBeGreaterThan(0);
      unsub();
      await h.port.store.io.cancel(false);
      expect(h.calls().cancel).toBe(0);
      await h.port.store.io.cancel(true);
      expect(h.calls().cancel).toBe(1);
      h.queueExportPickCancelled();
      await expect(h.port.store.exportPack("a.ugcpack", EXPORT_SPEC)).rejects.toMatchObject({ kind: "cancelled" });
      h.queueExportStartFailure("busy", "busy");
      await expect(h.port.store.exportPack("a.ugcpack", EXPORT_SPEC)).rejects.toMatchObject({ kind: "conflict" });
      h.queueExportStartFailure("other", "boom");
      await expect(h.port.store.exportPack("a.ugcpack", EXPORT_SPEC)).rejects.toMatchObject({ kind: "failed" });
      h.queueExportMissingOutcome();
      await expect(h.port.store.exportPack("a.ugcpack", EXPORT_SPEC)).rejects.toMatchObject({ kind: "failed" });
      h.queueExportFailed("x");
      await expect(h.port.store.exportPack("a.ugcpack", EXPORT_SPEC)).rejects.toMatchObject({ kind: "failed" });
      h.queueExportMissingResult();
      await expect(h.port.store.exportPack("a.ugcpack", EXPORT_SPEC)).rejects.toMatchObject({ kind: "failed" });
    });

    it("诊断日志与阻塞提示走端口自身", async () => {
      const h = await createHarness();
      h.port.log({ action: "export", board_file: "a.ugcboard.json" });
      expect(h.logs()).toContainEqual({ action: "export", board_file: "a.ugcboard.json" });
      await h.port.message("无法导入画板包：更高版本");
      expect(h.messages()).toContain("无法导入画板包：更高版本");
    });
  });
}
