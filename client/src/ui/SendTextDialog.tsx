// 「查看发送文本」：只读展示单个任务当前会发给模型的内容，与二次确认同源（同一 ConfirmItem）。
import type { ConfirmItem } from "../core/submission";
import { CollapsiblePayloadPreview } from "./TaskSendDetails";
import { closeOnBackdrop, useModalFocus } from "./useModalFocus";

interface Props {
  item: ConfirmItem;
  onCopy: (text: string) => void;
  onClose: () => void;
}

export function SendTextDialog({ item, onCopy, onClose }: Props) {
  const modalProps = useModalFocus({ onClose });
  return (
    <div className="modal-backdrop" onMouseDown={(e) => closeOnBackdrop(e, onClose)}>
      <div {...modalProps} className="modal modal-wide" aria-label="查看发送文本">
        <div className="modal-head">
          <h2>查看发送文本（{item.modelName}）</h2>
        </div>
        <ItemProblems item={item} />
        <SendTextBody item={item} onCopy={onCopy} />
        <div className="modal-foot">
          <button onClick={() => onCopy(item.send?.text ?? "")} disabled={!item.send?.text}>
            复制
          </button>
          <button className="primary" onClick={onClose}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}

/** 标红原因与黄色提示；二次确认逐项复用。 */
export function ItemProblems({ item }: { item: ConfirmItem }) {
  return (
    <>
      {item.reasons.length > 0 && (
        <ul className="error-list">
          {item.reasons.map((reason) => (
            <li key={`${reason.kind}:${reason.text}`}>{reason.text}</li>
          ))}
        </ul>
      )}
      {item.warnings.length > 0 && (
        <ul className="warn-list">
          {item.warnings.map((warning) => (
            <li key={warning}>{warning}</li>
          ))}
        </ul>
      )}
    </>
  );
}

/** 发送计划的发送文本；负向走原生字段时另起一段（拼进文本的已在发送文本里）。底层载荷默认收在「调试详情」里。 */
export function SendTextBody({ item, onCopy }: { item: ConfirmItem; onCopy?: (text: string) => void }) {
  const { send } = item;
  if (!send) return <pre className="send-text"><span className="muted">模型不可用，无法生成发送文本</span></pre>;
  return (
    <>
      {item.paramsSummary && <div className="send-params-summary muted small">参数：{item.paramsSummary}</div>}
      <pre className="send-text">{send.text || <span className="muted">（无提示词）</span>}</pre>
      {send.nativeNegativePrompt && <pre className="send-text">负向：{send.nativeNegativePrompt}</pre>}
      <CollapsiblePayloadPreview preview={item.requestPreview} onCopy={onCopy} />
    </>
  );
}
