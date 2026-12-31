// 更新说明：把 docs/release/changelog.md 解析为顶层致谢与按版本倒序的结构。
// 格式从严：版本列表前可选写一行「感谢反馈：…」，一级标题只能是版本号（新在前、不重复），二级标题只能是 新增 / 改进 / 修复（同版本内不重复），
// 其余只允许「- 」列表与 HTML 注释；任何不符都抛错并指出行号，由守护测试在日常验证时发现，页面上只降级为提示、不显示乱码。

import contributorThanksPolicy from "../../../../contracts/contributor-thanks.json" with { type: "json" };
import unicodeCaseFolding from "../../../../contracts/unicode-case-folding.json" with { type: "json" };
import unicodeContributorProps from "../../../../contracts/unicode-contributor-props.json" with { type: "json" };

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

// 名单分隔符的唯一声明：静态行拆分与弹窗条目分隔共用此常量，不再在正则或组件里重复手写。
export const THANKS_SEPARATOR = "、";
// 实时单名上限与边缘分隔符由 contracts/contributor-thanks.json 唯一声明，Go 经 //go:embed 消费，避免前后端配置漂移。
const MAX_THANKS_NAME_RUNES = contributorThanksPolicy.max_runes;
const THANKS_EDGE_SET = new Set(Array.from(contributorThanksPolicy.edge_separators, (ch) => ch.codePointAt(0)!));
// 不可见码点与非成形连字的上下文判定共用 contracts/unicode-contributor-props.json（Unicode 17.0.0 固定表），
// 与 Go contracts.CleanContributorName 逐条对齐，不依赖 Node/Go 运行时 Unicode 版本。
interface ThanksIndicContext {
  readonly viramas: readonly number[];
  readonly nuktas: readonly number[];
  readonly consonants: readonly (readonly number[])[];
  readonly pre_virama_zwj?: boolean;
}

const THANKS_FLAGS = unicodeContributorProps.flags;
const THANKS_PROP_INTERVALS = unicodeContributorProps.intervals;
const THANKS_INDIC_CONTEXTS: readonly ThanksIndicContext[] = unicodeContributorProps.indic_contexts;
const THANKS_PRE_VIRAMA_ZWJ_CONTEXTS = THANKS_INDIC_CONTEXTS.filter((ctx) => ctx.pre_virama_zwj);
const THANKS_CURSIVE_MASK = THANKS_FLAGS.joining_left | THANKS_FLAGS.joining_right | THANKS_FLAGS.join_causing;
const THANKS_CAN_JOIN_LEFT = THANKS_FLAGS.joining_left | THANKS_FLAGS.join_causing;
const THANKS_CAN_JOIN_RIGHT = THANKS_FLAGS.joining_right | THANKS_FLAGS.join_causing;
const THANKS_JOIN_ZWNJ = 0x200c;
const THANKS_JOIN_ZWJ = 0x200d;
const THANKS_VS15 = 0xfe0e;
const THANKS_VS16 = 0xfe0f;
const THANKS_ENCLOSING_KEYCAP = 0x20e3;
const THANKS_BLACK_FLAG = 0x1f3f4;
const THANKS_TAGS = unicodeContributorProps.rgi_tag_sequences.map((sequence) => ({
  sequence, text: String.fromCodePoint(...sequence),
}));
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

