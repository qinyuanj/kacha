import { describe, expect, it, vi } from "vitest";
import { newBoard, type Board, type ResultNode, type ResultRecord } from "./board";
import {
  buildExportSpec, buildManifest, byPath, exportSources, IMPORTED_REFERENCES_DIR,
  PACK_CANCELLED, PACK_FORMAT_VERSION, PACK_MANIFEST, planExport, planPackContents, runCancellable,
} from "./boardPack";

const REC = (layers?: ResultRecord["layers"]): ResultRecord => ({
  model: "m", prompt: "hi", negative_prompt: "", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null },
  submitted_at: "2026-01-01T00:00:00Z", ...(layers ? { layers } : {}),
});
const resNode = (id: string, task_id: string, path: string, layers?: ResultRecord["layers"]): ResultNode => ({
  id, type: "result", pos: [0, 0], size: [200, 200], extra: {}, task_id, file: "result.png", path, layer_count: layers?.length ?? 0, record: REC(layers),
});

describe("boardPack 导出规划、去重与取消编排", () => {
  it("runCancellable 复位取消标记并区分成功/取消/失败", async () => {
    const cancel = vi.fn(async () => undefined);
    const onStage = vi.fn();
    expect(await runCancellable({ cancel }, onStage, async () => 42)).toEqual({ ok: true, value: 42 });
    expect(await runCancellable({ cancel }, onStage, async () => { throw new Error(PACK_CANCELLED); })).toEqual({ ok: false, result: "cancelled", error: PACK_CANCELLED });
    expect(await runCancellable({ cancel }, onStage, async () => { throw new Error("io"); })).toEqual({ ok: false, result: "failed", error: "io" });
    expect(cancel).toHaveBeenCalledWith(false);
    expect(onStage).toHaveBeenCalledWith("progress");
  });

  it("planExport 收集任务目录、图层、外部参考图并记录缺图", async () => {
    const taskId = "20260101T000000Z-aaaa1111";
    const taskDir = `2026-01-01/${taskId}`;
    const b: Board = {
      ...newBoard("测试"),
      nodes: [
        { id: "p1", type: "prompt", pos: [0, 0], size: [200, 100], extra: {}, text: "hi" },
        { id: "t1", type: "task", pos: [0, 0], size: [200, 200], extra: {}, model: "qwen-image-3.0-pro", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, image_ports: 0, layer_decomposition: false, transparent_background: false, last_submitted: { task_id: taskId, copy_task_ids: [taskId], model: "qwen-image-3.0-pro", size_spec: { tier: "1K", ratio: "1:1", width: null, height: null }, positive_prompt: "hi", negative_prompt: "", references: [], layer_decomposition: false, transparent_background: false } },
        resNode("res1", taskId, `/root/${taskDir}/result.png`, [{ file: "layer_01.png", z_index: 1, bounding_box: [0, 0, 1, 1] }]),
        resNode("resMissing", taskId, `${taskDir}/missing.png`),
        { id: "ref1", type: "reference", pos: [0, 0], size: [200, 200], extra: {}, path: "/ext/cat.JPG", sha256: "old", display_name: "cat.JPG" },
        { id: "refDup", type: "reference", pos: [0, 0], size: [200, 200], extra: {}, path: "/ext/cat2.jpg", sha256: "old", display_name: "cat2.jpg" },
        { id: "refNoExt", type: "reference", pos: [0, 0], size: [200, 200], extra: {}, path: "/ext/noext", sha256: "old", display_name: "noext" },
        { id: "refMissing", type: "reference", pos: [0, 0], size: [200, 200], extra: {}, path: "/ext/gone.png", sha256: "old", display_name: "gone.png" },
        resNode("resExt", "x", "/ext/out.png"),
      ],
    };
    const fs = {
      isFile: vi.fn(async (p: string) => p.endsWith("result.png")),
      sha256: vi.fn(async (p: string) => {
        if (p.includes("gone")) throw new Error("ENOENT");
        if (p.includes("cat")) return "sha-cat";
        if (p.includes("noext")) return "sha-noext";
        return "sha-out";
      }),
    };
    const plan = await planExport(b, "/root", fs);
    expect(plan.taskDirs).toEqual([taskDir]);
    expect(plan.files.map((f) => f.entry)).toEqual([
      `${IMPORTED_REFERENCES_DIR}/sha-cat.jpg`,
      `${IMPORTED_REFERENCES_DIR}/sha-noext.png`,
      `${IMPORTED_REFERENCES_DIR}/sha-out.png`,
    ]);
    expect(plan.missing.map((m) => m.nodeId)).toEqual(["res1", "resMissing", "refMissing"]);
    expect(exportSources(plan)).toEqual({ task_dirs: plan.taskDirs, files: plan.files });

    const contents = planPackContents([
      { entry: `${taskDir}/b.png`, size: 100, sha256: "s1" },
      { entry: `${taskDir}/a.png`, size: 100, sha256: "s1" },
      { entry: `${IMPORTED_REFERENCES_DIR}/c.png`, size: 100, sha256: "s1" },
      { entry: "manifest.json", size: 50, sha256: "s1" },
    ]);
    expect(contents.duplicates).toEqual({
      [`${taskDir}/b.png`]: `${taskDir}/a.png`,
      [`${IMPORTED_REFERENCES_DIR}/c.png`]: `${taskDir}/a.png`,
    });
    expect(contents.bytes).toBe(150);
    expect(contents.totalBytes).toBe(350);

    const spec = buildExportSpec("1.8.6", "a.ugcboard.json", plan, contents);
    expect(spec.texts[0].entry).toBe(PACK_MANIFEST);
    expect(JSON.parse(buildManifest("1.8.6", ["画板/a.ugcboard.json"], contents.duplicates)).pack_format_version).toBe(PACK_FORMAT_VERSION);
    expect(spec.omitted).toEqual(Object.keys(contents.duplicates).sort(byPath));
  });
});
