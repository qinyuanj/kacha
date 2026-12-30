import { base64ToBytes } from "../core/base64";
import type { FetchLike } from "../core/gateway";
import type { DownloadToFileLike, DownloadToFileRequest, DownloadToFileResult } from "../core/run";
import type { ApplySourceSettingsRequest, ApplySourceSettingsResult } from "../core/settings";
import type { DesktopBridge, DesktopDownloadOutcome, DesktopDownloadRequest, DesktopGatewayResponse, DesktopSourceSettingsRequest, DesktopSourceSettingsResult } from "./desktop";
import { localRun } from "./desktopStores";
import { PortError, type PortFailureKind } from "./port";

export interface GatewayPorts {
  hasApiKey(sourcePrefix: string): Promise<boolean>;
  credentialRevision(sourcePrefix: string): Promise<string>;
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

export function headerValue(headers: Record<string, string>, name: string): string | null {
  if (headers[name] !== undefined) return headers[name];
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === lower) return v;
  return null;
}

type GatewayBridge = DesktopBridge["gateway"];
type FetchInit = Parameters<FetchLike>[1];

async function requestSource(gateway: GatewayBridge, url: string, init: FetchInit): Promise<DesktopGatewayResponse> {
  const source = init.source;
  const body = init.body ?? "";
  if (!source) return localRun(() => gateway.request(url, init.method, init.headers, body));
  if (source.draftApiKey) return localRun(() => gateway.requestForSource(url, init.method, init.headers, body, source.prefix, source.draftApiKey ?? ""));
  if (source.expectedBaseUrl !== undefined) {
    return localRun(() =>
      gateway.requestForFrozenSource(
        url, init.method, init.headers, body, source.prefix,
        source.expectedBaseUrl ?? "", source.expectedCredentialRevision ?? "",
      ),
    );
  }
  return localRun(() => gateway.requestForSource(url, init.method, init.headers, body, source.prefix, ""));
}

function fetchResponseOf(res: DesktopGatewayResponse) {
  return {
    status: res.status,
    headers: { get: (name: string) => headerValue(res.headers, name) },
    text: async () => res.body,
    arrayBuffer: async () =>
      (res.body_base64 ? base64ToBytes(res.body_base64) : new TextEncoder().encode(res.body)).buffer as ArrayBuffer,
  };
}

async function fetchThroughGateway(gateway: GatewayBridge, url: string, init: FetchInit) {
  // 有来源时只传来源标识与该次调用可选草稿；已保存密钥由 Go 读取，前端从未持有明文。
  return fetchResponseOf(await requestSource(gateway, url, init));
}

function downloadPayload(request: DownloadToFileRequest, downloadId: string): DesktopDownloadRequest {
  const requestedSource = request as DownloadToFileRequest & { sourcePrefix?: string; source_prefix?: string };
  const sourcePrefix = requestedSource.sourcePrefix ?? requestedSource.source_prefix;
  const payload: DesktopDownloadRequest = { url: request.url, target_path: request.targetPath, download_id: downloadId };
  if (request.headers) payload.headers = request.headers;
  if (request.maxBytes !== undefined) payload.max_bytes = request.maxBytes;
  if (sourcePrefix) payload.source_prefix = sourcePrefix;
  if (request.expectedBaseUrl) payload.expected_base_url = request.expectedBaseUrl;
  if (request.expectedCredentialRevision) payload.expected_credential_revision = request.expectedCredentialRevision;
  return payload;
}

function downloadResultOf(outcome: DesktopDownloadOutcome): DownloadToFileResult {
  if (!outcome.ok) throw downloadFailure(outcome);
  return {
    bytes: outcome.bytes ?? 0,
    format: outcome.format ?? "",
    status: outcome.status ?? 200,
  };
}

async function downloadThroughGateway(gateway: GatewayBridge, request: DownloadToFileRequest, nextId: () => string): Promise<DownloadToFileResult> {
  if (request.signal?.aborted) {
    throw new PortError({ kind: "cancelled", code: "cancelled", message: "已取消下载", status: 0 });
  }
  const downloadId = nextId();
  const onAbort = () => {
    void Promise.resolve(gateway.cancelDownload(downloadId)).catch(() => undefined);
  };
  request.signal?.addEventListener("abort", onAbort, { once: true });
  try {
    const outcome = await localRun(() => gateway.downloadToFile(downloadPayload(request, downloadId)));
    return downloadResultOf(outcome);
  } finally {
    request.signal?.removeEventListener("abort", onAbort);
  }
}

function sourceSettingsRequest(request: ApplySourceSettingsRequest): DesktopSourceSettingsRequest {
  return {
    write_settings: request.writeSettings,
    settings_text: request.settingsText,
    changes: request.changes.map((c) => (c.action === "replace" ? { prefix: c.prefix, action: "replace", key: c.key } : { prefix: c.prefix, action: "delete" })),
    prefixes: [...request.prefixes],
  };
}

function sourceSettingsResult(result: DesktopSourceSettingsResult): ApplySourceSettingsResult {
  return {
    settingsWritten: result.settings_written,
    configured: result.configured ?? {},
    ...(result.revisions !== undefined ? { revisions: result.revisions } : {}),
  };
}

async function applySourceSettingsThroughGateway(gateway: GatewayBridge, request: ApplySourceSettingsRequest): Promise<ApplySourceSettingsResult> {
  const res = await localRun(() => gateway.applySourceSettings(sourceSettingsRequest(request)));
  return sourceSettingsResult(res);
}

export function createGatewayPorts(bridge: DesktopBridge): GatewayPorts {
  const { gateway } = bridge;
  let nextDownloadSeq = 0;
  return {
    hasApiKey: (sourcePrefix) => localRun(() => gateway.hasApiKey(sourcePrefix)),
    credentialRevision: (sourcePrefix) => localRun(() => gateway.sourceCredentialRevision(sourcePrefix)),
    writeApiKeyForSource: (sourcePrefix, key) => localRun(() => gateway.writeApiKeyForSource(sourcePrefix, key)),
    deleteApiKeyForSource: (sourcePrefix) => localRun(() => gateway.deleteApiKeyForSource(sourcePrefix)),
    applySourceSettings: (request) => applySourceSettingsThroughGateway(gateway, request),
    fetch: (url, init) => fetchThroughGateway(gateway, url, init),
    downloadToFile: (request) => downloadThroughGateway(gateway, request, () => `dl-${++nextDownloadSeq}`),
  };
}
