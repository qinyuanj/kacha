// 画板工具栏（顶部第二行左侧）：撤销 / 重做、运行。
import { textHoverInfo } from "../core/hoverInfo";
import { HoverButton } from "./hoverInfo";
import { PlayIcon, RedoIcon, UndoIcon } from "./icons";
import { RUN_HINT, redoHint, selectedLabel, toolbarHint, undoHint } from "./boardToolbarText";

interface Props {
  disabled?: boolean;
  onUndo?: () => void;
  onRedo?: () => void;
  undoLabel?: string | null;
  redoLabel?: string | null;
  selectedCount?: number;
  onRun?: () => void;
}

export function BoardToolbar({ disabled = false, onUndo, onRedo, undoLabel = null, redoLabel = null, selectedCount = 0, onRun }: Props) {
  const hint = (text: string) => textHoverInfo(toolbarHint(disabled, text));
  return (
    <div className="board-toolbar-left" role="toolbar" aria-label="画板工具栏">
      <div className="toolbar-group">
        <HoverButton className="toolbar-icon" onClick={onUndo} disabled={disabled || !undoLabel} info={hint(undoHint(undoLabel))} aria-label="撤销">
          <UndoIcon />
        </HoverButton>
        <HoverButton className="toolbar-icon" onClick={onRedo} disabled={disabled || !redoLabel} info={hint(redoHint(redoLabel))} aria-label="重做">
          <RedoIcon />
        </HoverButton>
      </div>
      <div className="toolbar-group">
        <HoverButton className="primary" disabled={disabled} onClick={onRun} info={hint(RUN_HINT)}>
          <PlayIcon /> 运行{selectedLabel(selectedCount)}
        </HoverButton>
      </div>
    </div>
  );
}
