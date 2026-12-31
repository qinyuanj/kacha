import { useEffect, useRef, useState } from "react";
import { useOptionalUpdateView } from "./context";
import { updateStatusView } from "./updateView";

/** 切片自包含的更新状态提示条：AppNotices 只挂载它，不再接收状态与回调。 */
export function UpdateStatusBar() {
  const update = useOptionalUpdateView();
  if (!update) return null;
  const view = updateStatusView({ snapshot: update.snapshot, auto: update.auto });
  if (!view.visible) return null;
  return (
    <div className="bar bar-info update-status" role="status" data-update-phase={view.phase}>
      <span>{view.text}</span>
      {view.canDefer && <button onClick={update.defer}>稍后</button>}
    </div>
  );
}

const UPDATE_NOTICE_AUTO_CLOSE_MS = 8000;

/** 更新后横幅：8 秒自动关闭，键盘焦点在横幅内时暂停；已读版本由切片自己持久化。 */
export function UpdateNoticeBar() {
  const update = useOptionalUpdateView();
  const [noticeFocused, setNoticeFocused] = useState(false);
  const dismissRef = useRef(update?.dismissNotice ?? (() => undefined));
  dismissRef.current = update?.dismissNotice ?? (() => undefined);
  useEffect(() => {
    if (!update?.notice || noticeFocused) return;
    const timer = setTimeout(() => dismissRef.current(), UPDATE_NOTICE_AUTO_CLOSE_MS);
    return () => clearTimeout(timer);
  }, [update?.notice, noticeFocused]);
  if (!update?.notice) return null;
  return (
    <div
      className="bar update-notice"
      role="status"
      onFocus={() => setNoticeFocused(true)}
      onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setNoticeFocused(false); }}
    >
      <span>已更新到 {update.notice}</span>
      <button onClick={update.openChangelog}>看看改了什么</button>
      <button className="link" onClick={update.dismissNotice} aria-label="关闭更新提示">关闭</button>
    </div>
  );
}
