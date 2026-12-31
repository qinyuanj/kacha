import { useEffect } from "react";
import { useDataRootView } from "./context";

function RootRow({ root, busy, onMove }: { root: string | null; busy: boolean; onMove(): void }) {
  return (
    <div className="form-row">
      <span className="form-row-label">数据位置</span>
      <button onClick={onMove} disabled={busy}>{busy ? "迁移中…" : "迁移到其他位置…"}</button>
      <span className="form-row-hint">{root ?? "读取中…"}</span>
    </div>
  );
}

/** 高级设置的数据根分区：自己读取切片上下文，不从工作台接收动作。 */
export function DataRootSection() {
  const view = useDataRootView();
  const { controller } = view;
  useEffect(() => { void controller.refresh(); }, [controller]);

  return (
    <>
      <RootRow root={view.root} busy={view.busy} onMove={() => { void view.move(); }} />
      <div className="muted small form-hint">
        现有画板、任务目录与设置会完整复制到新位置，确认无误后再切换；失败或取消时原数据不受影响。
      </div>
      {view.message !== null && <div className="muted small form-hint" data-testid="data-root-message">{view.message}</div>}
    </>
  );
}
