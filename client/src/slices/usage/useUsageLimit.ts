// 兼容旧调用面的窄读取钩子：只读取 usage 切片上下文，不再接触整棵 ShellPort。
import { useEffect } from "react";
import { useOptionalUsageView } from "./context";
import type { UsageLimitNotice } from "./usageView";

export function useUsageLimit(enabled?: boolean): { notice: UsageLimitNotice | null; refresh(): void } {
  const usage = useOptionalUsageView();
  const controller = usage?.controller;
  useEffect(() => {
    if (enabled !== undefined) controller?.setEnabled(enabled);
  }, [controller, enabled]);
  return {
    notice: usage?.notice ?? null,
    refresh: () => { usage?.trigger.refresh(); },
  };
}
