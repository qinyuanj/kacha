// 反馈弹窗宿主：AppOverlays 只挂载本宿主，开关与只读上下文全部由切片上下文提供。
import { FeedbackDialog } from "./FeedbackDialog";
import { useFeedbackView } from "./context";

export function FeedbackOverlay() {
  const view = useFeedbackView();
  if (!view.open) return null;
  return <FeedbackDialog />;
}
