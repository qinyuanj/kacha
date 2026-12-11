// 桌面壳启动：在 MyGo 窗口里创建并缓存桌面壳端口。
import { isMyGo } from "mygo-runtime";
import { createDesktopPort, type DesktopShell } from "./desktop";
import { mygoBridge } from "./desktopBridge";
import type { ShellPort } from "./port";

let current: DesktopShell | null = null;

export async function bootDesktop(): Promise<DesktopShell> {
  if (current) return current;
  if (!isMyGo()) throw new Error("请使用 MyGo 桌面客户端打开 Kacha");
  current = await createDesktopPort(mygoBridge());
  return current;
}

export async function selectShellPort(): Promise<ShellPort> {
  return (await bootDesktop()).port;
}
