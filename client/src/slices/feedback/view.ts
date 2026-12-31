// 反馈与诊断视图的纯展示规则：输入原始值与只读上下文，输出规格、预览文案与回执展示文本（零 DOM、零 I/O）。
import {
  FEEDBACK_FAILURE_MESSAGES as FEEDBACK_MESSAGES,
  FEEDBACK_MAX_SCREENSHOT_BYTES as MAX_SCREENSHOT_BYTES,
  feedbackCategoryLabel,
} from "../../core/feedback";
import type {
  DiagnosticsOutcome, FeedbackAttachment, FeedbackAuthStatus, FeedbackKind, FeedbackOutcome, FeedbackSpec,
} from "./ports";
import { redactFeedbackText } from "./redaction";

const IMAGE_TYPES = ['image/png', 'image/jpeg'];

export type FeedbackTab = 'submit' | 'mine';

export interface FeedbackSpecInput {
  title: string;
  category: string;
  body: string;
  version: string;
  build: string;
  boardName: string;
  screenshots: FeedbackAttachment[];
  diagnosticsPack: FeedbackAttachment | null;
}

export function feedbackBoardName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1)?.replace(/\.ugcboard\.json$/i, '') ?? '';
}

export function formatSystemLabel(userAgent: string): string {
  if (/Windows|Win32|Win64/i.test(userAgent)) return 'Windows';
  if (/Mac OS X|Macintosh|darwin/i.test(userAgent)) return 'macOS';
  if (/Linux/i.test(userAgent)) return 'Linux';
  return userAgent.trim() ? '桌面系统' : '未知系统';
}

export function formatVersionLabel(version: string, build: string): string {
  return build && build !== version ? `${version}（${build}）` : version;
}

export function feedbackMessage(outcome: FeedbackOutcome): string {
  if (outcome.kind === 'duplicate' && outcome.number) return `刚刚已提交过 #${outcome.number}，请勿重复提交。`;
  return FEEDBACK_MESSAGES[outcome.kind as Exclude<FeedbackKind, 'ok'>];
}

export function feedbackSubmitterLabel(auth: Pick<FeedbackAuthStatus, 'user_id' | 'user_name'>): string {
  if (auth.user_id && auth.user_name?.trim()) return `${auth.user_name.trim()}（ID: ${auth.user_id}）`;
  return '当前 Gitea 授权账号';
}

export function feedbackClipboardText(spec: FeedbackSpec, submitter: string): string {
  return [
    `标题：${spec.title || '（无）'}`,
    `分类：${feedbackCategoryLabel(spec.category)}`,
    `正文：${spec.body}`,
    `版本：${formatVersionLabel(spec.version, spec.build)}`,
    `系统：${formatSystemLabel(spec.os)}`,
    `当前画板：${spec.board_name || '（未打开画板）'}`,
    `提交者：${submitter}`,
    `截图：${spec.screenshots?.length ? spec.screenshots.map((a) => a.name).join('、') : '（无）'}`,
    `诊断包：${spec.diagnostics_pack?.name ?? '（未附带）'}`,
  ].join('\n');
}

export function feedbackSpecOf(input: FeedbackSpecInput, userAgent: string): FeedbackSpec {
  return {
    title: redactFeedbackText(input.title.trim()),
    category: input.category,
    body: redactFeedbackText(input.body.trim()),
    version: input.version,
    build: input.build,
    os: userAgent,
    board_name: feedbackBoardName(input.boardName),
    ...(input.screenshots.length ? { screenshots: input.screenshots } : {}),
    ...(input.diagnosticsPack ? { diagnostics_pack: input.diagnosticsPack } : {}),
  };
}

export function feedbackAttachmentSummary(screenshots: FeedbackAttachment[], diagnosticsPack: FeedbackAttachment | null): string {
  const shotSummary = screenshots.length ? `截图 ${screenshots.length} 张（${screenshots.map((a) => a.name).join('、')}）` : '截图 0 张（无）';
  return [shotSummary, `诊断包 ${diagnosticsPack?.name ?? '未附带'}`].join('；');
}

export function feedbackModalClass(tab: FeedbackTab): string {
  return tab === 'mine' ? 'modal feedback-modal-wide' : 'modal';
}

export function feedbackDismiss(sending: boolean, onClose: () => void): (() => void) | undefined {
  return sending ? undefined : onClose;
}

export function screenshotError(file: File): string | null {
  if (!IMAGE_TYPES.includes(file.type)) return `截图 ${file.name} 只支持 PNG/JPG 格式，请转换格式后重试`;
  if (file.size > MAX_SCREENSHOT_BYTES) return `截图 ${file.name} 超过 10MB，请压缩后重试`;
  return null;
}

export function diagnosticsMessageOf(outcome: DiagnosticsOutcome): string {
  if (outcome.kind === 'saved') return `诊断包已保存（${outcome.bytes} 字节）`;
  if (outcome.kind === 'cancelled') return '已取消导出诊断包';
  return outcome.message;
}

export function isSafeHttpUrl(value: string): boolean {
  try {
    const url = new URL(value);
    return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname);
  } catch {
    return false;
  }
}
