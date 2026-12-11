import { base64ToBytes } from "../core/base64";
import type { FetchLike } from "../core/gateway";
import type { DesktopBridge } from "./desktop";
import { localRun } from "./desktopStores";

export interface GatewayPorts {
  readApiKey(): Promise<string | null>;
  writeApiKey(key: string): Promise<void>;
  deleteApiKey(): Promise<void>;
  fetch: FetchLike;
}

function headerValue(headers: Record<string, string>, name: string): string | null {
  if (headers[name] !== undefined) return headers[name];
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === lower) return v;
  return null;
}

export function createGatewayPorts(bridge: DesktopBridge): GatewayPorts {
  const { gateway } = bridge;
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
  return {
    readApiKey: () => localRun(() => gateway.readApiKey()),
    writeApiKey: (key) => localRun(() => gateway.writeApiKey(key)),
    deleteApiKey: () => localRun(() => gateway.deleteApiKey()),
    fetch,
  };
}
