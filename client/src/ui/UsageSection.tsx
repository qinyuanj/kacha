import { useCallback, useEffect, useState } from "react";
import type { Usage } from "../shell/port";
import { errorText } from "../core/errors";
import { useShell } from "./shell";
import { formatBytes } from "./boardText";
import { canClean, unreadableNotice, unreferencedSummary, usageBreakdown, usageByDate } from "./usageView";
import { cleanUnreferenced } from "./usageView";
import { UsageLimitRow } from "./UsageLimitRow";
import { UsageRecycle } from "./UsageRecycle";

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

function useUsageRead() {
  const port = useShell();
  const [usage, setUsage] = useState<Usage | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    setError(null);
    try {
      setUsage(await port.usage.usage());
    } catch (e) {
      setError(errorText(e));
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);
  return { port, usage, setUsage, error, setError, load };
}

export function UsageSection() {
  const { port, usage, error, setError, load } = useUsageRead();
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const [note, setNote] = useState<string | null>(null);

  const clean = async () => {
    setBusy(true);
    setError(null);
    const result = await cleanUnreferenced(port, usage);
    if (result.kind === "failed") {
      setError(result.error);
    } else {
      setNote(result.note);
      setConfirm(false);
      await load();
    }
    setBusy(false);
  };

  return (
    <div className="usage-section">
      <UsageTotal usage={usage} />
      <UsageLimitRow limitBytes={usage?.limit_bytes ?? null} onSaved={() => void load()} />
      {usage && (
        <>
          <UsageSummary usage={usage} />
          <UnreferencedRow usage={usage} busy={busy} onClean={() => setConfirm(true)} />
          <UsageRecycle onChanged={() => void load()} />
        </>
      )}
      {note && <div className="muted small form-hint">{note}</div>}
      {error && <div className="form-error">{error}</div>}
      {confirm && usage && <CleanConfirm usage={usage} busy={busy} onConfirm={() => void clean()} onCancel={() => setConfirm(false)} />}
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
