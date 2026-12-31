// 顶栏画板包菜单自包含：菜单坐标与动作归切片控制器，工作台不再维护 packMenu 状态或逐层传回调。
import { ContextMenu } from "../../ui/ContextMenu";
import { ChevronDownIcon } from "../../ui/icons";
import { useBoardPack } from "./context";

function BoardPackMenu({ at, exportDisabledReason, onPick, onClose }: {
  at: { x: number; y: number };
  exportDisabledReason: string | null;
  onPick(action: "importPack" | "exportPack"): void;
  onClose(): void;
}) {
  return (
    <ContextMenu
      at={at}
      items={[{ action: "importPack", label: "导入画板包…", disabledReason: null }, { action: "exportPack", label: "导出画板包…", disabledReason: exportDisabledReason }]}
      onPick={(action) => onPick(action as "importPack" | "exportPack")}
      onClose={onClose}
    />
  );
}

export function BoardPackToolbarControl({ activeKey, exportDisabledReason }: {
  activeKey: string | null;
  exportDisabledReason: string | null;
}) {
  const pack = useBoardPack();
  return (
    <>
      <button className="topbar-button" aria-haspopup="menu" aria-expanded={pack.menu !== null} disabled={!pack.userRoot} onClick={(e) => {
        const r = e.currentTarget.getBoundingClientRect();
        pack.toggleMenu({ x: r.left, y: r.bottom + 2 });
      }}>
        画板包 <ChevronDownIcon />
      </button>
      {pack.menu && <BoardPackMenu at={pack.menu} exportDisabledReason={exportDisabledReason} onPick={(action) => pack.pickMenu(action, activeKey)} onClose={pack.closeMenu} />}
    </>
  );
}
