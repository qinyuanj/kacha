// 行内改名输入框：标签页与画板列表共用。进入即聚焦并全选；IME 组合期间不提交；
// Enter / 失焦提交（空白回落默认标题），Escape 取消。
import { useEffect, useRef, useState } from "react";
import { normalizeTitle, renameKeyOf } from "./tabView";

interface Props {
  initial: string;
  label: string;
  className?: string;
  onCommit(title: string): void;
  onCancel(): void;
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

  const commit = () => {
    if (settled.current) return;
    settled.current = true;
    onCommit(normalizeTitle(draft));
  };
  const cancel = () => {
    if (settled.current) return;
    settled.current = true;
    onCancel();
  };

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
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229 || composing.current) return;
        const action = renameKeyOf(e.key);
        if (action === "commit") {
          e.preventDefault();
          e.stopPropagation();
          commit();
        } else if (action === "cancel") {
          e.preventDefault();
          e.stopPropagation();
          cancel();
        }
      }}
      onClick={(e) => e.stopPropagation()}
      onDoubleClick={(e) => e.stopPropagation()}
      onContextMenu={(e) => e.stopPropagation()}
    />
  );
}
