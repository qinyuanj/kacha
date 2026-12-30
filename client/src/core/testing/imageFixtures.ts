// 测试用真实位图夹具（1x1 PNG / WebP / JPEG）与真实解析解码器，避免假头或固定 hasAlpha 替身掩盖缺陷。
import { inflateSync } from "node:zlib";
import type { DecodedImage, ImageCodec } from "../fitImage";
import { decodeVp8l } from "./vp8l";

const fromBase64 = (b64: string): Uint8Array => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));

/** 1x1 RGB PNG (255, 0, 0)，无透明通道。 */
export const PNG_1X1_OPAQUE = fromBase64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC");
/** 1x1 RGBA PNG (0, 255, 0, 128)，含半透明像素。 */
export const PNG_1X1_RGBA_ALPHA = fromBase64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg+M/QAAADggGA8sg/+gAAAABJRU5ErkJggg==");
/** 1x1 RGBA PNG (0, 255, 0, 255)，colorType=6 但实际像素完全不透明。 */
export const PNG_1X1_RGBA_OPAQUE = fromBase64("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNg+M/wHwAEAQH/cetH5QAAAABJRU5ErkJggg==");
/** 11x1 RGB PNG，宽高比 11:1（超出 Qwen-Image-3.5 的 10:1 上限）。 */
export const PNG_11X1_RATIO = fromBase64("iVBORw0KGgoAAAANSUhEUgAAAAsAAAABCAIAAACHVcMXAAAADklEQVR4nGP4z8CAHwEAxVwK9gaDNioAAAAASUVORK5CYII=");
/** 1x1 无损 VP8L RGBA WebP (255, 0, 0, 128)，含半透明像素。 */
export const WEBP_1X1_ALPHA = fromBase64("UklGRhwAAABXRUJQVlA4TA8AAAAvAAAAEAcQ/Y8CBiKi/wEA");
/** 1x1 无损 VP8L RGB WebP (255, 0, 0)，不含透明通道。 */
export const WEBP_1X1_OPAQUE = fromBase64("UklGRhwAAABXRUJQVlA4TA8AAAAvAAAAAAcQ/Y/+ByKi/wEA");
/** 受控夹具：VP8L 头 alpha_is_used=1，但实际像素是不透明红 (255, 0, 0, 255)。 */
export const WEBP_1X1_ALPHA_HINT_ONLY = fromBase64("UklGRhwAAABXRUJQVlA4TA8AAAAvAAAAEAcQ/Y/+ByKi/wEA");
/** 受控夹具：VP8L 头 alpha_is_used=0，但实际像素含半透明红 (255, 0, 0, 128)。 */
export const WEBP_1X1_ALPHA_HINT_CLEARED = fromBase64("UklGRhwAAABXRUJQVlA4TA8AAAAvAAAAAAcQ/Y8CBiKi/wEA");
/** 1x1 RGB JPEG (254, 0, 0)，无透明通道。 */
export const JPEG_1X1 = fromBase64(
  "/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAABAAEDASIAAhEBAxEB/8QAHwAAAQUBAQEBAQEAAAAAAAAAAAECAwQFBgcICQoL/8QAtRAAAgEDAwIEAwUFBAQAAAF9AQIDAAQRBRIhMUEGE1FhByJxFDKBkaEII0KxwRVS0fAkM2JyggkKFhcYGRolJicoKSo0NTY3ODk6Q0RFRkdISUpTVFVWV1hZWmNkZWZnaGlqc3R1dnd4eXqDhIWGh4iJipKTlJWWl5iZmqKjpKWmp6ipqrKztLW2t7i5usLDxMXGx8jJytLT1NXW19jZ2uHi4+Tl5ufo6erx8vP09fb3+Pn6/8QAHwEAAwEBAQEBAQEBAQAAAAAAAAECAwQFBgcICQoL/8QAtREAAgECBAQDBAcFBAQAAQJ3AAECAxEEBSExBhJBUQdhcRMiMoEIFEKRobHBCSMzUvAVYnLRChYkNOEl8RcYGRomJygpKjU2Nzg5OkNERUZHSElKU1RVVldYWVpjZGVmZ2hpanN0dXZ3eHl6goOEhYaHiImKkpOUlZaXmJmaoqOkpaanqKmqsrO0tba3uLm6wsPExcbHyMnK0tPU1dbX2Nna4uPk5ebn6Onq8vP09fb3+Pn6/9oADAMBAAIRAxEAPwDi6KKK+ZP3E//Z",
);

const ascii = (bytes: Uint8Array, offset: number, length: number): string =>
  String.fromCharCode(...bytes.slice(offset, offset + length));

