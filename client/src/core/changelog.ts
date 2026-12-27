// 更新说明：把 docs/release/changelog.md 解析为顶层致谢与按版本倒序的结构。
// 格式从严：版本列表前可选写一行「感谢反馈：…」，一级标题只能是版本号（新在前、不重复），二级标题只能是 新增 / 改进 / 修复（同版本内不重复），
// 其余只允许「- 」列表与 HTML 注释；任何不符都抛错并指出行号，由守护测试在日常验证时发现，页面上只降级为提示、不显示乱码。

import contributorThanksPolicy from "../../../contracts/contributor-thanks.json" with { type: "json" };
import unicodeCaseFolding from "../../../contracts/unicode-case-folding.json" with { type: "json" };
import unicodeContributorProps from "../../../contracts/unicode-contributor-props.json" with { type: "json" };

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
// 仅当实时昵称含内部「、」（会与名单分隔符混淆）时，才在展示时用 JSON 字符串字面量加引号；
// 不含「、」的昵称（包括含 ASCII 双引号或反斜杠的普通昵称）原样展示，不额外引入转义符号；静态分段仍按原文展示。
const THANKS_LIVE_NEEDS_QUOTING = /、/u;
// 实时单名上限与边缘分隔符由 contracts/contributor-thanks.json 唯一声明，Go 经 //go:embed 消费，避免前后端配置漂移。
const MAX_THANKS_NAME_RUNES = contributorThanksPolicy.max_runes;
const THANKS_EDGE_SET = new Set(Array.from(contributorThanksPolicy.edge_separators, (ch) => ch.codePointAt(0)!));
// 不可见码点与非成形连字的上下文判定共用 contracts/unicode-contributor-props.json（Unicode 17.0.0 固定表），
// 与 Go contracts.CleanContributorName 逐条对齐，不依赖 Node/Go 运行时 Unicode 版本。
const THANKS_FLAGS = unicodeContributorProps.flags;
const THANKS_PROP_INTERVALS = unicodeContributorProps.intervals;
const THANKS_EMOJI_TRAILER_MASK = THANKS_FLAGS.emoji_modifier | THANKS_FLAGS.combining_mark | THANKS_FLAGS.vs16;
const THANKS_JOIN_ZWNJ = 0x200c;
const THANKS_JOIN_ZWJ = 0x200d;
const THANKS_VS16 = 0xfe0f;
const THANKS_ENCLOSING_KEYCAP = 0x20e3;
const THANKS_ASCII_SPACE = 0x20;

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

/** 固定版本 Unicode 17.0.0 码点属性查询（二分查找紧凑区间表），与 Go contributorProp 共用同一份数据。 */
function thanksProp(cp: number): number {
  let lo = 0;
  let hi = THANKS_PROP_INTERVALS.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const [start, end, mask] = THANKS_PROP_INTERVALS[mid];
    if (cp < start) hi = mid - 1;
    else if (cp > end) lo = mid + 1;
    else return mask;
  }
  return 0;
}

// 首遍扫描时处理 Cc/Cf/Default_Ignorable：只有紧跟可附着基字的 ZWJ/ZWNJ 或 VS16 才暂存给第二遍做上下文判定。
function appendThanksIgnorable(cps: number[], cp: number, attachable: boolean): boolean {
  if (!attachable) return false;
  if (cp === THANKS_VS16) {
    cps.push(cp);
    return true;
  }
  if (cp === THANKS_JOIN_ZWNJ || cp === THANKS_JOIN_ZWJ) {
    cps.push(cp);
    return false;
  }
  return true;
}

// 首遍扫描：White_Space 折叠为单空格；移除 Cc/Cf/Cs/Co/Cn 与 Default_Ignorable；丢弃无基字可附着的组合标记。
function collectThanksCodePoints(value: string): number[] {
  const cps: number[] = [];
  let pendingSpace = false;
  let attachable = false;
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    const props = thanksProp(cp);
    if ((props & THANKS_FLAGS.white_space) !== 0) {
      if (cps.length > 0) pendingSpace = true;
      attachable = false;
    } else if ((props & THANKS_FLAGS.ignorable) !== 0) {
      attachable = appendThanksIgnorable(cps, cp, attachable);
    } else if ((props & THANKS_FLAGS.combining_mark) === 0 || attachable) {
      if (pendingSpace) {
        cps.push(THANKS_ASCII_SPACE);
        pendingSpace = false;
      }
      cps.push(cp);
      attachable = !THANKS_EDGE_SET.has(cp);
    }
  }
  return cps;
}

