// 更新内容弹窗 E2E 的受控致谢与版本文案：只撑开窄窗口布局，不读取会随发版变化的正式更新说明。
import { GROUP_TITLES, THANKS_PREFIX } from "../src/core/changelog";

export const CONTROLLED_THANKS_BASELINE = "可控基线画师";
export const CONTROLLED_RELEASE_MARK = "受控版本长文案";
export const CONTROLLED_RELEASE_COUNT = 6;
export const CONTROLLED_CURRENT_VERSION = `0.0.${CONTROLLED_RELEASE_COUNT}`;
export const CONTROLLED_RTL_FIRST = "علي";
export const CONTROLLED_RTL_SECOND = "بدر";
export const CONTROLLED_CONTRIBUTORS = [
  CONTROLLED_RTL_FIRST,
  CONTROLLED_RTL_SECOND,
  ...Array.from({ length: 46 }, (_, index) => `反馈画师${String(index + 1).padStart(2, "0")}`),
];
export const CONTROLLED_CONTRIBUTOR_FIRST = CONTROLLED_CONTRIBUTORS[0];
export const CONTROLLED_CONTRIBUTOR_LAST = CONTROLLED_CONTRIBUTORS[CONTROLLED_CONTRIBUTORS.length - 1];

const sentence = "这是一段用于验证窄窗口版本正文能够独立滚动到末尾的足够长测试说明，不依赖正式更新日志。";
// 三组标题取自生产解析器的同一词汇表；条数只为撑开窄窗口布局。
const groupPlan = [[GROUP_TITLES[0], 3], [GROUP_TITLES[1], 3], [GROUP_TITLES[2], 2]] as const;

function controlledRelease(index: number): string {
  const version = `0.0.${index}`;
  const lines = [`# ${version}`];
  for (const [group, count] of groupPlan) {
    lines.push(`## ${group}`);
    for (let n = 1; n <= count; n += 1) lines.push(`- ${CONTROLLED_RELEASE_MARK} ${version} ${group} ${n}：${sentence}`);
  }
  return lines.join("\n");
}

// 受控版本按新在前排列，直接通过 ChangelogDialog 的 markdown 参数注入。
export const CONTROLLED_CHANGELOG = [
  `${THANKS_PREFIX}${CONTROLLED_THANKS_BASELINE}`,
  "",
  ...Array.from({ length: CONTROLLED_RELEASE_COUNT }, (_, offset) => controlledRelease(CONTROLLED_RELEASE_COUNT - offset)),
].join("\n");
