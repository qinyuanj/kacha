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

  it("planExport 与 planPackContents 完整处理视频任务目录、封面相对化、重定位外部视频与内容去重", async () => {
    const tid1 = "20261211T120000Z-vid00001";
    const tid2 = "20261211T120500Z-vid00002";
    const dir1 = `2026-12-11/${tid1}`;
    const dir2 = `2026-12-11/${tid2}`;
    const v1: ResultNode = {
      ...resNode("v1", tid1, `/root/${dir1}/result.mp4`),
      file: "result.mp4",
      media_type: "video",
      poster: `/root/${dir1}/poster.jpg`,
      video: { duration_sec: 5, resolution: "720P", has_poster: true },
    };
    const vRelocated: ResultNode = {
      ...resNode("v2", tid2, `/root/${IMPORTED_REFERENCES_DIR}/relocated.mp4`),
      file: "result.mp4",
      media_type: "video",
      poster: `/root/${dir2}/poster.jpg`,
    };
    const vMissing: ResultNode = {
      ...resNode("v3", tid2, `${dir2}/result.mp4`),
      file: "result.mp4",
      media_type: "video",
    };
    const b: Board = { ...newBoard("视频画板"), nodes: [v1, vRelocated, vMissing], edges: [] };
    const fs = {
      isFile: vi.fn(async (p: string) => p.endsWith(`${dir1}/result.mp4`)),
      sha256: vi.fn(async () => "sha-reloc-mp4"),
    };
    const plan = await planExport(b, "/root", fs);
    expect(plan.taskDirs).toEqual([dir1, dir2]);
    expect(plan.files).toEqual([{ source: `/root/${IMPORTED_REFERENCES_DIR}/relocated.mp4`, entry: `${IMPORTED_REFERENCES_DIR}/sha-reloc-mp4.mp4` }]);
    expect(plan.missing).toEqual([{ nodeId: "v3", path: `${dir2}/result.mp4` }]);
    const exportedV1 = plan.board.nodes.find((n) => n.id === "v1") as ResultNode;
    expect(exportedV1.path).toBe(`${dir1}/result.mp4`);
    expect(exportedV1.poster).toBe(`${dir1}/poster.jpg`);
    const exportedV2 = plan.board.nodes.find((n) => n.id === "v2") as ResultNode;
    expect(exportedV2.path).toBe(`${IMPORTED_REFERENCES_DIR}/sha-reloc-mp4.mp4`);
    expect(exportedV2.poster).toBe(`${dir2}/poster.jpg`);

    // 相同视频成片与相同参考图按内容去重只存一份
    const contents = planPackContents([
      { entry: `${dir1}/result.mp4`, size: 5000, sha256: "vid-sha" },
      { entry: `${dir2}/result.mp4`, size: 5000, sha256: "vid-sha" },
      { entry: `${dir1}/reference-1.png`, size: 800, sha256: "ref-sha" },
      { entry: `${IMPORTED_REFERENCES_DIR}/ref.png`, size: 800, sha256: "ref-sha" },
    ]);
    expect(contents.duplicates).toEqual({
      [`${dir2}/result.mp4`]: `${dir1}/result.mp4`,
      [`${IMPORTED_REFERENCES_DIR}/ref.png`]: `${dir1}/reference-1.png`,
    });
    expect(contents.bytes).toBe(5800);
    expect(contents.totalBytes).toBe(11600);
  });
});
