// 工作台的各个对话框与浮层（#137）：从 src/App.tsx 拆出的子组件，让 App 只留接线。
import type { ConfirmItem } from "../core/submission";
import type { CapabilityTable } from "../core/capabilities";
import { BoardPackDialog, type BoardPackDialogProps } from "./BoardPackDialog";
import { ChangelogDialog } from "./ChangelogDialog";
import { FeedbackDialog } from "./FeedbackDialog";
import { RunConfirmDialog } from "./RunConfirmDialog";
import { SendTextDialog } from "./SendTextDialog";
import { useModelSourcesView } from "../slices/modelSources/context";
import { SettingsPanel } from "../slices/modelSources/SettingsPanel";
import type { DataRootActions } from "./dataRootMove";
import { DataRootSection } from "./DataRootSection";
import { DiagnosticsSection } from "./DiagnosticsSection";
import type { FeedbackReceiptsControl } from "./useFeedbackReceipts";
import { UsageSection } from "./UsageSection";

/** 一次性的提示（底部浮出的那句话）。 */
function AppToast({ text }: { text: string }) {
  return <div className="toast">{text}</div>;
}

/** 工作台的全部浮层与对话框：开着哪个就渲染哪个。 */
export function AppOverlays({
  settingsOpen,
  onSettingsClose,
  changelogOpen,
  version,
  onChangelogClose,
  build,
  feedbackOpen,
  onFeedbackClose,
  feedbackBoardName,
  feedbackReceipts,
  confirm,
  onConfirmCancel,
  onConfirm,
  sendText,
  onCopyText,
  onSendTextClose,
  packDialog,
  toastText,
  dataRoot,
  table,
}: {
  settingsOpen: boolean;
  onSettingsClose(): void;
  changelogOpen: boolean;
  version: string;
  onChangelogClose(): void;
  build: string;
  feedbackOpen: boolean;
  onFeedbackClose(): void;
  feedbackBoardName: string;
  feedbackReceipts?: FeedbackReceiptsControl;
  confirm: { items: ConfirmItem[]; scope: "selection" | "board"; boardKey: string; board: import("../core/board").Board } | null;
  onConfirmCancel(): void;
  onConfirm(ids: string[]): void;
  sendText: ConfirmItem | null;
  onCopyText(text: string): void;
  onSendTextClose(): void;
  packDialog: BoardPackDialogProps | null;
  toastText: string | null;
  /** 数据位置迁移的接线（#161）。 */
  dataRoot?: DataRootActions;
  /** 来源详情按当前能力表计算可用模型；省略时使用内置能力表。 */
  table?: CapabilityTable;
}) {
  const { snapshot } = useModelSourcesView();
  return (
    <>
      {settingsOpen && snapshot.loaded && (
        <SettingsPanel
          onClose={onSettingsClose}
          version={version}
          table={table}
          slots={{
            dataRoot: dataRoot ? <DataRootSection actions={dataRoot} /> : undefined,
            diagnostics: <DiagnosticsSection />,
            usage: <UsageSection />,
          }}
        />
      )}
      {changelogOpen && <ChangelogDialog currentVersion={version} onClose={onChangelogClose} />}
      {feedbackOpen && <FeedbackDialog version={version} build={build} boardName={feedbackBoardName} onClose={onFeedbackClose} receipts={feedbackReceipts} />}
      {confirm && (
        <RunConfirmDialog
          items={confirm.items}
          scope={confirm.scope}
          onCancel={onConfirmCancel}
          onConfirm={onConfirm}
        />
      )}
      {sendText && <SendTextDialog item={sendText} onCopy={onCopyText} onClose={onSendTextClose} />}
      {packDialog && <BoardPackDialog {...packDialog} />}
      {toastText && <AppToast text={toastText} />}
    </>
  );
}
