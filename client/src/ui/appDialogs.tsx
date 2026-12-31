// 工作台的各个对话框与浮层（#137）：从 src/App.tsx 拆出的子组件，让 App 只留接线。
import type { ConfirmItem } from "../core/submission";
import type { CapabilityTable } from "../core/capabilities";
import { BoardPackOverlay } from "../slices/boardPack/BoardPackOverlay";
import { UpdateChangelogDialog } from "../slices/update/ChangelogDialog";
import { FeedbackOverlay } from "../slices/feedback/FeedbackOverlay";
import { RunConfirmDialog } from "./RunConfirmDialog";
import { SendTextDialog } from "./SendTextDialog";
import { useModelSourcesView } from "../slices/modelSources/context";
import { SettingsPanel } from "../slices/modelSources/SettingsPanel";
import { DataRootSection } from "../slices/dataRoot/DataRootSection";
import { DiagnosticsSection } from "../slices/feedback/DiagnosticsSection";
import { UsageSection } from "../slices/usage/UsageSection";

/** 一次性的提示（底部浮出的那句话）。 */
function AppToast({ text }: { text: string }) {
  return <div className="toast">{text}</div>;
}

/** 工作台的全部浮层与对话框：开着哪个就渲染哪个。 */
export function AppOverlays({
  settingsOpen,
  onSettingsClose,
  version,
  confirm,
  onConfirmCancel,
  onConfirm,
  sendText,
  onCopyText,
  onSendTextClose,
  toastText,
  table,
}: {
  settingsOpen: boolean;
  onSettingsClose(): void;
  version: string;
  confirm: { items: ConfirmItem[]; scope: "selection" | "board"; boardKey: string; board: import("../core/board").Board } | null;
  onConfirmCancel(): void;
  onConfirm(ids: string[]): void;
  sendText: ConfirmItem | null;
  onCopyText(text: string): void;
  onSendTextClose(): void;
  toastText: string | null;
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
            dataRoot: <DataRootSection />,
            diagnostics: <DiagnosticsSection />,
            usage: <UsageSection />,
          }}
        />
      )}
      <UpdateChangelogDialog />
      <FeedbackOverlay />
      {confirm && (
        <RunConfirmDialog
          items={confirm.items}
          scope={confirm.scope}
          onCancel={onConfirmCancel}
          onConfirm={onConfirm}
        />
      )}
      {sendText && <SendTextDialog item={sendText} onCopy={onCopyText} onClose={onSendTextClose} />}
      <BoardPackOverlay />
      {toastText && <AppToast text={toastText} />}
    </>
  );
}
