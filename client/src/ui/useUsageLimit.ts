import { useCallback, useEffect, useRef, useState } from "react";
import { useShell } from "./shell";
import { usageNoticeOf, type UsageLimitNotice } from "./usageView";

export type { UsageLimitNotice } from "./usageView";

const REFRESH_INTERVAL_MS = 10 * 60 * 1000;

export function useUsageLimit(enabled: boolean): { notice: UsageLimitNotice | null; refresh(): void } {
  const port = useShell();
  const [notice, setNotice] = useState<UsageLimitNotice | null>(null);
  const seq = useRef(0);
  const refresh = useCallback(() => {
    const mine = ++seq.current;
    port.usage.usage().then(
      (u) => {
        if (mine !== seq.current) return;
        setNotice(usageNoticeOf(u));
      },
      () => undefined,
    );
  }, []);
  useEffect(() => {
    if (!enabled) return;
    refresh();
    const timer = setInterval(refresh, REFRESH_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [enabled, refresh]);
  return { notice, refresh };
}
