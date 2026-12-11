// 画布顶部工具栏：经 portal 渲染进第二行左侧槽位。
import { createPortal } from "react-dom";
import { BoardToolbar } from "./BoardToolbar";

export interface CanvasToolbarProps {
  toolbarSlot: HTMLElement | null;
  readOnly: boolean;
  undoLabel: string | null;
  redoLabel: string | null;
  selectedCount: number;
  onUndo: () => void;
  onRedo: () => void;
  onRun: () => void;
}

export function CanvasToolbar(props: CanvasToolbarProps) {
  if (!props.toolbarSlot) return null;
  return createPortal(
    <BoardToolbar
      disabled={props.readOnly}
      onUndo={props.onUndo}
      onRedo={props.onRedo}
      undoLabel={props.undoLabel}
      redoLabel={props.redoLabel}
      selectedCount={props.selectedCount}
      onRun={props.onRun}
    />,
    props.toolbarSlot,
  );
}
