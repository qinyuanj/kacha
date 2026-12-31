// 画板包（ADR 0013）的模态：导出前确认（含完整提示词、预估大小、缺图清单）、可取消的进度、导入后的冲突清单。
// 画板包切片自管弹窗；这里只接收控制器视图中的状态与进度并渲染。
import { useState } from "react";
import { closeOnBackdrop, useModalFocus } from "../../ui/useModalFocus";
import type { PackProgress } from "./ports";
import { dismissible, estimateText, exportButtonLabel, exportSummary, progressMax, progressText, type PackDialogState } from "./view";

export interface BoardPackDialogProps {
  state: PackDialogState;
  progress: PackProgress;
  onExport: () => void;
  onCancelProgress: () => void;
  onClose: () => void;
}

/** 进度阶段：读取切片订阅的本机存储进度回报，可取消。 */
function Progress({ title, detail, progress: value, onCancel }: { title: string; detail?: string; progress: PackProgress; onCancel: () => void }) {
  const [cancelling, setCancelling] = useState(false);
  return (
    <>
      <div className="modal-head">
        <h2>{title}</h2>
      </div>
      {detail && <div className="muted small pack-phase">{detail}</div>}
      <progress className="pack-progress" value={value.done} max={progressMax(value)} />
      <div className="muted small">{progressText(value)}</div>
      <div className="modal-foot">
        <button
          disabled={cancelling}
          onClick={() => {
            setCancelling(true);
            onCancel();
          }}
        >
          {cancelling ? "正在取消…" : "取消"}
        </button>
      </div>
    </>
  );
}

/** 导出前确认：打包内容、预估大小、缺图清单。 */
function ConfirmExport({ state, onExport, onClose }: { state: Extract<PackDialogState, { stage: "confirmExport" }>; onExport: () => void; onClose: () => void }) {
  return (
    <>
      <div className="modal-head">
        <h2>导出画板包：{state.boardFile}</h2>
      </div>
      <div>{exportSummary(state.plan.taskDirs.length, state.plan.files.length)}</div>
      <div className="pack-estimate">{estimateText(state.contents.bytes, state.contents.totalBytes)}</div>
      <div className="badge-warn pack-warning">包含完整提示词与任务记录，不脱敏；请只发给可信的人。</div>
      {state.plan.missing.length > 0 && (
        <>
          <div>
            以下 {state.plan.missing.length}{" "}
            {state.plan.missing.some((m) => /\.(mp4|mov|webm|mkv)$/i.test(m.path))
              ? "个文件缺失，导出后在导入端仍为缺失占位："
              : "张图片缺失，导出后在导入端仍为缺图占位："}
          </div>
          <ul className="error-list">
            {state.plan.missing.map((m) => (
              <li key={m.nodeId} className="mono">
                {m.path}
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="modal-foot">
        <button onClick={onClose}>取消</button>
        <button className="primary" onClick={onExport}>
          {exportButtonLabel(state.plan.missing.length)}
        </button>
      </div>
    </>
  );
}

/** 导入后的结局：冲突清单与补充说明。 */
function ImportDone({ state, onClose }: { state: Extract<PackDialogState, { stage: "importDone" }>; onClose: () => void }) {
  return (
    <>
      <div className="modal-head">
        <h2>{state.message}</h2>
      </div>
      {state.notice && <div className="badge-warn pack-warning">{state.notice}</div>}
      {state.conflicts.length > 0 && (
        <>
          <div>以下内容与本机已有的不一致，已跳过、未覆盖：</div>
          <ul className="error-list">
            {state.conflicts.map((c) => (
              <li key={c} className="mono">
                {c}
              </li>
            ))}
          </ul>
        </>
      )}
      <div className="modal-foot">
        <button className="primary" onClick={onClose}>
          知道了
        </button>
      </div>
    </>
  );
}

export function BoardPackDialog({ state, progress, onExport, onCancelProgress, onClose }: BoardPackDialogProps) {
  // 进度中不响应点背景或 Esc 关闭：只能点「取消」。
  const dismiss = dismissible(state) ? onClose : undefined;
  const modalProps = useModalFocus({ onClose: dismiss });
  return (
    <div className="modal-backdrop" onMouseDown={(e) => closeOnBackdrop(e, dismiss)}>
      <div {...modalProps} className="modal" aria-label="画板包">
        {state.stage === "progress" && <Progress title={state.title} detail={state.detail} progress={progress} onCancel={onCancelProgress} />}
        {state.stage === "confirmExport" && <ConfirmExport state={state} onExport={onExport} onClose={onClose} />}
        {state.stage === "importDone" && <ImportDone state={state} onClose={onClose} />}
      </div>
    </div>
  );
}
