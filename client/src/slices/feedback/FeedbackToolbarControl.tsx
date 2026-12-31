// 顶栏反馈入口自包含：直接读取反馈切片的未读角标与 openDialog，工作台不再维护 feedbackOpen 或透传角标回调。
import { feedbackUnreadBadgeTitle } from "../../core/feedbackReceipts";
import { useOptionalFeedbackView } from "./context";

export function FeedbackToolbarControl() {
  const view = useOptionalFeedbackView();
  if (!view) return null;
  const unread = view.receipts.unreadCount;
  const needsInfo = view.receipts.needsInfoCount;
  return (
    <button className="topbar-button feedback-entry" onClick={view.openDialog} aria-haspopup="dialog" title={feedbackUnreadBadgeTitle(unread, needsInfo)}>
      反馈
      {unread > 0 && <span className={`topbar-badge${needsInfo > 0 ? " needs-info" : ""}`} aria-label={`${unread} 条未读反馈回执`}>{unread}</span>}
    </button>
  );
}
