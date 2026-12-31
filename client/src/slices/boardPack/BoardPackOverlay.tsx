// 画板包切片自管浮层：模态弹窗与切片内临时提示，工作台不再透传 pack.dialog。
import { BoardPackDialog } from "./BoardPackDialog";
import { useBoardPack } from "./context";

export function BoardPackOverlay() {
  const pack = useBoardPack();
  return (
    <>
      {pack.dialog && (
        <BoardPackDialog
          state={pack.dialog}
          progress={pack.progress}
          onExport={() => void pack.confirmExport()}
          onCancelProgress={pack.cancelProgress}
          onClose={pack.closeDialog}
        />
      )}
      {pack.notice && <div className="toast">{pack.notice}</div>}
    </>
  );
}
