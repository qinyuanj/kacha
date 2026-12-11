import { base64ToBytes } from "../core/base64";
import type { FetchLike } from "../core/gateway";
import type { DownloadToFileLike, DownloadToFileRequest, DownloadToFileResult } from "../core/run";
import type { DesktopBridge, DesktopDownloadOutcome, DesktopDownloadRequest } from "./desktop";
import { localRun } from "./desktopStores";
import { PortError, type PortFailureKind } from "./port";

export interface GatewayPorts {
  readApiKey(): Promise<string | null>;
  writeApiKey(key: string): Promise<void>;
  deleteApiKey(): Promise<void>;
  fetch: FetchLike;
  downloadToFile: DownloadToFileLike;
}

const DOWNLOAD_KIND_BY_GO: Record<string, PortFailureKind> = {
  moving: "conflict",
  invalid: "invalid",
  alreadyExists: "alreadyExists",
  tooLarge: "tooLarge",
  cancelled: "cancelled",
  timeout: "timeout",
  network: "network",
  unauthenticated: "unauthenticated",
  forbidden: "forbidden",
  notFound: "notFound",
};

function downloadFailure(outcome: DesktopDownloadOutcome): PortError {
  return new PortError({
    kind: DOWNLOAD_KIND_BY_GO[outcome.kind] ?? "failed",
    code: outcome.kind || "failed",
    message: outcome.message || "下载视频失败",
    status: outcome.status ?? 0,
  });
}

function headerValue(headers: Record<string, string>, name: string): string | null {
  if (headers[name] !== undefined) return headers[name];
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === lower) return v;
  return null;
}

export function createGatewayPorts(bridge: DesktopBridge): GatewayPorts {
  const { gateway } = bridge;
  let nextDownloadSeq = 0;

  const fetch: FetchLike = async (url, init) => {
    const res = await localRun(() => gateway.request(url, init.method, init.headers, init.body ?? ""));
    return {
      status: res.status,
      headers: { get: (name: string) => headerValue(res.headers, name) },
      text: async () => res.body,
      arrayBuffer: async () =>
        (res.body_base64 ? base64ToBytes(res.body_base64) : new TextEncoder().encode(res.body)).buffer as ArrayBuffer,
    };
  };

  const downloadToFile: DownloadToFileLike = async (request: DownloadToFileRequest): Promise<DownloadToFileResult> => {
    if (request.signal?.aborted) {
      throw new PortError({ kind: "cancelled", code: "cancelled", message: "已取消下载", status: 0 });
    }
    const downloadId = `dl-${++nextDownloadSeq}`;
    const payload: DesktopDownloadRequest = {
      url: request.url,
      target_path: request.targetPath,
      ...(request.headers ? { headers: request.headers } : {}),
      ...(request.maxBytes !== undefined ? { max_bytes: request.maxBytes } : {}),
      download_id: downloadId,
    };
    const onAbort = () => {
      void Promise.resolve(gateway.cancelDownload(downloadId)).catch(() => undefined);
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });
    try {
      const outcome = await localRun(() => gateway.downloadToFile(payload));
      if (!outcome.ok) throw downloadFailure(outcome);
      return {
        bytes: outcome.bytes ?? 0,
        format: outcome.format ?? "",
        status: outcome.status ?? 200,
      };
    } finally {
      request.signal?.removeEventListener("abort", onAbort);
    }
  };

  return {
    readApiKey: () => localRun(() => gateway.readApiKey()),
    writeApiKey: (key) => localRun(() => gateway.writeApiKey(key)),
    deleteApiKey: () => localRun(() => gateway.deleteApiKey()),
    fetch,
    downloadToFile,
  };
}
