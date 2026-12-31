// .ugcpack（ADR 0013）跨模块共享的最小包结构常量与纯值类型。
// 导入导出规划、进度视图与编排逻辑统一属于 slices/boardPack。
export const PACK_FORMAT_VERSION = 2;
export const PACK_EXTENSION = ".ugcpack";
export const PACK_MANIFEST = "manifest.json";
export const IMPORTED_REFERENCES_DIR = "导入参考图";

export type PackDuplicates = Record<string, string>;

export interface PackEntryFact {
  entry: string;
  size: number;
  sha256: string;
}

export interface PackExportSpec {
  texts: { entry: string; text: string }[];
  task_dirs: string[];
  files: { source: string; entry: string }[];
  omitted: string[];
}

export interface PackManifest {
  pack_format_version: number;
  app_version: string;
  boards: string[];
  duplicates: PackDuplicates;
}
