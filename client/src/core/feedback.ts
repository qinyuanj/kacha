// 反馈能力的共享契约：界面显示中文，提交与 Go 直连服务只认稳定英文 code。
// Go 侧 desktop/internal/feedbackservice 的对应常量由 packaging/tests/test_feedback_contract_sync.py 机械核对。
export const FEEDBACK_MAX_SCREENSHOTS = 5;
export const FEEDBACK_MAX_SCREENSHOT_BYTES = 10 * 1024 * 1024;

export const FEEDBACK_CATEGORIES = [
  { code: "bug", label: "缺陷" },
  { code: "feature", label: "需求" },
  { code: "suggestion", label: "建议" },
  { code: "other", label: "其他" },
] as const;

/** 预览、复制与回执里仍然给用户看中文标签，不把内部 code 露出来。 */
export function feedbackCategoryLabel(code: string): string {
  return FEEDBACK_CATEGORIES.find((item) => item.code === code)?.label ?? code;
}

/** 失败文案的客户端单一来源；与 Go feedbackservice 的 Message* 常量逐字一致。 */
export const FEEDBACK_FAILURE_MESSAGES = {
  unreachable: "Gitea 不可达，请稍后再试",
  unauthorized: "Gitea token 无效或权限不足",
  rejected: "Gitea 提交失败，请稍后再试",
  invalid: "反馈内容不合法，请修改后重试",
  too_large: "反馈内容过大，请精简后重试",
  duplicate: "刚刚已提交过，请勿重复提交。",
  unavailable: "反馈暂不可用",
} as const;

/** 预览只说明授权去向，不展示 token 值。 */
export const FEEDBACK_TOKEN_NOTICE = "将使用本机 Gitea 授权提交此反馈";

/** 预览/发送前必须已完成本机授权：缺授权时界面给出的明确提示（单一来源）。 */
export const FEEDBACK_AUTH_REQUIRED = "请先完成 Gitea 一键授权再预览或发送";

/** 预览里说明 token 的权限范围：只说用途，不展开实现（#216 项3）。 */
export const FEEDBACK_TOKEN_SCOPE = "权限限于读取本人账号 ID 与名称，以及对 kacha-feedback 建 issue、评论、打标签与上传附件";

/** 反馈回执状态的稳定 code 与中文文案；与 Go feedbackservice 的状态常量由同步测试机械核对。 */
export const FEEDBACK_STATUS_LABELS = {
  queued: "排队处理中",
  needs_info: "待补充信息",
  promoted: "已转入研发",
  released: "已发布",
  wontfix: "暂不处理",
  closed: "已关闭",
} as const;

export type FeedbackStatusCode = keyof typeof FEEDBACK_STATUS_LABELS;

export function feedbackStatusLabel(code: string): string {
  return FEEDBACK_STATUS_LABELS[code as FeedbackStatusCode] ?? FEEDBACK_STATUS_LABELS.queued;
}

/** 回执读取失败时的温和提示；与 Go MessageReadFailed 逐字一致。 */
export const FEEDBACK_READ_FAILED = "反馈回执暂时无法加载，请稍后重试";
export const FEEDBACK_NOT_FOUND = "反馈不存在或已不可见";
