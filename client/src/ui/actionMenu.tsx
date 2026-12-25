// 轻量上下文菜单（标签栏、画板列表共用）：只负责摆放、置灰原因与键盘导航；
// 条目由调用方的 action 联合给出，不改 core/contextMenu 的 BoardAction。
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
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

interface ElementRef<T> {
  current: T;
}

const ARROW_KEYS: ReadonlySet<string> = new Set(["ArrowDown", "ArrowUp", "Home", "End"]);

const enabledIndices = <A extends string>(items: ActionMenuItem<A>[]): number[] =>
  items.flatMap((item, i) => (item.disabledReason === null ? [i] : []));

function initialActive<A extends string>(items: ActionMenuItem<A>[]): number {
  const first = enabledIndices(items)[0];
  return first === undefined ? -1 : first;
}

/** 方向键 / Home / End 的落点；列表为空或没有可用项时为 null。 */
export function nextIndex<A extends string>(items: ActionMenuItem<A>[], current: number, key: string): number | null {
  const enabled = enabledIndices(items);
  if (!enabled.length) return null;
  if (key === "Home") return enabled[0];
  if (key === "End") return enabled[enabled.length - 1];
  return stepEnabled(enabled, current, key === "ArrowDown");
}

function stepEnabled(enabled: readonly number[], current: number, forward: boolean): number {
  const pos = enabled.indexOf(current);
  const count = enabled.length;
  if (pos === -1) return enabled[forward ? 0 : count - 1];
  return enabled[(pos + (forward ? 1 : count - 1)) % count];
}

function pickableAction<A extends string>(items: ActionMenuItem<A>[], index: number): A | null {
  const item = items[index];
  return item && item.disabledReason === null ? item.action : null;
}

function arrowTarget<A extends string>(e: KeyboardEvent, items: ActionMenuItem<A>[], active: number): number | null {
  if (!ARROW_KEYS.has(e.key)) return null;
  const next = nextIndex(items, active, e.key);
  if (next === null) return null;
  e.preventDefault();
  e.stopPropagation();
  return next;
}

const isActivationKey = (key: string): boolean => key === "Enter" || key === " ";

interface MenuKeyDeps<A extends string> {
  opener: ElementRef<HTMLElement | null>;
  itemsRef: ElementRef<ActionMenuItem<A>[]>;
  activeRef: ElementRef<number>;
  onPickRef: ElementRef<(action: A) => void>;
  onCloseRef: ElementRef<() => void>;
  setActive(next: number): void;
}

function closeWithFocus<A extends string>(deps: MenuKeyDeps<A>): void {
  deps.opener.current?.focus();
  deps.onCloseRef.current();
}

function createMenuKeyHandler<A extends string>(deps: MenuKeyDeps<A>): (e: KeyboardEvent) => void {
  const settle = (e: KeyboardEvent) => {
    if (!isActivationKey(e.key)) return;
    e.preventDefault();
    e.stopPropagation();
    const action = pickableAction(deps.itemsRef.current, deps.activeRef.current);
    if (action === null) return;
    closeWithFocus(deps);
    deps.onPickRef.current(action);
  };
  return (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      closeWithFocus(deps);
      return;
    }
    const next = arrowTarget(e, deps.itemsRef.current, deps.activeRef.current);
    if (next !== null) {
      deps.setActive(next);
      return;
    }
    settle(e);
  };
}

function pointerDownCloser(ref: ElementRef<HTMLDivElement | null>, close: () => void): (e: PointerEvent) => void {
  return (e) => {
    if (!ref.current?.contains(e.target as Node)) close();
  };
}

interface MenuListenerDeps<A extends string> extends MenuKeyDeps<A> {
  ref: ElementRef<HTMLDivElement | null>;
}

function bindMenuListeners<A extends string>(deps: MenuListenerDeps<A>): () => void {
  const close = () => deps.onCloseRef.current();
  const onKey = createMenuKeyHandler(deps);
  const onPointerDown = pointerDownCloser(deps.ref, close);
  window.addEventListener("keydown", onKey, true);
  window.addEventListener("pointerdown", onPointerDown, true);
  window.addEventListener("blur", close);
  return () => {
    window.removeEventListener("keydown", onKey, true);
    window.removeEventListener("pointerdown", onPointerDown, true);
    window.removeEventListener("blur", close);
  };
}

function useMenuPosition<A extends string>(ref: ElementRef<HTMLDivElement | null>, at: { x: number; y: number }, items: ActionMenuItem<A>[]) {
  const [pos, setPos] = useState(at);
  useLayoutEffect(() => {
    const el = ref.current;
    if (el) setPos(clampMenuPosition(at, { width: el.offsetWidth, height: el.offsetHeight }, { width: window.innerWidth, height: window.innerHeight }));
  }, [at, items]);
  return pos;
}

function useMenuOpener(ref: ElementRef<HTMLDivElement | null>): ElementRef<HTMLElement | null> {
  const opener = useRef<HTMLElement | null>(null);
  useEffect(() => {
    opener.current = document.activeElement as HTMLElement | null;
    return () => {
      if (ref.current?.contains(document.activeElement)) opener.current?.focus();
    };
  }, []);
  return opener;
}

function useMenuActiveFocus(ref: ElementRef<HTMLDivElement | null>, active: number): void {
  useEffect(() => {
    if (active >= 0) ref.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]')[active]?.focus();
  }, [active]);
}

function useMenuListeners<A extends string>(deps: MenuListenerDeps<A>): void {
  useEffect(() => bindMenuListeners(deps), []);
}

function ActionMenuButton<A extends string>({ item, active, onActivate }: { item: ActionMenuItem<A>; active: boolean; onActivate(action: A): void }) {
  const disabled = item.disabledReason !== null;
  return (
    <>
      {item.separatorBefore && <div className="context-menu-separator" role="separator" />}
      <button
        type="button"
        role="menuitem"
        aria-current={active ? "true" : undefined}
        disabled={disabled}
        aria-disabled={disabled || undefined}
        title={item.disabledReason ?? undefined}
        onClick={() => {
          if (!disabled) onActivate(item.action);
        }}
      >
        {item.label}
      </button>
    </>
  );
}

export function ActionMenu<A extends string>({ at, items, onPick, onClose }: Props<A>) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [active, setActive] = useState(() => initialActive(items));
  const pos = useMenuPosition(ref, at, items);
  const opener = useMenuOpener(ref);
  useMenuActiveFocus(ref, active);
  const activeRef = useRef(active);
  activeRef.current = active;
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const onPickRef = useRef(onPick);
  onPickRef.current = onPick;
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const setActiveBoth = useCallback((next: number) => {
    activeRef.current = next;
    setActive(next);
  }, []);
  useMenuListeners({ ref, opener, itemsRef, activeRef, onPickRef, onCloseRef, setActive: setActiveBoth });
  const activate = useCallback((action: A) => {
    opener.current?.focus();
    onCloseRef.current();
    onPickRef.current(action);
  }, []);
  return (
    <div className="context-menu" role="menu" tabIndex={-1} ref={ref} style={{ left: pos.x, top: pos.y }} onContextMenu={(e) => e.preventDefault()}>
      {items.map((item, index) => (
        <ActionMenuButton key={item.action} item={item} active={index === active} onActivate={activate} />
      ))}
    </div>
  );
}
