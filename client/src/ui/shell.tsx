import { createContext, useContext, type Context, type ReactNode } from "react";
import type { ShellPort } from "../shell/port";

export function useRequiredContext<T>(context: Context<T | null>, message: string): T {
  const value = useContext(context);
  if (value === null) throw new Error(message);
  return value;
}

const ShellContext = createContext<ShellPort | null>(null);

export function ShellProvider({ port, children }: { port: ShellPort; children: ReactNode }) {
  return <ShellContext.Provider value={port}>{children}</ShellContext.Provider>;
}

export const useShell = (): ShellPort => useRequiredContext(ShellContext, "桌面壳端口尚未注入");

export const useOptionalShell = (): ShellPort | null => useContext(ShellContext);
