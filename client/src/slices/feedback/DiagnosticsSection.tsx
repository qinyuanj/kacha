import { useState } from "react";
import { portFailureOf } from "../../shell/port";
import { useFeedbackView } from "./context";
import { diagnosticsMessageOf } from "./view";

/** 高级设置的排障诊断分区：只消费切片诊断窄端口，不经 UiStore 或整棵 ShellPort。 */
export function DiagnosticsSection() {
  const { diagnostics } = useFeedbackView();
  const [message, setMessage] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const exportDiagnostics = async () => {
    setBusy(true);
    try {
      setMessage(diagnosticsMessageOf(await diagnostics.exportDiagnostics()));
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
