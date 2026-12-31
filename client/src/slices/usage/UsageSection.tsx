import { useEffect } from "react";
import { formatBytes } from "../../core/formatBytes";
import { useUsageView } from "./context";
import type { Usage } from "./ports";
import { UsageLimitRow } from "./UsageLimitRow";
import { UsageRecycle } from "./UsageRecycle";
import { canClean, unreadableNotice, unreferencedSummary, usageBreakdown, usageByDate } from "./usageView";

function UsageSummary({ usage }: { usage: Usage }) {
  return (
    <>
      <div className="muted small form-hint">{usageBreakdown(usage)}</div>
      <div className="muted small form-hint" data-testid="usage-note">
        统计按文件大小累加，实际磁盘占用可能略小。
      </div>
      <div className="muted small form-hint" data-testid="usage-dates">
        {usageByDate(usage)}
      </div>
    </>
  );
}

function UnreferencedRow({ usage, busy, onClean }: { usage: Usage; busy: boolean; onClean(): void }) {
  const dirs = usage.unreferenced ?? [];
  return (
    <>
      <div className="form-row">
        <span className="form-row-label">未引用任务目录</span>
        <span className="form-row-hint" data-testid="usage-unreferenced-summary">
          {unreferencedSummary(dirs)}
        </span>
        <button onClick={onClean} disabled={!canClean(usage, busy)}>
          清理未引用任务目录…
        </button>
      </div>
      {usage.unreadable_board && (
        <div className="notice notice-warn" data-testid="usage-unreadable">
          {unreadableNotice(usage.unreadable_board)}
        </div>
      )}
      <div className="muted small form-hint">操作前请先备份数据根。</div>
    </>
  );
}

function CleanConfirm({ usage, busy, onConfirm, onCancel }: { usage: Usage; busy: boolean; onConfirm(): void; onCancel(): void }) {
  const dirs = usage.unreferenced ?? [];
  return (
    <div className="modal-backdrop">
      <div className="modal" role="dialog" aria-label="清理未引用任务目录">
        <div className="modal-head">
          <h2>清理未引用任务目录</h2>
        </div>
        <p className="muted small">以下 {dirs.length} 个任务目录没有任何画板引用，将移入回收区。被引用的结果不在清单里。</p>
        <ul className="usage-candidates">
          {dirs.map((d) => (
            <li key={d.dir}>
              <span className="mono">{d.dir}</span> — {formatBytes(d.bytes)}，最后修改 {new Date(d.last_write * 1000).toLocaleString()}
            </li>
          ))}
        </ul>
        <div className="modal-foot">
          <button onClick={onCancel} disabled={busy}>
            取消
          </button>
          <button className="primary" onClick={onConfirm} disabled={busy}>
            {busy ? "正在清理…" : "移入回收区"}
          </button>
        </div>
      </div>
    </div>
  );
}

export function UsageSection() {
  const usage = useUsageView();
  useEffect(() => {
    void usage.controller.refresh();
    void usage.controller.loadRecycle(true);
  }, [usage.controller]);
  const current = usage.usage;

  return (
    <div className="usage-section">
      <UsageTotal usage={current} />
      <UsageLimitRow />
      {current && (
        <>
          <UsageSummary usage={current} />
          <UnreferencedRow usage={current} busy={usage.cleanupBusy} onClean={usage.requestCleanup} />
          <UsageRecycle />
        </>
      )}
      {usage.cleanupNote && <div className="muted small form-hint">{usage.cleanupNote}</div>}
      {usage.error && <div className="form-error">{usage.error}</div>}
      {usage.cleanupConfirmOpen && current && (
        <CleanConfirm usage={current} busy={usage.cleanupBusy} onConfirm={() => void usage.confirmCleanup()} onCancel={usage.cancelCleanup} />
      )}
    </div>
  );
}

function UsageTotal({ usage }: { usage: Usage | null }) {
  return (
    <div className="form-row">
      <span className="form-row-label">用量</span>
      {usage ? (
        <span data-testid="usage-total" className="mono">
          {formatBytes(usage.total_bytes)}
          {usage.limit_bytes !== null && ` / 上限 ${formatBytes(usage.limit_bytes)}`}
        </span>
      ) : (
        <span className="muted small">正在统计…</span>
      )}
    </div>
  );
}
