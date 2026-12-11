// 真实桌面桥：经 mygo-runtime 直接按绑定名调用 Go 服务。
import { call } from "mygo-runtime";
import type {
  DesktopBridge, DesktopClipboardBridge, DesktopDataRootBridge, DesktopDiagnosticsBridge,
  DesktopDiagnosticsBundle, DesktopDiagnosticsOutcome, DesktopFeedbackBridge,
  DesktopGatewayBridge, DesktopInfo, DesktopLocalBridge, DesktopPackBridge, DesktopUpdateBridge, DesktopUsageBridge,
} from "./desktop";

const rpc = <T extends object>(service: string, overrides: Record<string, (...args: never[]) => unknown> = {}): T =>
  new Proxy({} as T, {
    get: (_t, prop: string) =>
      overrides[prop] ?? ((...args: unknown[]) => call(`${service}.${prop[0].toUpperCase()}${prop.slice(1)}`, ...args)),
  });

export function mygoBridge(): DesktopBridge {
  return {
    info: () => call("Shell.Info") as Promise<DesktopInfo>,
    setTheme: (choice) => call("Shell.SetTheme", choice) as Promise<void>,
    local: rpc<DesktopLocalBridge>("Local"),
    clipboard: rpc<DesktopClipboardBridge>("Clipboard"),
    pack: rpc<DesktopPackBridge>("Pack", {
      exportPack: ((t: string, spec: unknown, overwrite: boolean) => call("Pack.Export", t, spec, overwrite)) as never,
    }),
    gateway: rpc<DesktopGatewayBridge>("Gateway"),
    usage: rpc<DesktopUsageBridge>("Usage"),
    update: rpc<DesktopUpdateBridge>("Update"),
    diagnostics: {
      log: (kind, fields) => { void Promise.resolve(call("Diagnostics.Log", kind, fields)).catch(() => undefined); },
      export: () => call("Diagnostics.Export") as Promise<DesktopDiagnosticsOutcome>,
      pack: () => call("Diagnostics.Bundle") as Promise<DesktopDiagnosticsBundle>,
    } satisfies DesktopDiagnosticsBridge,
    feedback: rpc<DesktopFeedbackBridge>("Feedback"),
    dataRoot: rpc<DesktopDataRootBridge>("Storage"),
  };
}
