import { useEffect } from "react";
import { formatBytes } from "../../core/formatBytes";
import { useUsageView } from "./context";
import type { RecycleEntry } from "./ports";

function RecycleRow({ entry, busy, onRestore }: { entry: RecycleEntry; busy: boolean; onRestore(entry: RecycleEntry): void }) {
  return (
    <div className="form-row" key={entry.id} data-testid="recycle-entry">
      <span className="mono">{entry.dir}</span>
      <span className="muted small">{formatBytes(entry.bytes)}，清理于 {new Date(entry.cleaned_at * 1000).toLocaleString()}</span>
      <span className={entry.expired ? "form-error" : "muted small"}>{entry.expired ? "已期满" : "保留中"}</span>
      <button data-testid="recycle-restore" onClick={() => onRestore(entry)} disabled={entry.expired || busy}>恢复</button>
    </div>
  );
}

export function UsageRecycle() {
  const usage = useUsageView();
  useEffect(() => { void usage.controller.loadRecycle(); }, [usage.controller]);
  const hasExpired = usage.recycleEntries.some((e) => e.expired);
  return (
    <div className="usage-recycle" data-testid="usage-recycle">
      <div className="form-row">
        <span className="form-row-label">回收区</span>
        <span className="form-row-hint">清理内容保留 14 天；期内不提前删除，归档画板不按时间清理。</span>
        <button data-testid="recycle-purge" onClick={() => void usage.purgeExpired()} disabled={!hasExpired || usage.recycleBusy}>清理期满项</button>
      </div>
      {usage.recycleEntries.length === 0 && <div className="muted small form-hint" data-testid="recycle-empty">回收区为空</div>}
      {usage.recycleEntries.map((entry) => <RecycleRow key={entry.id} entry={entry} busy={usage.recycleBusy} onRestore={(e) => void usage.restore(e.id)} />)}
      {usage.recycleNote && <div className="form-error">{usage.recycleNote}</div>}
    </div>
  );
}
