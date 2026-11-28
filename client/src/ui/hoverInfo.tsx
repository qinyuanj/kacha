// 悬浮信息的弹出层：光标停留约 400ms 后在光标旁弹只读浮层，移出即消失；
// 浮层在窗口坐标里渲染，不随画布缩放。内容由 core/hoverInfo 组装；嵌套时最内层的悬浮目标生效。
// shown 状态落在独立的 HoverOverlay 子组件内部订阅 controller，避免指针悬停触发整个 BoardCanvas 重渲染。
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type ComponentPropsWithRef,
  type HTMLAttributes,
  type ReactElement,
} from "react";
import { clampMenuPosition } from "../core/contextMenu";
import type { HoverInfo } from "../core/hoverInfo";

export const HOVER_DELAY_MS = 400;
/** 浮层相对光标的偏移。 */
const OFFSET = { x: 14, y: 18 };

export interface HoverController {
  /** 光标在某个悬浮目标上移动；key 标识目标，换目标即重新计时。空内容等同离开。 */
  move: (key: string, info: HoverInfo, x: number, y: number) => void;
  leave: (key: string) => void;
  hide: () => void;
}

type Shown = { info: HoverInfo; x: number; y: number };

interface HoverStore {
  controller: HoverController;
  subscribe: (listener: () => void) => () => void;
  getSnapshot: () => Shown | null;
}

function createHoverStore(): HoverStore {
  let shown: Shown | null = null;
  let current: { key: string; info: HoverInfo; x: number; y: number } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  const listeners = new Set<() => void>();

  const updateShown = (next: Shown | null) => {
    if (shown === next) return;
    shown = next;
    listeners.forEach((fn) => fn());
  };

  const clearTimer = () => {
    if (timer !== null) clearTimeout(timer);
    timer = null;
  };

  const hide = () => {
    clearTimer();
    current = null;
    updateShown(null);
  };

  const move = (key: string, info: HoverInfo, x: number, y: number) => {
    if (!info.length) return hide();
    const same = current?.key === key;
    current = { key, info, x, y };
    if (same) return;
    clearTimer();
    updateShown(null);
    timer = setTimeout(() => {
      timer = null;
      if (current) updateShown({ info: current.info, x: current.x, y: current.y });
    }, HOVER_DELAY_MS);
  };

  const leave = (key: string) => {
    if (current?.key === key) hide();
  };

  return {
    controller: { move, leave, hide },
    subscribe: (listener) => {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => shown,
  };
}

const HoverContext = createContext<HoverController | null>(null);
export const HoverProvider = HoverContext.Provider;

function HoverOverlay({ store }: { store: HoverStore }) {
  const shown = useSyncExternalStore(store.subscribe, store.getSnapshot);
  return shown ? <HoverLayer {...shown} /> : null;
}

/** 画布级：建控制器与独立订阅的浮层元素；按下指针、滚轮、失焦时收起，自身不持有重渲染状态。 */
export function useHoverLayer(): { controller: HoverController; layer: ReactElement } {
  const store = useMemo(createHoverStore, []);
  const { controller } = store;

  useEffect(() => {
    window.addEventListener("pointerdown", controller.hide, true);
    window.addEventListener("wheel", controller.hide, true);
    window.addEventListener("blur", controller.hide);
    return () => {
      controller.hide();
      window.removeEventListener("pointerdown", controller.hide, true);
      window.removeEventListener("wheel", controller.hide, true);
      window.removeEventListener("blur", controller.hide);
    };
  }, [controller]);

  const layer = useMemo(() => <HoverOverlay store={store} />, [store]);
  return { controller, layer };
}

function HoverLayer({ info, x, y }: Shown) {
  const ref = useRef<HTMLDivElement>(null);
  const at = { x: x + OFFSET.x, y: y + OFFSET.y };
  const [pos, setPos] = useState(at);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) setPos(clampMenuPosition(at, { width: el.offsetWidth, height: el.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }));
  }, [x, y, info]);
  return (
    <div className="hover-info" role="tooltip" ref={ref} style={{ left: pos.x, top: pos.y }}>
      {info.map((line, i) => (
        <div key={i} className={`hover-line${line.tone ? ` hover-${line.tone}` : ""}`}>
          {line.label && <span className="hover-label">{line.label}</span>}
          <span className={`hover-text${line.mono ? " mono" : ""}`} style={line.clamp ? { WebkitLineClamp: line.clamp } : undefined} data-clamp={line.clamp ? "" : undefined}>
            {line.text}
          </span>
        </div>
      ))}
    </div>
  );
}

/** 同一次指针事件只交给最内层的悬浮目标（不阻止冒泡：拖动等依赖窗口级监听）。 */
const claimed = new WeakSet<Event>();

/** 把元素设为悬浮目标：返回要展开到元素上的指针事件；info 为 null / 空 = 不弹，但仍挡住外层目标。 */
export function useHover(info: HoverInfo | null): Pick<HTMLAttributes<HTMLElement>, "onPointerMove" | "onPointerLeave"> {
  const controller = useContext(HoverContext);
  const key = useId();
  const infoRef = useRef(info);
  infoRef.current = info;
  const onPointerMove = useCallback(
    (e: React.PointerEvent) => {
      if (!controller || claimed.has(e.nativeEvent)) return;
      claimed.add(e.nativeEvent);
      // 按着键移动（拖动、框选）不弹。
      if (e.buttons !== 0) return controller.hide();
      controller.move(key, infoRef.current ?? [], e.clientX, e.clientY);
    },
    [controller, key],
  );
  const onPointerLeave = useCallback(() => controller?.leave(key), [controller, key]);
  return { onPointerMove, onPointerLeave };
}

/** 带悬浮信息的按钮；disabled 用 aria-disabled 表示（禁用的按钮收不到指针事件，悬浮不出原因），点击时不触发。 */
export function HoverButton({ info, disabled, onClick, ...rest }: { info: HoverInfo | null } & ComponentPropsWithRef<"button">) {
  const hover = useHover(info);
  return <button {...rest} {...hover} aria-disabled={disabled || undefined} onClick={disabled ? (e) => e.preventDefault() : onClick} />;
}

export function HoverSpan({ info, ...rest }: { info: HoverInfo | null } & ComponentPropsWithRef<"span">) {
  const hover = useHover(info);
  return <span {...rest} {...hover} />;
}
