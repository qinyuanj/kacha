// 画板包导出规划、内容去重与规格构建（ADR 0013；从 core/boardPack.ts 迁入切片）。
import { copyTaskIds, serializeBoard, type Board, type BoardNode, type ReferenceNode, type ResultNode } from "../../core/board";
import { errorText } from "../../core/errors";
import { PortError } from "../../shell/port";
import { BOARDS_DIR_NAME, basename, resolveFromRoot, toRootRelative } from "../../core/paths";
import { taskDirOfRelPath, taskDirOfTaskId } from "../../core/taskDir";
import {
  IMPORTED_REFERENCES_DIR, PACK_FORMAT_VERSION, PACK_MANIFEST,
  type PackDuplicates, type PackEntryFact, type PackExportSpec, type PackManifest,
} from "../../core/boardPack";
import type { PackFs, PackIo } from "./ports";

export const PACK_CANCELLED = "已取消";
export const byPath = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export interface ExportPlan {
  board: Board;
  taskDirs: string[];
  files: { source: string; entry: string }[];
  missing: { nodeId: string; path: string }[];
}

export interface PackContents {
  duplicates: PackDuplicates;
  bytes: number;
  totalBytes: number;
}

export type Outcome<T> = { ok: true; value: T } | { ok: false; result: "cancelled" | "failed"; error: string };

export async function runCancellable<T>(io: PackIo, onStage: (stage: "progress") => void, run: () => Promise<T>): Promise<Outcome<T>> {
  await io.cancel(false);
  onStage("progress");
  try { return { ok: true, value: await run() }; }
  catch (e) {
    const error = errorText(e);
    const cancelled = error === PACK_CANCELLED || (e instanceof PortError && e.kind === "cancelled");
    return { ok: false, result: cancelled ? "cancelled" : "failed", error };
  }
}

const isAbsolute = (p: string) => /^[a-zA-Z]:[\\/]/.test(p) || p.startsWith("\\\\") || p.startsWith("/");
const extensionOf = (p: string) => { const n = basename(p); const dot = n.lastIndexOf("."); return dot > 0 ? n.slice(dot + 1).toLowerCase() : "png"; };
interface NodePlanResult { node: BoardNode; taskDirs: string[]; files: { source: string; entry: string }[]; missing: { nodeId: string; path: string }[] }

const normalizePoster = (node: ResultNode, userRoot: string): ResultNode => {
  if (!node.poster) return node;
  const posterRel = toRootRelative(userRoot, node.poster);
  return posterRel === node.poster ? node : { ...node, poster: posterRel };
};

async function planDirNode(node: ResultNode | ReferenceNode, rel: string, absPath: string, dir: string, userRoot: string, fs: PackFs): Promise<NodePlanResult> {
  const missing: NodePlanResult["missing"] = [];
  if (!(await fs.isFile(absPath).catch(() => false))) missing.push({ nodeId: node.id, path: node.path });
  if (node.type === "result") {
    for (const layer of node.record.layers ?? []) {
      const layerRel = `${dir}/${layer.file}`;
      if (!(await fs.isFile(resolveFromRoot(userRoot, layerRel)).catch(() => false))) missing.push({ nodeId: node.id, path: layerRel });
    }
  }
  const withPath = rel === node.path ? node : { ...node, path: rel };
  const mapped: BoardNode = withPath.type === "result" ? normalizePoster(withPath, userRoot) : withPath;
  return { node: mapped, taskDirs: [dir], files: [], missing };
}

async function planExternalNode(node: ResultNode | ReferenceNode, rel: string, absPath: string, userRoot: string, fs: PackFs): Promise<NodePlanResult> {
  const sha256 = await fs.sha256(absPath).catch(() => null);
  if (sha256 === null) return { node, taskDirs: [], files: [], missing: [{ nodeId: node.id, path: node.path }] };
  const entry = `${IMPORTED_REFERENCES_DIR}/${sha256}.${extensionOf(rel)}`;
  const mapped: BoardNode = node.type === "reference" ? { ...node, path: entry, sha256 } : normalizePoster({ ...node, path: entry }, userRoot);
  return { node: mapped, taskDirs: [], files: [{ source: absPath, entry }], missing: [] };
}

async function planNode(node: BoardNode, userRoot: string, fs: PackFs): Promise<NodePlanResult> {
  if (node.type !== "result" && node.type !== "reference") {
    const taskDirs = node.type === "task" ? copyTaskIds(node.last_submitted).map(taskDirOfTaskId).filter((d): d is string => d !== null) : [];
    return { node, taskDirs, files: [], missing: [] };
  }
  const rel = toRootRelative(userRoot, node.path);
  const absPath = resolveFromRoot(userRoot, rel);
  const dir = isAbsolute(rel) ? null : taskDirOfRelPath(rel);
  return dir ? planDirNode(node, rel, absPath, dir, userRoot, fs) : planExternalNode(node, rel, absPath, userRoot, fs);
}

export async function planExport(board: Board, userRoot: string, fs: PackFs): Promise<ExportPlan> {
  const taskDirs = new Set<string>(), files = new Map<string, string>(), seenEntries = new Set<string>();
  const missing: ExportPlan["missing"] = [], nodes: BoardNode[] = [];
  for (const node of board.nodes) {
    const planned = await planNode(node, userRoot, fs);
    planned.taskDirs.forEach((d) => taskDirs.add(d));
    for (const f of planned.files) if (!seenEntries.has(f.entry)) { seenEntries.add(f.entry); files.set(f.source, f.entry); }
    missing.push(...planned.missing);
    nodes.push(planned.node);
  }
  return { board: { ...board, nodes }, taskDirs: [...taskDirs].sort(), files: [...files].map(([source, entry]) => ({ source, entry })), missing };
}

const omittable = (entry: string) => {
  const parts = entry.split("/");
  return taskDirOfRelPath(entry) !== null || (parts.length === 2 && parts[0] === IMPORTED_REFERENCES_DIR);
};

export function planPackContents(facts: PackEntryFact[]): PackContents {
  const kept = new Map<string, string>(), duplicates: PackDuplicates = {};
  let bytes = 0, totalBytes = 0;
  for (const fact of [...facts].sort((a, b) => byPath(a.entry, b.entry))) {
    totalBytes += fact.size;
    const key = `${fact.sha256}:${fact.size}`, source = kept.get(key);
    if (source !== undefined && omittable(fact.entry)) { duplicates[fact.entry] = source; continue; }
    if (source === undefined && omittable(fact.entry)) kept.set(key, fact.entry);
    bytes += fact.size;
  }
  return { duplicates, bytes, totalBytes };
}

export const buildManifest = (appVersion: string, boards: string[], duplicates: PackDuplicates = {}): string =>
  JSON.stringify({ pack_format_version: PACK_FORMAT_VERSION, app_version: appVersion, boards, duplicates } satisfies PackManifest, null, 2) + "\n";

export const exportSources = (plan: ExportPlan): Pick<PackExportSpec, "task_dirs" | "files"> => ({ task_dirs: plan.taskDirs, files: plan.files });

export function buildExportSpec(appVersion: string, boardFileName: string, plan: ExportPlan, contents: PackContents): PackExportSpec {
  const entry = `${BOARDS_DIR_NAME}/${boardFileName}`;
  return {
    texts: [{ entry: PACK_MANIFEST, text: buildManifest(appVersion, [entry], contents.duplicates) }, { entry, text: serializeBoard(plan.board) }],
    ...exportSources(plan),
    omitted: Object.keys(contents.duplicates).sort(byPath),
  };
}
