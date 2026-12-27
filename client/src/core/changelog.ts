// 更新说明：把 docs/release/changelog.md 解析为顶层致谢与按版本倒序的结构。
// 格式从严：版本列表前可选写一行「感谢反馈：…」，一级标题只能是版本号（新在前、不重复），二级标题只能是 新增 / 改进 / 修复（同版本内不重复），
// 其余只允许「- 」列表与 HTML 注释；任何不符都抛错并指出行号，由守护测试在日常验证时发现，页面上只降级为提示、不显示乱码。

import contributorThanksPolicy from "../../../contracts/contributor-thanks.json" with { type: "json" };
import unicodeCaseFolding from "../../../contracts/unicode-case-folding.json" with { type: "json" };

export type ChangelogGroupTitle = "新增" | "改进" | "修复";

export interface ChangelogItem {
  text: string;
  /** 改变操作习惯的条目；text 已去掉「注意：」前缀。 */
  notice: boolean;
}

export interface ChangelogGroup {
  title: ChangelogGroupTitle;
  items: ChangelogItem[];
}

export interface ChangelogVersion {
  version: string;
  groups: ChangelogGroup[];
}

export interface ChangelogDocument {
  thanks: string | null;
  versions: ChangelogVersion[];
}

export const NOTICE_PREFIX = "注意：";
export const THANKS_PREFIX = "感谢反馈：";
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const HEADING = /^(#+)\s+(.*)$/;
export const GROUP_TITLES: readonly string[] = ["新增", "改进", "修复"] satisfies ChangelogGroupTitle[];

/** 新用户（没有记录）不显示，由调用方直接记下当前版本；记录与当前版本不同才显示。 */
export function shouldShowUpdateNotice(currentVersion: string, lastSeenVersion?: string): boolean {
  return lastSeenVersion !== undefined && lastSeenVersion !== currentVersion;
}

const THANKS_SEPARATOR = "、";
// 展示层呈现约定：名单分隔继续用「、」；实时昵称内部原标点与完整姓名一律保留，不拆分、不替换字符。
// 仅当实时昵称含内部「、」（会与名单分隔符混淆）或含 ASCII 双引号（需保护同款引号语义）时，
// 才在展示时用 JSON 字符串字面量加引号（同时转义内部引号与反斜杠）；静态分段仍按原文展示。
const THANKS_LIVE_NEEDS_QUOTING = /[、"]/u;
// 实时单名上限、边缘分隔符与保留连字控制符（ZWNJ/ZWJ）由 contracts/contributor-thanks.json 唯一声明，Go 经 //go:embed 消费，避免前后端配置漂移。
const MAX_THANKS_NAME_RUNES = contributorThanksPolicy.max_runes;
const escapeCharClass = (chars: string): string => chars.replace(/[\\\]^-]/g, "\\$&");
const THANKS_EDGE_CLASS = escapeCharClass(contributorThanksPolicy.edge_separators);
const THANKS_JOIN_CONTROLS_CLASS = escapeCharClass(contributorThanksPolicy.preserved_join_controls);
const THANKS_EDGE_SEPARATORS = new RegExp(`^[${THANKS_EDGE_CLASS}]+|[${THANKS_EDGE_CLASS}]+$`, "gu");
// 与 Go 保持一致的 Unicode White_Space / Cc / Cf 次序：先移除非 White_Space 且非保留连字（ZWNJ/ZWJ）的 Cc/Cf（含 U+FEFF、双向控制），
// 再把 Unicode White_Space（含 U+0085、不含 U+FEFF）折叠为单空格；仅剩边缘分隔符与连字控制符时判空。
const THANKS_INVISIBLE = new RegExp(`(?![\\p{White_Space}${THANKS_JOIN_CONTROLS_CLASS}])[\\p{Cc}\\p{Cf}]`, "gu");
const THANKS_EMPTY_OR_JOIN_ONLY = new RegExp(`^[${THANKS_EDGE_CLASS}${THANKS_JOIN_CONTROLS_CLASS}]*$`, "u");
const THANKS_WHITESPACE = /\p{White_Space}+/gu;

function buildCaseFoldMap(table: {
  ranges: readonly (readonly number[])[];
  singles: readonly (readonly number[])[];
}): ReadonlyMap<number, number> {
  const map = new Map<number, number>();
  for (const [start, end, step, delta] of table.ranges) {
    for (let cp = start; cp <= end; cp += step) map.set(cp, cp + delta);
  }
  for (const [from, to] of table.singles) map.set(from, to);
  return map;
}

// 固定版本 Unicode 17.0.0 大小写折叠表（含 U+0130→i），与 Go contracts.FoldCase 共用同一份数据；
// 未列入码点保持原样，不退回运行时版本相关的 String.prototype.toLowerCase。
const CASE_FOLD_MAP = buildCaseFoldMap(unicodeCaseFolding);

function foldCase(value: string): string {
  let out = "";
  for (const ch of value) {
    const mapped = CASE_FOLD_MAP.get(ch.codePointAt(0)!);
    out += mapped === undefined ? ch : String.fromCodePoint(mapped);
  }
  return out;
}

/** 未限长的致谢文本清理：供静态比较/判空与实时清洗共用，不裁切长度、不重写静态展示原文。 */
function sanitizeThanksText(value: string): string {
  const compact = value
    .replace(THANKS_INVISIBLE, "")
    .replace(THANKS_WHITESPACE, " ")
    .replace(THANKS_EDGE_SEPARATORS, "");
  return THANKS_EMPTY_OR_JOIN_ONLY.test(compact) ? "" : compact;
}

/** 实时贡献者清洗（与 Go cleanContributorName 共用限长、边缘分隔符与连字保留契约，保留昵称内部标点）。 */
export function cleanThanksName(value: string): string {
  const compact = sanitizeThanksText(value);
  const trimmed = Array.from(compact).slice(0, MAX_THANKS_NAME_RUNES).join("").replace(THANKS_EDGE_SEPARATORS, "");
  return THANKS_EMPTY_OR_JOIN_ONLY.test(trimmed) ? "" : trimmed;
}

function formatLiveThanksDisplay(cleaned: string): string {
  return THANKS_LIVE_NEEDS_QUOTING.test(cleaned) ? JSON.stringify(cleaned) : cleaned;
}

// 去重键只对已清理文本做固定版本 Unicode 大小写折叠；不把不同的内部标点（如「、」与「，」）视为等价。
function thanksKey(normalized: string): string {
  return foldCase(normalized);
}

function parseStaticThanksEntries(staticThanks: string | null): { display: string; key: string }[] {
  const entries: { display: string; key: string }[] = [];
  for (const part of (staticThanks ?? "").split(THANKS_SEPARATOR)) {
    const normalized = sanitizeThanksText(part);
    if (normalized === "") continue;
    entries.push({
      display: part,
      key: thanksKey(normalized),
    });
  }
  return entries;
}

/** 更新弹窗的致谢合并：静态基线保留原名与静态优先，联网贡献者清洗、展示转义与去重后按序追加；无可用实时条目时保留合法静态原文。 */
export function mergeThanks(staticThanks: string | null, liveContributors: readonly string[]): string | null {
  const baseline = parseStaticThanksEntries(staticThanks);
  const liveEntries = liveContributors.map(cleanThanksName).filter((name) => name !== "");
  // 实时端口离线、超时、异常或无可用实时条目时，原样保留合法静态基线；仅空白/控制/格式符的静态名单判空。
  if (liveEntries.length === 0) return baseline.length > 0 ? staticThanks : null;

  const merged: string[] = [];
  const seen = new Set<string>();
  const append = (display: string, key: string): void => {
    if (seen.has(key)) return;
    seen.add(key);
    merged.push(display);
  };
  for (const entry of baseline) append(entry.display, entry.key);
  for (const cleaned of liveEntries) append(formatLiveThanksDisplay(cleaned), thanksKey(cleaned));
  return merged.join(THANKS_SEPARATOR);
}

type VersionParts = [number, number, number];

function versionParts(value: string): VersionParts | null {
  const match = VERSION.exec(value);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
}

function compareParts(a: VersionParts, b: VersionParts): number {
  for (let k = 0; k < 3; k++) if (a[k] !== b[k]) return a[k] - b[k];
  return 0;
}

function compareVersions(a: string, b: string): number {
  return compareParts(versionParts(a)!, versionParts(b)!);
}

/** 弹窗只看当前及更早版本；dev 等不可比较的产品版本显示已收录说明，不标当前版本。 */
export function visibleReleases(releases: ChangelogVersion[], currentVersion: string): ChangelogVersion[] {
  const current = versionParts(currentVersion);
  if (!current) return releases;
  return releases.filter((release) => {
    const parts = versionParts(release.version);
    return parts !== null && compareParts(parts, current) <= 0;
  });
}

/** 解析到一半的进展：原文行、顶层致谢、已认下的版本、当前版本与当前组（都带行号，留给收尾时报错），以及未闭合注释的起始行。 */
interface ParseProgress {
  lines: string[];
  thanks: string | null;
  versions: ChangelogVersion[];
  version: { value: ChangelogVersion; line: number } | null;
  group: { value: ChangelogGroup; line: number } | null;
  commentLine: number;
}

function fail(progress: ParseProgress, lineNo: number, why: string): never {
  throw new Error(`更新说明格式错误：第 ${lineNo} 行${why}：${progress.lines[lineNo - 1].trim()}`);
}

/** 收尾一层：开着的这一层必须已经写进内容（空组、没有任何组的版本都算格式错误），返回清空后的状态。 */
function closed<T>(level: { value: T; line: number } | null, isEmpty: (value: T) => boolean,
                   progress: ParseProgress, why: string): null {
  if (level && isEmpty(level.value)) fail(progress, level.line, why);
  return null;
}

/** 换组或换版本前先收掉当前组。 */
function closeGroup(progress: ParseProgress): void {
  progress.group = closed(progress.group, (group) => group.items.length === 0, progress, "的组没有条目");
}

function closeVersion(progress: ParseProgress): void {
  closeGroup(progress);
  progress.version = closed(progress.version, (version) => version.groups.length === 0, progress, "的版本没有任何组");
}

/** HTML 注释整段不算内容；返回这一行是否已被注释吃掉。 */
function inComment(progress: ParseProgress, line: string, lineNo: number): boolean {
  if (progress.commentLine) {
    if (line.endsWith("-->")) progress.commentLine = 0;
    return true;
  }
  if (!line.startsWith("<!--")) return false;
  if (!line.endsWith("-->")) progress.commentLine = lineNo;
  return true;
}

/** 一级标题开一个新版本：版本号严格是 x.y.z，且比上一个旧。 */
function openVersion(progress: ParseProgress, value: string, lineNo: number): void {
  if (!VERSION.test(value)) fail(progress, lineNo, "的一级标题不是版本号");
  const previous = progress.versions[progress.versions.length - 1];
  if (previous) {
    const order = compareVersions(value, previous.version);
    if (order === 0) fail(progress, lineNo, "的版本重复");
    if (order > 0) fail(progress, lineNo, "的版本没有按新在前排列");
  }
  closeVersion(progress);
  const entry: ChangelogVersion = { version: value, groups: [] };
  progress.versions.push(entry);
  progress.version = { value: entry, line: lineNo };
}

/** 二级标题在当前版本下开一个组：组名只认三种，同一版本内不许重复。 */
function openGroup(progress: ParseProgress, title: string, lineNo: number): void {
  const version = progress.version;
  if (!version) fail(progress, lineNo, "的组不在任何版本下");
  if (!GROUP_TITLES.includes(title)) fail(progress, lineNo, "的组名不是 新增 / 改进 / 修复");
  if (version.value.groups.some((group) => group.title === title)) fail(progress, lineNo, "的组在同一版本内重复");
  closeGroup(progress);
  const entry: ChangelogGroup = { title: title as ChangelogGroupTitle, items: [] };
  version.value.groups.push(entry);
  progress.group = { value: entry, line: lineNo };
}

/** 「- 」条目进当前组；「注意：」开头的是改变操作习惯的条目，正文去掉前缀。 */
function addItem(progress: ParseProgress, line: string, lineNo: number): void {
  const group = progress.group;
  if (!group) fail(progress, lineNo, "的条目不在任何组下");
  const text = line.slice(1).trim();
  const notice = text.startsWith(NOTICE_PREFIX);
  const body = notice ? text.slice(NOTICE_PREFIX.length).trim() : text;
  if (body === "") fail(progress, lineNo, "的条目为空");
  group.value.items.push({ text: body, notice });
}

/** 顶层致谢只能出现在所有版本之前，最多一行且名单不能为空。 */
function readThanks(progress: ParseProgress, line: string, lineNo: number): void {
  if (progress.versions.length > 0) fail(progress, lineNo, "的致谢只能写在版本列表之前");
  if (progress.thanks !== null) fail(progress, lineNo, "的致谢重复");
  const names = line.slice(THANKS_PREFIX.length).trim();
  if (names === "") fail(progress, lineNo, "的致谢名单为空");
  progress.thanks = names;
}

function readHeading(progress: ParseProgress, line: string, lineNo: number): boolean {
  const heading = HEADING.exec(line);
  if (!heading) return false;
  const [, hashes, title] = heading;
  if (hashes === "#") openVersion(progress, title.trim(), lineNo);
  else if (hashes === "##") openGroup(progress, title.trim(), lineNo);
  else fail(progress, lineNo, "不是版本标题、组标题或「- 」条目");
  return true;
}

/** 一行归一类：注释、空行、顶层致谢、一级标题、二级标题、条目，都不是就报错。 */
function readLine(progress: ParseProgress, raw: string, lineNo: number): void {
  const line = raw.trim();
  if (inComment(progress, line, lineNo) || line === "") return;
  if (line.startsWith(THANKS_PREFIX)) return readThanks(progress, line, lineNo);
  if (readHeading(progress, line, lineNo)) return;
  if (line === "-" || line.startsWith("- ")) return addItem(progress, line, lineNo);
  fail(progress, lineNo, "不是版本标题、组标题或「- 」条目");
}

export function parseChangelog(markdown: string): ChangelogDocument {
  const progress: ParseProgress = {
    lines: markdown.split(/\r?\n/),
    thanks: null,
    versions: [],
    version: null,
    group: null,
    commentLine: 0,
  };
  progress.lines.forEach((line, index) => readLine(progress, line, index + 1));
  if (progress.commentLine) fail(progress, progress.commentLine, "的 HTML 注释没有闭合");
  closeVersion(progress);
  return { thanks: progress.thanks, versions: progress.versions };
}