// 只有非默认 Emoji 呈现的 VS16 基字，或后接 U+20E3 的 ASCII keycap 基字，才保留 U+FE0F。
function isThanksVs16Attached(cps: number[], i: number): boolean {
  const prevProps = thanksProp(cps[i - 1]);
  if ((prevProps & THANKS_FLAGS.vs16_base) !== 0) return true;
  return (prevProps & THANKS_FLAGS.keycap_base) !== 0 && cps[i + 1] === THANKS_ENCLOSING_KEYCAP;
}

// 向左跳过 skipMask 指定的透明码点，判断第一个剩余基字是否带有 baseMask 中的属性。
function hasThanksBaseLeft(cps: number[], i: number, skipMask: number, baseMask: number): boolean {
  for (let j = i - 1; j >= 0; j--) {
    const props = thanksProp(cps[j]);
    if ((props & skipMask) === 0) return (props & baseMask) !== 0;
  }
  return false;
}

function isThanksIndicJoin(cps: number[], i: number): boolean {
  return (thanksProp(cps[i - 1]) & THANKS_FLAGS.virama) !== 0
    && (thanksProp(cps[i + 1]) & THANKS_FLAGS.indic_follow) !== 0;
}

function isThanksEmojiJoin(cps: number[], i: number): boolean {
  return (thanksProp(cps[i + 1]) & THANKS_FLAGS.extended_pictographic) !== 0
    && hasThanksBaseLeft(cps, i, THANKS_EMOJI_TRAILER_MASK, THANKS_FLAGS.extended_pictographic);
}

function isThanksCursiveJoin(cps: number[], i: number): boolean {
  return (thanksProp(cps[i + 1]) & THANKS_FLAGS.joining_right) !== 0
    && hasThanksBaseLeft(cps, i, THANKS_FLAGS.nonspacing_mark, THANKS_FLAGS.joining_left);
}

// 连字控制符只有在以下成形语境才保留：Indic virama 后接辅音/元音；Emoji ZWJ 序列；左右连写字母之间的 ZWNJ。
// 前导、尾随、孤立、空白相邻或夹在无成形作用的普通字符之间时一律移除。
function isThanksShapingJoin(cps: number[], i: number, joiner: number): boolean {
  if (i === 0 || i + 1 >= cps.length) return false;
  if (isThanksIndicJoin(cps, i)) return true;
  return joiner === THANKS_JOIN_ZWJ ? isThanksEmojiJoin(cps, i) : isThanksCursiveJoin(cps, i);
}

function keepThanksControl(cps: number[], i: number): boolean {
  const cp = cps[i];
  if (cp === THANKS_VS16) return i > 0 && isThanksVs16Attached(cps, i);
  if (cp === THANKS_JOIN_ZWNJ || cp === THANKS_JOIN_ZWJ) return isThanksShapingJoin(cps, i, cp);
  return true;
}

/** 第二遍：按上下文剔除不成形的 VS16 与连字控制符，在截断前后各执行一次以清除切口处的悬挂控制符。 */
function pruneThanksControls(cps: number[]): number[] {
  return cps.filter((_, i) => keepThanksControl(cps, i));
}

function trimThanksEdges(cps: number[]): number[] {
  let lo = 0;
  let hi = cps.length;
  while (lo < hi && THANKS_EDGE_SET.has(cps[lo])) lo++;
  while (hi > lo && THANKS_EDGE_SET.has(cps[hi - 1])) hi--;
  return cps.slice(lo, hi);
}

/** 未限长的致谢文本清理：供静态比较/判空与实时清洗共用，不裁切长度、不重写静态展示原文。 */
function sanitizeThanksText(value: string, maxRunes: number | null): string {
  let cps = trimThanksEdges(pruneThanksControls(collectThanksCodePoints(value)));
  if (maxRunes !== null && cps.length > maxRunes) {
    cps = trimThanksEdges(pruneThanksControls(cps.slice(0, maxRunes)));
  }
  return cps.map((cp) => String.fromCodePoint(cp)).join("");
}

/** 实时贡献者清洗（与 Go contracts.CleanContributorName 共用限长、边缘分隔符、不可见码点清理与成形连字契约，保留昵称内部标点）。 */
export function cleanThanksName(value: string): string {
  return sanitizeThanksText(value, MAX_THANKS_NAME_RUNES);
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
    const normalized = sanitizeThanksText(part, null);
    if (normalized === "") continue;
    entries.push({
      display: part,
      key: thanksKey(normalized),
    });
  }
  return entries;
}

/** 更新弹窗的致谢合并：静态基线保留原名与静态优先，联网贡献者清洗、展示转义与去重后按序追加；纯函数无论实时列表是否为空都按同一规则清理并去重静态项。 */
export function mergeThanks(staticThanks: string | null, liveContributors: readonly string[]): string | null {
  const baseline = parseStaticThanksEntries(staticThanks);
  const liveEntries = liveContributors.map(cleanThanksName).filter((name) => name !== "");
  if (baseline.length === 0 && liveEntries.length === 0) return null;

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
