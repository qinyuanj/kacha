// 行内改名输入框：标签页与画板列表共用。进入即聚焦并全选；IME 组合期间不提交；
// Enter / 失焦提交（空白回落默认标题），Escape 取消。
import { useEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent } from "react";
import { normalizeTitle, renameKeyOf } from "./tabView";

interface Props {
  initial: string;
  label: string;
  className?: string;
  onCommit(title: string): void;
  onCancel(): void;
}

interface BooleanRef {
  current: boolean;
}

const IME_PROCESS_KEY = 229;

const isImeKey = (e: ReactKeyboardEvent<HTMLInputElement>, composing: boolean): boolean =>
  composing || e.nativeEvent.isComposing || e.keyCode === IME_PROCESS_KEY;

function handleRenameKeyDown(e: ReactKeyboardEvent<HTMLInputElement>, composing: boolean, commit: () => void, cancel: () => void): void {
  if (isImeKey(e, composing)) return;
  const action = renameKeyOf(e.key);
  if (!action) return;
  e.preventDefault();
  e.stopPropagation();
  if (action === "commit") {
    commit();
    return;
  }
  cancel();
}

function commitOnce(draft: string, settled: BooleanRef, onCommit: (title: string) => void): void {
  if (settled.current) return;
  settled.current = true;
  onCommit(normalizeTitle(draft));
}

function cancelOnce(settled: BooleanRef, onCancel: () => void): void {
  if (settled.current) return;
  settled.current = true;
  onCancel();
}

export function InlineRename({ initial, label, className, onCommit, onCancel }: Props) {
  const [draft, setDraft] = useState(initial);
  const ref = useRef<HTMLInputElement | null>(null);
  const composing = useRef(false);
  const settled = useRef(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    el.select();
  }, []);

  const commit = () => commitOnce(draft, settled, onCommit);
  const cancel = () => cancelOnce(settled, onCancel);

  return (
    <input
      ref={ref}
      className={className}
      aria-label={label}
      value={draft}
      autoFocus
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onCompositionStart={() => {
        composing.current = true;
      }}
      onCompositionEnd={() => {
        composing.current = false;
      }}
      onKeyDown={(e) => handleRenameKeyDown(e, composing.current, commit, cancel)}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
    />
  );
}
