import { useOptionalUsageView } from "./context";
import { useUsageLimit } from "./useUsageLimit";
import { usageLimitText } from "./usageView";

/** 顶栏超限提醒自包含入口：只读取 usage 切片，工作台不再透传用量状态与关闭回调。 */
export function UsageLimitBar({ onManage }: { onManage(trigger: HTMLElement): void }) {
  const usage = useOptionalUsageView();
  const { notice } = useUsageLimit();
  if (!usage || !notice) return null;
  return (
    <div className={`bar ${notice.level === "alert" ? "bar-alert" : "bar-warn"} usage-limit-notice`} role="status" data-usage-level={notice.level}>
      <span>{usageLimitText(notice.level, notice.total, notice.limit)}</span>
      <button onClick={(e) => onManage(e.currentTarget)}>管理画板</button>
      <button className="link" aria-label="关闭用量提醒" onClick={usage.dismissNotice}>关闭</button>
    </div>
  );
}
