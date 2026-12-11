// 系统剪贴板快照转换：Go 快照 → 页面 ClipboardContent。
import { base64ToBytes } from "../core/base64";
import type { ClipboardContent, ClipboardKind, ClipboardReason } from "../core/clipboardDispatch";
import type { DesktopClipboardSnapshot } from "./desktop";

const KIND_BY_GO: Record<string, ClipboardKind> = { mark: "mark", images: "images", text: "text", empty: "empty", unsupported: "unsupported", busy: "busy" };
const REASON_BY_GO: Record<string, ClipboardReason> = { files: "files", format: "format", tooLarge: "tooLarge", busy: "busy", changed: "changed", failed: "failed" };
const EXT_BY_MIME: Record<string, string> = { "image/jpeg": "jpg", "image/webp": "webp", "image/gif": "gif" };

export const extensionOf = (file: File): string => EXT_BY_MIME[file.type] ?? "png";

export const bytesToFile = (bytes: Uint8Array, name: string, type = "image/png"): File =>
  new File([bytes as unknown as BlobPart], name, { type });

export function clipboardContentOf(snapshot: DesktopClipboardSnapshot): ClipboardContent {
  const kind = KIND_BY_GO[snapshot.kind] ?? "unsupported";
  const reason = snapshot.reason ? (REASON_BY_GO[snapshot.reason] ?? "failed") : null;
  const images = (snapshot.images ?? []).map((text, i) => bytesToFile(base64ToBytes(text), `粘贴-${i + 1}.png`));
  return { kind, text: snapshot.text || null, images, reason, readFailureCount: reason === "files" ? 1 : 0 };
}
