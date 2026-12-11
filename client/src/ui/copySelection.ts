// 复制分派与复制图片失败文案（ADR 0021 / #130）。
import type { Board } from "../core/board";
import { copyTarget } from "../core/pageInput";
import { basename } from "../core/paths";
import type { ImageCopyFailure } from "../shell/port";

export type CopyOutcome = { kind: "image"; path: string; format: string } | { kind: "nodes" } | { kind: "nothing" };

const IMAGE_REASON: Record<string, string | undefined> = {
  decode: "无法解码这张图片（可能是不支持的格式，如 HEIC）",
  unavailable: "系统剪贴板能力尚不可用",
  unsupported: "这张图的格式不受支持（如 HEIC、TIFF）",
  invalid: "这张图的内容无法识别",
  busy: "剪贴板正被其他程序占用，请稍后重试",
  failed: "写入系统剪贴板失败",
};

export function imageCopyFailureText(reason: ImageCopyFailure | string, detail?: string): string {
  const wrap = (msg: string) => `复制图片失败：${msg}；可改用该节点的「另存为…」`;
  if (detail) {
    if (reason === "unsupported") return wrap(`这张图的格式（${detail.toUpperCase()}）不受支持`);
    return wrap(`${IMAGE_REASON[reason] ?? String(reason)}（${detail}）`);
  }
  return wrap(IMAGE_REASON[reason] ?? String(reason));
}

export function imageFormatOf(path: string): string {
  const name = basename(path).toLowerCase();
  const dot = name.lastIndexOf(".");
  if (dot < 0 || dot === name.length - 1) return "";
  const ext = name.slice(dot + 1);
  return ext === "jpg" ? "jpeg" : ext;
}

export function copyOutcome(board: Board, selectedIds: readonly string[]): CopyOutcome {
  if (selectedIds.length === 0) return { kind: "nothing" };
  const target = copyTarget(board, selectedIds);
  if (target.mode !== "image") return { kind: "nodes" };
  return { kind: "image", path: target.node.path, format: imageFormatOf(target.node.path) };
}