function decodePng(bytes: Uint8Array): { width: number; height: number; hasAlpha: boolean } {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 8;
  let width = 0;
  let height = 0;
  let colorType = -1;
  let sawIend = false;
  const idats: Uint8Array[] = [];
  while (offset + 12 <= bytes.length) {
    const len = view.getUint32(offset);
    const type = ascii(bytes, offset + 4, 4);
    const dataStart = offset + 8;
    const dataEnd = dataStart + len;
    if (dataEnd + 4 > bytes.length) throw new Error("corrupt png chunk");
    if (type === "IHDR") {
      if (len < 13) throw new Error("corrupt png IHDR");
      width = view.getUint32(dataStart);
      height = view.getUint32(dataStart + 4);
      colorType = bytes[dataStart + 9];
    } else if (type === "IDAT") {
      idats.push(bytes.subarray(dataStart, dataEnd));
    } else if (type === "IEND") {
      sawIend = true;
      break;
    }
    offset = dataEnd + 4;
  }
  if (!sawIend || width <= 0 || height <= 0 || idats.length === 0) throw new Error("corrupt png structure");
  const compressed = Buffer.concat(idats);
  const raw = inflateSync(compressed);
  const bpp = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 4 ? 2 : 1;
  const stride = 1 + width * bpp;
  if (raw.length < stride * height) throw new Error("truncated png pixels");
  let hasAlpha = false;
  if (colorType === 6) {
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        if (raw[y * stride + 1 + x * 4 + 3] < 255) hasAlpha = true;
      }
    }
  }
  return { width, height, hasAlpha };
}

function decodeWebp(bytes: Uint8Array): { width: number; height: number; hasAlpha: boolean } {
  if (bytes.length < 25) throw new Error("truncated webp");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const riffSize = view.getUint32(4, true);
  if (ascii(bytes, 0, 4) !== "RIFF" || ascii(bytes, 8, 4) !== "WEBP" || riffSize + 8 !== bytes.length) {
    throw new Error("corrupt webp riff header");
  }
  const fourcc = ascii(bytes, 12, 4);
  const chunkSize = view.getUint32(16, true);
  if (fourcc !== "VP8L" || chunkSize < 6 || 20 + chunkSize > bytes.length) {
    throw new Error("corrupt webp payload");
  }
  const { width, height, argb } = decodeVp8l(bytes.subarray(20, 20 + chunkSize));
  if (width <= 0 || height <= 0 || argb.length !== width * height) throw new Error("corrupt vp8l pixels");
  // RFC 9649 §3.4：alpha_is_used 只是编码提示，透明度必须逐像素取真实 alpha 通道。
  let hasAlpha = false;
  for (let i = 0; i < argb.length; i++) {
    if (((argb[i]! >>> 24) & 0xff) < 255) {
      hasAlpha = true;
      break;
    }
  }
  return { width, height, hasAlpha };
}

function decodeJpeg(bytes: Uint8Array): { width: number; height: number; hasAlpha: boolean } {
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8 || bytes[bytes.length - 2] !== 0xff || bytes[bytes.length - 1] !== 0xd9) {
    throw new Error("corrupt jpeg framing");
  }
  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) throw new Error("corrupt jpeg marker");
    const marker = bytes[offset + 1];
    if (marker === 0xda || marker === 0xd9) break;
    const len = (bytes[offset + 2] << 8) | bytes[offset + 3];
    if (len < 2 || offset + 2 + len > bytes.length) throw new Error("corrupt jpeg segment");
    if (marker === 0xc0 || marker === 0xc2) {
      const height = (bytes[offset + 5] << 8) | bytes[offset + 6];
      const width = (bytes[offset + 7] << 8) | bytes[offset + 8];
      if (width > 0 && height > 0) return { width, height, hasAlpha: false };
    }
    offset += 2 + len;
  }
  throw new Error("missing jpeg sof");
}

function parseBitmap(bytes: Uint8Array): { width: number; height: number; hasAlpha: boolean } {
  if (bytes.length >= 8 && bytes[0] === 0x89 && bytes[1] === 0x50 && bytes[2] === 0x4e && bytes[3] === 0x47) return decodePng(bytes);
  if (bytes.length >= 12 && ascii(bytes, 0, 4) === "RIFF" && ascii(bytes, 8, 4) === "WEBP") return decodeWebp(bytes);
  if (bytes.length >= 2 && bytes[0] === 0xff && bytes[1] === 0xd8) return decodeJpeg(bytes);
  throw new Error("unsupported or corrupt bitmap");
}

/** 真实解析 PNG / WebP(VP8L 完整像素) / JPEG 头部与透明度的测试解码器，坏数据直接抛错。 */
export const realTestImageCodec: ImageCodec = {
  async decode(bytes: Uint8Array): Promise<DecodedImage> {
    const parsed = parseBitmap(bytes);
    return {
      width: parsed.width,
      height: parsed.height,
      hasAlpha: () => parsed.hasAlpha,
      encode: async () => bytes,
      close: () => undefined,
    };
  },
};
