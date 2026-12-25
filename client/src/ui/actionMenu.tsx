// 轻量上下文菜单（标签栏、画板列表共用）：只负责摆放、置灰原因与键盘导航；
// 条目由调用方的 action 联合给出，不改 core/contextMenu 的 BoardAction。
import { Fragment, useEffect, useLayoutEffect, useRef, useState } from "react";
import { clampMenuPosition } from "../core/contextMenu";

export interface ActionMenuItem<A extends string> {
  action: A;
  label: string;
  /** 非空 = 置灰，并作为不可用原因（title / aria-disabled）显示。 */
  disabledReason: string | null;
  /** 与上一条不是同类操作：在它上方画分隔线。 */
  separatorBefore?: boolean;
}

interface Props<A extends string> {
  at: { x: number; y: number };
  items: ActionMenuItem<A>[];
  onPick(action: A): void;
  onClose(): void;
}

const enabledIndices = <A extends string>(items: ActionMenuItem<A>[]) => items.flatMap((item, i) => (item.disabledReason === null ? [i] : []));

function nextIndex<A extends string>(items: ActionMenuItem<A>[], current: number, key: string): number | null {
  const enabled = enabledIndices(items);
  if (!enabled.length) return null;
  if (key === "Home") return enabled[0];
  if (key === "End") return enabled[enabled.length - 1];
  const at = enabled.indexOf(current);
  const delta = key === "ArrowDown" ? 1 : -1;
  if (at < 0) return delta > 0 ? enabled[0] : enabled[enabled.length - 1];
  return enabled[(at + delta + enabled.length) % enabled.length];
}

export function ActionMenu<A extends string>({ at, items, onPick, onClose }: Props<A>) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState(at);
  const [active, setActive] = useState(() => enabledIndices(items)[0] ?? -1);
  const activeRef = useRef(active);
  activeRef.current = active;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const opener = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const el = ref.current;
    if (el) setPos(clampMenuPosition(at, { width: el.offsetWidth, height: el.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }));
  }, [at, items]);

  useEffect(() => {
    opener.current = document.activeElement as HTMLElement | null;
    return () => {
      if (ref.current?.contains(document.activeElement)) opener.current?.focus();
    };
  }, []);

  useEffect(() => {
    if (active >= 0) ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[active]?.focus();
  }, [active]);

  useEffect(() => {
    const close = () => onCloseRef.current();
    const returnFocusAndClose = () => {
      opener.current?.focus();
      onCloseRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "ArrowDown" || e.key === "ArrowUp" || e.key === "Home" || e.key === "End") {
        const next = nextIndex(itemsRef.current, activeRef.current, e.key);
        if (next === null) return;
        e.preventDefault();
        e.stopPropagation();
        activeRef.current = next;
        setActive(next);
        return;
      }
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        e.stopPropagation();
        const item = itemsRef.current[activeRef.current];
        if (item && item.disabledReason === null) {
          returnFocusAndClose();
          onPickRef.current(item.action);
        }
        return;
      }
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        returnFocusAndClose();
      }
    };
    const onPointerDown = (e: PointerEvent) => {
      if (!ref.current?.contains(e.target as Node)) close();
    };
    window.addEventListener("keydown", onKey, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", close);
    return () => {
      window.removeEventListener("keydown", onKey, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", close);
    };
  }, []);

  return (
    <div className="context-menu" role="menu" tabIndex={-1} ref={ref} style={{ left: pos.x, top: pos.y }} onContextMenu={(e) => e.preventDefault()}>
      {items.map((item, index) => (
        <Fragment key={item.action}>
          {item.separatorBefore && <div className="context-menu-separator" role="separator" />}
          <button
            type="button"
            role="menuitem"
            aria-current={index === active ? "true" : undefined}
            disabled={item.disabledReason !== null}
            aria-disabled={item.disabledReason !== null || undefined}
            title={item.disabledReason ?? undefined}
            onClick={() => {
              if (item.disabledReason !== null) return;
              opener.current?.focus();
              onClose();
              onPick(item.action);
            }}
          >
            {item.label}
          </button>
        </Fragment>
      ))}
    </div>
  );
}
