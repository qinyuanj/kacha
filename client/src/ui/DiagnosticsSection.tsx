import { useState } from "react";
import { useShell } from "./shell";
import { portFailureOf } from "../shell/port";

export function diagnosticsMessageOf(outcome: { kind: "saved"; bytes: number } | { kind: "cancelled" } | { kind: "failed"; message: string }): string {
  if (outcome.kind === "saved") return `诊断包已保存（${outcome.bytes} 字节）`;
  if (outcome.kind === "cancelled") return "已取消导出诊断包";
  return outcome.message;
}

export function DiagnosticsSection() {
  const port = useShell();
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const exportDiagnostics = async () => {
    setBusy(true);
    try {
      setMessage(diagnosticsMessageOf(await port.ui.exportDiagnostics()));
    } catch (e) {
      setMessage(portFailureOf(e).message || "导出诊断包失败");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="form-row">
        <span className="form-row-label">排障信息</span>
        <button onClick={() => void exportDiagnostics()} disabled={busy}>{busy ? "导出中…" : "导出诊断包"}</button>
        <span className="form-row-hint">只含版本、平台、运行状态与脱敏日志；不含密钥、鉴权头或画板内容。</span>
      </div>
      {message && <div className="muted small form-hint">{message}</div>}
    </>
  );
}
