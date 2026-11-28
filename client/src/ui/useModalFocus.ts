// 模态弹窗与轻量浮层的共享焦点、键盘关闭与外部点击契约：
// 1. useModalFocus：挂载时移入焦点、卸载时归还先前焦点、提供 aria-modal="true"、响应 Escape 关闭（忙时可传 undefined 屏蔽）。
// 2. closeOnBackdrop：仅点击遮罩自身时触发关闭。
// 3. usePopoverDismiss：非模态下拉/说明浮层在点击外部或按 Escape 时收起。
import { useEffect, useRef, type MouseEvent as ReactMouseEvent, type RefObject } from "react";

export interface ModalFocusOptions {
  /** Esc 关闭回调；undefined（如发送中、进度中）时屏蔽 Esc 关闭。 */
  onClose?: () => void;
  /** 打开时优先聚焦的元素；缺省聚焦弹窗容器本身。 */
  initialFocusRef?: RefObject<HTMLElement | null>;
}

export interface ModalDialogProps {
  ref: RefObject<HTMLDivElement | null>;
  role: "dialog";
  "aria-modal": true;
  tabIndex: -1;
}

function focusInitial(initial: HTMLElement | null | undefined, fallback: HTMLElement | null): void {
  (initial ?? fallback)?.focus();
}

function restoreFocus(previous: Element | null): void {
  if (previous instanceof HTMLElement) previous.focus();
}

function shouldHandleEscape(event: KeyboardEvent, hasClose: boolean): boolean {
  return event.key === "Escape" && !event.defaultPrevented && hasClose;
}

export function useModalFocus({ onClose, initialFocusRef }: ModalFocusOptions = {}): ModalDialogProps {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    const previous = document.activeElement;
    focusInitial(initialFocusRef?.current, dialogRef.current);
    return () => restoreFocus(previous);
  }, [initialFocusRef]);

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (!shouldHandleEscape(event, Boolean(onCloseRef.current))) return;
      event.preventDefault();
      event.stopPropagation();
      onCloseRef.current?.();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  return {
    ref: dialogRef,
    role: "dialog",
    "aria-modal": true,
    tabIndex: -1,
  };
}

export function closeOnBackdrop(event: ReactMouseEvent, onClose?: () => void): void {
  if (event.target === event.currentTarget) onClose?.();
}

function isInsideAny(target: Node | null, container: HTMLElement | null, trigger?: HTMLElement | null): boolean {
  if (!target) return false;
  return Boolean(container?.contains(target) || trigger?.contains(target));
}

export function usePopoverDismiss(
  open: boolean,
  onClose: () => void,
  containerRef: RefObject<HTMLElement | null>,
  triggerRef?: RefObject<HTMLElement | null>,
): void {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const onOutside = (event: Event) => {
      if (!isInsideAny(event.target as Node | null, containerRef.current, triggerRef?.current)) {
        onCloseRef.current();
      }
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.stopPropagation();
      onCloseRef.current();
    };
    document.addEventListener("pointerdown", onOutside);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onOutside);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open, containerRef, triggerRef]);
}