// 规范等价无大小写去重键（与 Go contributorDedupKey 同构）：先 NFC 预组合以命中 U+0130→i 固定覆盖，
// 再按 Unicode D145 做 NFD→FoldCase→NFD，对齐 José/José、组合附加符规范序与希腊语 U+0345→ι，不引入 NFKC 兼容折叠且保留展示原文。
function thanksDedupKey(value: string): string {
  const folded = foldCase(value.normalize("NFC"));
  return foldCase(folded.normalize("NFD")).normalize("NFD");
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

function thanksJoiner(cp: number): boolean {
  return cp === THANKS_JOIN_ZWNJ || cp === THANKS_JOIN_ZWJ;
}

// 相邻的连字控制符互相阻断。只需留前两个，因为首个 ZWJ 仍可能形成 Indic 半形。
function thanksControlCandidate(cps: number[], cp: number): boolean {
  const n = cps.length;
  if (cp === THANKS_VS15 || cp === THANKS_VS16) return (thanksProp(cps[n - 1]) & THANKS_FLAGS.evs_base) !== 0;
  return thanksJoiner(cp) && (n < 2 || !thanksJoiner(cps[n - 1]) || !thanksJoiner(cps[n - 2]));
}

// 在原文中精确匹配 RGI，避免删除不可见字符后拼出伪造的旗帜。单独的标签字符一律略过。
function appendThanksBase(cps: number[], cp: number, value: string, offset: number): void {
  if (cp === THANKS_BLACK_FLAG) {
    const tag = THANKS_TAGS.find(({ text }) => value.startsWith(text, offset));
    if (tag) {
      cps.push(...tag.sequence);
      return;
    }
  }
  cps.push(cp);
}

// 超限后只需补足连写所依赖的最近右邻字。透明标记不能作 EVS 基字，后跟的选择符仍须忽略。
function thanksLookahead(cps: number[], value: string, start: number): void {
  let i = cps.length - 1;
  while (i >= 0 && (thanksProp(cps[i]) & THANKS_FLAGS.join_transparent) !== 0) i--;
  if (i < 0 || !thanksJoiner(cps[i])) return;
  for (let offset = start; offset < value.length;) {
    const cp = value.codePointAt(offset)!;
    if (thanksJoiner(cp)) return;
    if ((thanksProp(cp) & (THANKS_FLAGS.join_transparent | THANKS_FLAGS.ignorable)) === 0) {
      cps.push(cp);
      return;
    }
    offset += cp > 0xffff ? 2 : 1;
  }
}

// 实时昵称按不会被剔除的码点计数。静态致谢仅清理判空和比较键，不限长。
function collectThanksCodePoints(value: string, limit: number): number[] {
  const cps: number[] = [];
  let count = 0;
  let offset = 0;
  let pendingSpace = false;
  let attachable = false;
  for (const ch of value) {
    if (count > limit) {
      thanksLookahead(cps, value, offset);
      break;
    }
    const cp = ch.codePointAt(0)!;
    const props = thanksProp(cp);
    if ((props & THANKS_FLAGS.white_space) !== 0) {
      pendingSpace = cps.length > 0;
      attachable = false;
    } else if ((props & THANKS_FLAGS.ignorable) !== 0) {
      if (attachable && thanksControlCandidate(cps, cp)) cps.push(cp);
    } else if (canAppendThanksBase(cps, cp, props, attachable)) {
      if (pendingSpace) {
        cps.push(THANKS_ASCII_SPACE);
        pendingSpace = false;
        count++;
      }
      appendThanksBase(cps, cp, value, offset);
      count++;
      attachable = !THANKS_EDGE_SET.has(cp);
    }
    offset += ch.length;
  }
  return cps;
}

function canAppendThanksBase(cps: number[], cp: number, props: number, attachable: boolean): boolean {
  if ((props & THANKS_FLAGS.combining_mark) !== 0 && !attachable) return false;
  return cps.length > 0 || !THANKS_EDGE_SET.has(cp);
}

// 截断完整 keycap 时一并去掉被截断的 VS16，独立 ASCII EVS 仍然保留。
function truncateThanks(cps: number[], limit: number): number[] {
  if (cps[limit] === THANKS_ENCLOSING_KEYCAP && limit >= 2 && cps[limit - 1] === THANKS_VS16
      && (thanksProp(cps[limit - 2]) & THANKS_FLAGS.keycap_base) !== 0) limit--;
  while (limit > 0 && (thanksProp(cps[limit - 1]) & THANKS_FLAGS.emoji_tag_spec) !== 0) limit--;
  return cps.slice(0, limit);
}

// 向左跳过 skipMask 指定的透明码点，返回第一个剩余基字的完整属性掩码（没有则 0）。
function contributorBaseLeftProps(cps: number[], i: number, skipMask: number): number {
  for (let j = i - 1; j >= 0; j--) {
    const props = thanksProp(cps[j]);
    if ((props & skipMask) === 0) return props;
  }
  return 0;
}

// 向右跳过 skipMask 指定的透明码点，返回第一个剩余基字的完整属性掩码（没有则 0）。
function contributorBaseRightProps(cps: number[], i: number, skipMask: number): number {
  for (let j = i + 1; j < cps.length; j++) {
    const props = thanksProp(cps[j]);
    if ((props & skipMask) === 0) return props;
  }
  return 0;
}

function isIndicConsonant(ctx: ThanksIndicContext, cp: number): boolean {
  return ctx.consonants.some(([lo, hi]) => lo <= cp && cp <= hi);
}

// 同一文字系统内，virama 左侧必须是辅音，可带一个 Nukta。后置 ZWJ 可作词尾半形或 chillu。
function isThanksPostViramaJoin(cps: number[], i: number, joiner: number): boolean {
  if (i < 2) return false;
  const ctx = THANKS_INDIC_CONTEXTS.find(({ viramas }) => viramas.includes(cps[i - 1]));
  if (!ctx) return false;
  const base = ctx.nuktas.includes(cps[i - 2]) ? i - 3 : i - 2;
  if (base < 0 || !isIndicConsonant(ctx, cps[base])) return false;
  return joiner === THANKS_JOIN_ZWJ || (i + 1 < cps.length && isIndicConsonant(ctx, cps[i + 1]));
}

// Sinhala touching conjunct：辅音 + ZWJ + U+0DCA + 辅音（由配置表 pre_virama_zwj 声明）。
function isThanksPreViramaZwj(cps: number[], i: number): boolean {
  if (i + 2 >= cps.length) return false;
  const ctx = THANKS_PRE_VIRAMA_ZWJ_CONTEXTS.find(({ viramas }) => viramas.includes(cps[i + 1]));
  return ctx !== undefined && isIndicConsonant(ctx, cps[i - 1]) && isIndicConsonant(ctx, cps[i + 2]);
}

function isThanksIndicJoin(cps: number[], i: number, joiner: number): boolean {
  return isThanksPostViramaJoin(cps, i, joiner)
    || (joiner === THANKS_JOIN_ZWJ && isThanksPreViramaZwj(cps, i));
}

// Emoji ZWJ 序列按 UTS #51：右侧为 Extended_Pictographic；左侧须为 Extended_Pictographic、
// Extended_Pictographic + VS16，或 Emoji_Modifier_Base + Emoji_Modifier。
function isThanksEmojiJoin(cps: number[], i: number): boolean {
  if ((thanksProp(cps[i + 1]) & THANKS_FLAGS.extended_pictographic) === 0) return false;
  const prev = thanksProp(cps[i - 1]);
  if ((prev & THANKS_FLAGS.extended_pictographic) !== 0) return true;
  if (i < 2) return false;
  if ((prev & THANKS_FLAGS.vs16) !== 0) {
    return (thanksProp(cps[i - 2]) & THANKS_FLAGS.extended_pictographic) !== 0;
  }
  return (prev & THANKS_FLAGS.emoji_modifier) !== 0
    && (thanksProp(cps[i - 2]) & THANKS_FLAGS.emoji_modifier_base) !== 0;
}

// Unicode Chapter 9 连写 ZWJ：两侧最近非透明邻字都属于连写类型、原本不能直接相连，
// 且至少一侧有能连到 ZWJ（Type C）的字形变体才保留。
function isThanksCursiveZwj(cps: number[], i: number): boolean {
  const rightProps = contributorBaseRightProps(cps, i, THANKS_FLAGS.join_transparent);
  if ((rightProps & THANKS_CURSIVE_MASK) === 0) return false;
  const leftProps = contributorBaseLeftProps(cps, i, THANKS_FLAGS.join_transparent);
  if ((leftProps & THANKS_CURSIVE_MASK) === 0) return false;
  const leftCanJoin = (leftProps & THANKS_CAN_JOIN_LEFT) !== 0;
  const rightCanJoin = (rightProps & THANKS_CAN_JOIN_RIGHT) !== 0;
  if (leftCanJoin && rightCanJoin) return false;
  return (!leftCanJoin && (rightProps & THANKS_FLAGS.joining_right) !== 0)
    || (!rightCanJoin && (leftProps & THANKS_FLAGS.joining_left) !== 0);
}

// 连写 ZWNJ：两侧透明跳过后的邻字原本可直接连写，且至少一侧有会被断连改变的字形变体。
function isThanksCursiveZwnj(cps: number[], i: number): boolean {
  const rightProps = contributorBaseRightProps(cps, i, THANKS_FLAGS.join_transparent);
  if ((rightProps & THANKS_CAN_JOIN_RIGHT) === 0) return false;
  const leftProps = contributorBaseLeftProps(cps, i, THANKS_FLAGS.join_transparent);
  if ((leftProps & THANKS_CAN_JOIN_LEFT) === 0) return false;
  return (leftProps & THANKS_FLAGS.joining_left) !== 0 || (rightProps & THANKS_FLAGS.joining_right) !== 0;
}

// 连字控制符只有在同词内的成形语境才保留：Indic virama 辅音/词尾半形与 chillu；UTS #51 Emoji ZWJ；连写文字 ZWNJ 或 ZWJ。
// 前导、孤立、空白/分隔符相邻或夹在无成形作用的普通字符之间时一律移除。
function isThanksShapingJoin(cps: number[], i: number, joiner: number): boolean {
  if (i === 0) return false;
  if (isThanksIndicJoin(cps, i, joiner)) return true;
  if (i + 1 >= cps.length) return false;
  if (joiner === THANKS_JOIN_ZWJ) {
    return isThanksEmojiJoin(cps, i) || isThanksCursiveZwj(cps, i);
  }
  return isThanksCursiveZwnj(cps, i);
}

// 只有连字控制符依赖右侧上下文，截断后再次检查以移除悬挂的控制符。
function pruneThanksControls(cps: number[]): number[] {
  return cps.filter((cp, i) => !thanksJoiner(cp) || isThanksShapingJoin(cps, i, cp));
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
  let cps = trimThanksEdges(pruneThanksControls(collectThanksCodePoints(value, maxRunes ?? Infinity)));
  if (maxRunes !== null && cps.length > maxRunes) {
    cps = trimThanksEdges(pruneThanksControls(truncateThanks(cps, maxRunes)));
  }
  return cps.map((cp) => String.fromCodePoint(cp)).join("");
}

/** 实时贡献者清洗（与 Go contracts.CleanContributorName 共用限长、边缘分隔符、不可见码点清理与成形连字契约，保留昵称内部标点）。 */
export function cleanThanksName(value: string): string {
  return sanitizeThanksText(value, MAX_THANKS_NAME_RUNES);
}

/** 拆分静态名单，跳过空段并保留各条目的展示原文。 */
export function splitStaticThanks(staticThanks: string | null): string[] {
  const invisible = THANKS_FLAGS.white_space | THANKS_FLAGS.ignorable;
  return (staticThanks ?? "").split(THANKS_SEPARATOR).filter((part) => {
    for (const ch of part) {
      if ((thanksProp(ch.codePointAt(0)!) & invisible) === 0) return true;
    }
    return false;
  });
}

function parseStaticThanksEntries(staticThanks: string | null): { display: string; key: string }[] {
  const entries: { display: string; key: string }[] = [];
  for (const part of splitStaticThanks(staticThanks)) {
    const normalized = sanitizeThanksText(part, null);
    if (normalized === "") continue;
    // 去重键对已清理文本做规范等价无大小写归一化；不改写展示原文，也不把不同的内部标点（如「、」与「，」）视为等价。
    entries.push({ display: part, key: thanksDedupKey(normalized) });
  }
  return entries;
}

/** 合并静态与实时致谢为独立有序条目（空返回 null）：静态基线保留原名与静态优先，联网贡献者清洗去重后按序追加。
 *  供更新弹窗以独立语义/视觉边界与 <bdi> 双向隔离渲染，避免含内部「、」或 RTL 昵称在展示时发生边界混淆或视觉倒序。 */
export function mergeThanksEntries(staticThanks: string | null, liveContributors: readonly string[]): string[] | null {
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
  for (const cleaned of liveEntries) append(cleaned, thanksDedupKey(cleaned));
  return merged;
}

/** @public 合并静态与实时致谢并以 `、` 拼接（空返回 null），满足规格字符串合同。 */
export function mergeThanks(staticThanks: string | null, liveContributors: readonly string[]): string | null {
  const entries = mergeThanksEntries(staticThanks, liveContributors);
  return entries ? entries.join(THANKS_SEPARATOR) : null;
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
