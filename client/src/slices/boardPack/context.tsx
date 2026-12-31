// 画板包切片的 React 上下文：工作台根部挂载一次，顶栏菜单、导入入口、失败条与弹窗直接读取同一控制器。
import { createContext, useContext, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode } from "react";
import { BoardPackController, type BoardPackSliceView } from "./controller";
import type { BoardPackBoards, BoardPackPort } from "./ports";

export interface BoardPackViewValue extends BoardPackSliceView {
  readonly controller: BoardPackController;
  prepareExport(key: string): Promise<void>;
  importPack(): Promise<void>;
  confirmExport(): Promise<void>;
  cancelProgress(): void;
  closeDialog(): void;
  toggleMenu(at: { x: number; y: number }): void;
  closeMenu(): void;
  pickMenu(action: "importPack" | "exportPack", activeKey: string | null): void;
  dismissNotice(): void;
}

const BoardPackContext = createContext<BoardPackViewValue | null>(null);

/** 工作台根部创建唯一控制器；端口与画板协作回调始终读取最新值，不因父级重渲染重建控制器。 */
export function useBoardPackController(port: BoardPackPort, boards: BoardPackBoards): BoardPackController {
  const latest = useRef({ port, boards });
  latest.current = { port, boards };
  const live = useMemo<{ port: BoardPackPort; boards: BoardPackBoards }>(() => ({
    port: {
      get userRoot() { return latest.current.port.userRoot; },
      get store() { return latest.current.port.store; },
      get fs() { return latest.current.port.fs; },
      pickFile: () => latest.current.port.pickFile(),
      listSlots: () => latest.current.port.listSlots(),
      onProgress: (handler) => latest.current.port.onProgress(handler),
      version: () => latest.current.port.version(),
      log: (fields) => latest.current.port.log(fields),
      message: (text) => latest.current.port.message(text),
    },
    boards: {
      flushAll: () => latest.current.boards.flushAll(),
      getBoard: (key) => latest.current.boards.getBoard(key),
      boardFileName: (key) => latest.current.boards.boardFileName(key),
      openImportedBoard: (path) => latest.current.boards.openImportedBoard(path),
    },
  }), []);
  return useMemo(() => new BoardPackController(live.port, live.boards), [live]);
}

export function useBoardPackSnapshot(controller: BoardPackController): BoardPackSliceView {
  return useSyncExternalStore(controller.subscribe, controller.getView, controller.getView);
}

export interface BoardPackProviderProps {
  readonly controller: BoardPackController;
  readonly children: ReactNode;
}

export function BoardPackProvider({ controller, children }: BoardPackProviderProps) {
  const view = useBoardPackSnapshot(controller);
  useEffect(() => { controller.start(); return () => controller.stop(); }, [controller]);
  const value = useMemo<BoardPackViewValue>(() => ({
    ...view,
    controller,
    prepareExport: (key) => controller.prepareExport(key),
    importPack: () => controller.importPack(),
    confirmExport: () => controller.confirmExport(),
    cancelProgress: () => controller.cancelProgress(),
    closeDialog: () => controller.closeDialog(),
    toggleMenu: (at) => controller.toggleMenu(at),
    closeMenu: () => controller.closeMenu(),
    pickMenu: (action, activeKey) => controller.pickMenu(action, activeKey),
    dismissNotice: () => controller.dismissNotice(),
  }), [controller, view]);
  return <BoardPackContext.Provider value={value}>{children}</BoardPackContext.Provider>;
}

export function useBoardPack(): BoardPackViewValue { const value = useContext(BoardPackContext); if (!value) throw new Error("BoardPackProvider 未提供"); return value; }
