import { base64ToBytes } from "../core/base64";
import type { FetchLike } from "../core/gateway";
import type { DownloadToFileLike, DownloadToFileRequest, DownloadToFileResult } from "../core/run";
import type { ApplySourceSettingsRequest, ApplySourceSettingsResult } from "../core/settings";
import type { DesktopBridge, DesktopDownloadOutcome, DesktopDownloadRequest } from "./desktop";
import { localRun } from "./desktopStores";
import { PortError, type PortFailureKind } from "./port";

export interface GatewayPorts {
  hasApiKey(sourcePrefix: string): Promise<boolean>;
  writeApiKeyForSource(sourcePrefix: string, key: string): Promise<void>;
  deleteApiKeyForSource(sourcePrefix: string): Promise<void>;
  applySourceSettings(request: ApplySourceSettingsRequest): Promise<ApplySourceSettingsResult>;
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

  type SourceInit = Parameters<FetchLike>[1] & { source?: { prefix: string; baseUrl: string; draftApiKey?: string } };

  const fetch: FetchLike = async (url, init) => {
    const source = (init as SourceInit).source;
    // 有来源时只传来源标识与该次调用可选草稿；已保存密钥由 Go 读取，前端从未持有明文。
    const res = source
      ? await localRun(() => gateway.requestForSource(url, init.method, init.headers, init.body ?? "", source.prefix, source.draftApiKey ?? ""))
      : await localRun(() => gateway.request(url, init.method, init.headers, init.body ?? ""));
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
    const requestedSource = request as DownloadToFileRequest & { sourcePrefix?: string; source_prefix?: string };
    const sourcePrefix = requestedSource.sourcePrefix ?? requestedSource.source_prefix;
    const payload: DesktopDownloadRequest = {
      url: request.url,
      target_path: request.targetPath,
      ...(request.headers ? { headers: request.headers } : {}),
      ...(request.maxBytes !== undefined ? { max_bytes: request.maxBytes } : {}),
      ...(sourcePrefix ? { source_prefix: sourcePrefix } : {}),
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
    hasApiKey: (sourcePrefix) => localRun(() => gateway.hasApiKey(sourcePrefix)),
    writeApiKeyForSource: (sourcePrefix, key) => localRun(() => gateway.writeApiKeyForSource(sourcePrefix, key)),
    deleteApiKeyForSource: (sourcePrefix) => localRun(() => gateway.deleteApiKeyForSource(sourcePrefix)),
    applySourceSettings: (request) =>
      localRun(async () => {
        const res = await gateway.applySourceSettings({
          write_settings: request.writeSettings,
          settings_text: request.settingsText,
          changes: request.changes.map((c) => (c.action === "replace" ? { prefix: c.prefix, action: "replace", key: c.key } : { prefix: c.prefix, action: "delete" })),
          prefixes: [...request.prefixes],
        });
        return { settingsWritten: res.settings_written, configured: res.configured ?? {} };
      }),
    fetch,
    downloadToFile,
  };
}
