import { useEffect, useRef, useState } from 'react';
import type { DiagnosticsPackOutcome, FeedbackAttachment, FeedbackAuthStatus, FeedbackKind, FeedbackOutcome, FeedbackSpec } from '../shell/port';
import { FEEDBACK_AUTH_REQUIRED, FEEDBACK_CATEGORIES, FEEDBACK_FAILURE_MESSAGES as FEEDBACK_MESSAGES, FEEDBACK_MAX_SCREENSHOT_BYTES as MAX_SCREENSHOT_BYTES, FEEDBACK_MAX_SCREENSHOTS as MAX_SCREENSHOTS, FEEDBACK_TOKEN_NOTICE, FEEDBACK_TOKEN_SCOPE, feedbackCategoryLabel } from '../core/feedback';
import { useShell } from './shell';
import { CloseIcon } from './icons';
import { useFeedbackAuth } from './useFeedbackAuth';
import { useFeedbackReceipts, type FeedbackReceiptsControl } from './useFeedbackReceipts';
import { FeedbackMineView } from './FeedbackMineView';
import { closeOnBackdrop, useModalFocus } from './useModalFocus';

const IMAGE_TYPES = ['image/png', 'image/jpeg'];

const HIDDEN_MARK = '<已隐藏>';
const CLIENT_MARK = '[REDACTED]';
const URL_SCHEME = /https?:\/\//gi;
const URL_SCHEME_AT = /^https?:\/\//i;
const URL_STOP_CHAR = /[\s"<>\\，。；！？、（）【】《》]/;
const AUTHORITY_DELIM = /[/?#]/;
const URL_CREDENTIAL_PREFIX = /\b(?:api[_-]?key|gateway[_-]?key|token|secret|authorization|bearer)\s*[:=]\s*["']?$|\bbearer\s+["']?$/i;
const TRAILING_CLOSE_PARENS = /\)*$/;
const URL_PLACEHOLDER = /\{\{SECRET_[A-Za-z0-9_]+\}\}/gi;
const URL_TOKEN = /(?:sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|[0-9a-f]{40})/gi;
const SENSITIVE_QUERY_PARAMS = new Set([
  'api_key', 'apikey', 'gateway_key', 'gatewaykey', 'token', 'access_token', 'refresh_token', 'id_token',
  'secret', 'client_secret', 'authorization', 'bearer', 'key', 'password', 'passwd',
]);

type UrlSection = 'path' | 'query' | 'fragment';
type UrlTokenKind = 'raw' | 'authority' | 'param';

interface UrlToken {
  kind: UrlTokenKind;
  start: number;
  end: number;
  eq: number;
}

interface UrlLexState {
  i: number;
  section: UrlSection;
  quote: string;
  paramStart: number;
  rawStart: number;
  eq: number;
}

function decodeParamName(name: string): string {
  try {
    return decodeURIComponent(name);
  } catch {
    return name;
  }
}

function isSensitiveParamName(rawName: string): boolean {
  const normalized = decodeParamName(rawName).toLowerCase().replace(/-/g, '_');
  return SENSITIVE_QUERY_PARAMS.has(normalized);
}

function isUrlStopChar(ch: string): boolean {
  return URL_STOP_CHAR.test(ch);
}

function isListUrlSeparator(text: string, index: number): boolean {
  return (text[index] === ',' || text[index] === ';') && URL_SCHEME_AT.test(text.slice(index + 1));
}

function scanAuthorityEnd(text: string, schemeEnd: number): number {
  let i = schemeEnd;
  while (i < text.length) {
    if (text.startsWith(HIDDEN_MARK, i)) {
      i += HIDDEN_MARK.length;
    } else if (isUrlStopChar(text[i]) || AUTHORITY_DELIM.test(text[i]) || isListUrlSeparator(text, i)) {
      break;
    } else {
      i += 1;
    }
  }
  return i;
}

// 唯一的 URL 词法扫描器：authority、path、query、fragment、参数边界与引号状态都在这里一次决定，
// 下游只消费词法 token 做替换，不再二次按 # 或 & 用另一套引号规则切字符串。
function pushSpan(st: UrlLexState, tokens: UrlToken[], kind: UrlTokenKind, start: number, end: number, eq: number): void {
  tokens.push({ kind: 'raw', start: st.rawStart, end: start, eq: -1 });
  tokens.push({ kind, start, end, eq });
  st.rawStart = end;
}

function pushParamToken(st: UrlLexState, tokens: UrlToken[], end: number): void {
  pushSpan(st, tokens, 'param', st.paramStart, end, st.eq);
}

function nextUrlSection(section: UrlSection, ch: string): UrlSection {
  if (ch === '#') return 'fragment';
  if (section === 'path' && ch === '?') return 'query';
  return section;
}

function consumeQuoted(text: string, st: UrlLexState): void {
  if (text[st.i] === st.quote) st.quote = '';
  st.i += 1;
}

function isSensitiveValueStart(text: string, st: UrlLexState): boolean {
  return st.section !== 'path' && st.eq >= 0 && st.i === st.eq + 1 && isSensitiveParamName(text.slice(st.paramStart, st.eq));
}

function tryOpenQuote(text: string, st: UrlLexState): boolean {
  if (!isSensitiveValueStart(text, st)) return false;
  const ch = text[st.i];
  if (ch !== '"' && ch !== "'") return false;
  if (text.indexOf(ch, st.i + 1) > st.i) st.quote = ch;
  st.i += 1;
  return true;
}

function consumeUrlChar(text: string, st: UrlLexState): void {
  if (st.section !== 'path' && text[st.i] === '=' && st.eq < 0) st.eq = st.i;
  st.i += 1;
}

function changeSection(text: string, st: UrlLexState, tokens: UrlToken[]): boolean {
  const next = nextUrlSection(st.section, text[st.i]);
  if (next === st.section) return false;
  if (st.section === 'query') pushParamToken(st, tokens, st.i);
  st.section = next;
  st.paramStart = st.i + 1;
  st.eq = -1;
  st.i += 1;
  return true;
}

function breakOnAmp(ch: string, st: UrlLexState, tokens: UrlToken[]): boolean {
  if (st.section === 'path') return false;
  if (ch !== '&') return false;
  pushParamToken(st, tokens, st.i);
  st.paramStart = st.i + 1;
  st.eq = -1;
  st.i += 1;
  return true;
}

function stepStructural(text: string, st: UrlLexState, tokens: UrlToken[]): 'stop' | 'done' | 'more' {
  if (tryOpenQuote(text, st)) return 'done';
  if (isUrlStopChar(text[st.i]) || isListUrlSeparator(text, st.i)) return 'stop';
  if (changeSection(text, st, tokens)) return 'done';
  if (breakOnAmp(text[st.i], st, tokens)) return 'done';
  return 'more';
}

function lexUrl(text: string, start: number): { end: number; tokens: UrlToken[] } {
  const schemeEnd = text.indexOf('://', start) + 3;
  const authEnd = scanAuthorityEnd(text, schemeEnd);
  const tokens: UrlToken[] = [{ kind: 'raw', start, end: schemeEnd, eq: -1 }];
  const st: UrlLexState = { i: authEnd, section: 'path', quote: '', paramStart: authEnd, rawStart: schemeEnd, eq: -1 };
  pushSpan(st, tokens, 'authority', schemeEnd, authEnd, -1);
  while (st.i < text.length) {
    if (st.quote !== '') {
      consumeQuoted(text, st);
    } else if (text.startsWith(HIDDEN_MARK, st.i)) {
      st.i += HIDDEN_MARK.length;
    } else {
      const action = stepStructural(text, st, tokens);
      if (action === 'stop') break;
      if (action === 'more') consumeUrlChar(text, st);
    }
  }
  if (st.section !== 'path') pushParamToken(st, tokens, st.i);
  tokens.push({ kind: 'raw', start: st.rawStart, end: st.i, eq: -1 });
  return { end: st.i, tokens };
}

function isRedactedMarker(value: string): boolean {
  return value === HIDDEN_MARK || value === CLIENT_MARK;
}

function redactUrlAuthority(authority: string): string {
  const at = authority.lastIndexOf('@');
  if (at < 0) return authority;
  const userInfo = authority.slice(0, at);
  if (isRedactedMarker(userInfo)) return authority;
  return `${HIDDEN_MARK}${authority.slice(at)}`;
}

function redactUrlAt(text: string, start: number): { end: number; output: string } {
  const lexed = lexUrl(text, start);
  const rendered = lexed.tokens.map((t) => renderUrlToken(text, t)).join('');
  return { end: lexed.end, output: redactEmbeddedSecrets(rendered) };
}

function redactNestedUrls(value: string): string {
  let out = '';
  let cursor = 0;
  for (const match of value.matchAll(URL_SCHEME)) {
    const start = match.index!;
    if (start < cursor) continue;
    const span = redactUrlAt(value, start);
    out += value.slice(cursor, start) + span.output;
    cursor = span.end;
  }
  return cursor === 0 ? value : out + value.slice(cursor);
}

function renderParam(text: string, token: UrlToken): string {
  if (token.eq < 0) return text.slice(token.start, token.end);
  const name = text.slice(token.start, token.eq);
  const value = text.slice(token.eq + 1, token.end);
  if (value === '') return text.slice(token.start, token.end);
  if (/[?/]/.test(name) || !isSensitiveParamName(name)) return `${name}=${redactNestedUrls(value)}`;
  const closing = TRAILING_CLOSE_PARENS.exec(value)![0];
  const core = value.slice(0, value.length - closing.length);
  if (isRedactedMarker(core)) return text.slice(token.start, token.end);
  return `${name}=${HIDDEN_MARK}${closing}`;
}

function renderUrlToken(text: string, token: UrlToken): string {
  if (token.kind === 'authority') return redactUrlAuthority(text.slice(token.start, token.end));
  if (token.kind === 'param') return renderParam(text, token);
  return text.slice(token.start, token.end);
}

function isAsciiWordChar(ch: string): boolean {
  return /[A-Za-z0-9_]/.test(ch);
}

function redactEmbeddedSecrets(text: string): string {
  const withoutPlaceholder = text.replace(URL_PLACEHOLDER, HIDDEN_MARK);
  return withoutPlaceholder.replace(URL_TOKEN, (match, offset: number, full: string) =>
    isAsciiWordChar(full.slice(offset - 1, offset)) || isAsciiWordChar(full.slice(offset + match.length, offset + match.length + 1))
      ? match
      : HIDDEN_MARK);
}

const PATH_STOP = /[\s"<>|*?，。；,;！？、（）【】《》:：]/u;
const PATH_OPEN_BRACKET = /[([{]/;
const PATH_STOP_OR_CLOSE = /[\s"<>|*?，。；,;！？、（）【】《》:：)\]}]/u;
const PATH_QUOTE_CONTINUE = /['\\/]/;
const PATH_BRACKET_OPEN: Record<string, string> = { "]": "[", ")": "(", "}": "{" };
const PATH_CONTINUATION = /[\p{L}\p{N}\p{M}_.~\\/-]/u;
const PATH_WORD_CHAR = /[\p{L}\p{N}\p{M}_]/u;
const PATH_CREDENTIAL_BOUNDARY = /^(?:(?:api[_-]?key|gateway[_-]?key|token|secret|authorization|bearer)\s*[:=]|bearer\s+\S)/i;
const PATH_HEAD_DRIVE = /^[A-Za-z]:[\\/]/;
const KNOWN_UNIX_ROOT = /^\/(?:Users|home|tmp|var|mnt|opt|etc|usr|root|srv|private|Volumes|media|run|proc|dev|bin|sbin|lib)(?:\/|$)/;

function isClosingSingleQuote(text: string, quoteIndex: number): boolean {
  const next = text[quoteIndex + 1];
  if (!next || next === "'") return true;
  for (let j = quoteIndex + 1; j < text.length; j += 1) {
    const ch = text[j];
    if (PATH_STOP_OR_CLOSE.test(ch)) return true;
    if (PATH_QUOTE_CONTINUE.test(ch)) return false;
  }
  return true;
}

function startsPathHead(text: string, index: number): boolean {
  if (index >= text.length) return false;
  let j = index;
  const ch = text[j];
  if (ch === "(" || ch === "[" || ch === "{" || ch === "'") j += 1;
  if (j >= text.length) return false;
  const rest = text.slice(j);
  return PATH_HEAD_DRIVE.test(rest) || rest.startsWith("\\\\");
}

function isPathHardBoundary(text: string, closeIndex: number): boolean {
  const next = closeIndex + 1;
  if (next >= text.length) return false;
  return PATH_CREDENTIAL_BOUNDARY.test(text.slice(next)) || startsPathHead(text, next);
}

function isPathFieldBoundary(text: string, closeIndex: number): boolean {
  const next = closeIndex + 1;
  if (next >= text.length) return true;
  const ch = text[next];
  if (PATH_STOP.test(ch)) return true;
  if (ch === ")" || ch === "]" || ch === "}") return true;
  return isPathHardBoundary(text, closeIndex);
}

function stepPathBracket(text: string, index: number, ch: string, brackets: string[]): boolean {
  if (PATH_OPEN_BRACKET.test(ch)) {
    brackets.push(ch);
    return true;
  }
  const expected = PATH_BRACKET_OPEN[ch];
  if (!expected) return true;
  const matched = brackets.length > 0 && brackets[brackets.length - 1] === expected;
  if (isPathHardBoundary(text, index) || (!matched && isPathFieldBoundary(text, index))) return false;
  if (matched) brackets.pop();
  return true;
}

function scanPathEnd(text: string, start: number, prefix: string): number {
  const brackets: string[] = [];
  let i = start;
  while (i < text.length) {
    const ch = text[i];
    if (PATH_STOP.test(ch)) break;
    if (ch === "'" && prefix === "'" && isClosingSingleQuote(text, i)) break;
    if (!stepPathBracket(text, i, ch, brackets)) break;
    i += 1;
  }
  return i;
}

function previousChar(text: string, index: number): string {
  if (index <= 0) return "";
  const code = text.charCodeAt(index - 1);
  if (code >= 0xdc00 && code <= 0xdfff && index >= 2) return text.slice(index - 2, index);
  return text[index - 1];
}

function findMatchingOpenBracket(text: string, closeIndex: number, open: string, close: string): number {
  let depth = 0;
  for (let i = closeIndex; i >= 0; i -= 1) {
    const ch = text[i];
    if (ch === close) depth += 1;
    else if (ch === open) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function openBracketPredecessorKind(text: string, openIndex: number): "slash" | "word" | "other" {
  const prev = previousChar(text, openIndex);
  if (prev === "/" || prev === "\\") return "slash";
  return PATH_WORD_CHAR.test(prev) ? "word" : "other";
}

function closingBracketStartsUnixPath(text: string, slashIndex: number, token: string): boolean {
  const close = text[slashIndex - 1];
  const openIndex = findMatchingOpenBracket(text, slashIndex - 1, PATH_BRACKET_OPEN[close], close);
  if (openIndex < 0) return true;
  const inside = text.slice(openIndex + 1, slashIndex - 1);
  if (inside === "" || inside.includes("[REDACTED]")) return true;
  if (inside.includes(HIDDEN_MARK) || inside.includes("<本地路径>")) return false;
  const pred = openBracketPredecessorKind(text, openIndex);
  if (pred !== "other") return pred === "word";
  return PATH_STOP.test(inside) || KNOWN_UNIX_ROOT.test(token);
}

function precededByRedactionMarker(text: string, index: number): boolean {
  const before = text.slice(0, index);
  return before.endsWith('<已隐藏>') || before.endsWith('<本地路径>') || before.endsWith('[REDACTED]');
}

function redactRegexPaths(text: string, pattern: RegExp, headLength: number): string {
  let out = "";
  let last = 0;
  for (const match of text.matchAll(pattern)) {
    const prefixStart = match.index!;
    if (prefixStart < last) continue;
    const prefix = match[1];
    const pathStart = prefixStart + prefix.length;
    const pathEnd = scanPathEnd(text, pathStart + headLength, prefix);
    if (pathEnd <= pathStart + headLength) continue;
    out += text.slice(last, prefixStart) + prefix + "<本地路径>";
    last = pathEnd;
  }
  return out + text.slice(last);
}

function tryUnixPathEnd(text: string, slashIndex: number): number {
  if (precededByRedactionMarker(text, slashIndex)) return -1;
  const prev = previousChar(text, slashIndex);
  if (prev && PATH_CONTINUATION.test(prev)) return -1;
  const end = scanPathEnd(text, slashIndex, prev);
  if (end <= slashIndex + 1) return -1;
  if (prev in PATH_BRACKET_OPEN && !closingBracketStartsUnixPath(text, slashIndex, text.slice(slashIndex, end))) return -1;
  return end;
}

function redactUnixPaths(text: string): string {
  let out = "";
  let last = 0;
  let i = 0;
  while (i < text.length) {
    const end = text[i] === "/" ? tryUnixPathEnd(text, i) : -1;
    if (end < 0) { i += 1; continue; }
    out += text.slice(last, i) + "<本地路径>";
    last = end;
    i = end;
  }
  return out + text.slice(last);
}

function redactNonUrlText(segment: string): string {
  return redactUnixPaths(
    redactRegexPaths(
      redactRegexPaths(segment, /(^|[^A-Za-z])([A-Za-z]:[\\/])/g, 3),
      /(^|[^\\])(\\\\)/g,
      2,
    ),
  )
    .replace(/\{\{SECRET_[A-Za-z0-9_]+\}\}/gi, HIDDEN_MARK)
    .replace(/(?:sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})/g, HIDDEN_MARK)
    .replace(/\b[0-9a-f]{40}\b/gi, HIDDEN_MARK)
    .replace(/\b(?:authorization\s*[:=]\s*)?bearer\s+(\S+)/gi, (match, value: string) => (isRedactedMarker(value) ? match : HIDDEN_MARK))
    .replace(/(?:api[_-]?key|gateway[_-]?key|token|secret|authorization|bearer)\s*[:=]\s*("[^"]+"|'[^']+'|\S+)/gi, (match, value: string) =>
      isRedactedMarker(value) ? match : HIDDEN_MARK);
}

export function redactFeedbackText(text: string): string {
  let out = '';
  let cursor = 0;
  for (const match of text.matchAll(URL_SCHEME)) {
    const start = match.index!;
    if (start < cursor) continue;
    const segment = text.slice(cursor, start);
    const span = redactUrlAt(text, start);
    out += redactNonUrlText(segment);
    out += URL_CREDENTIAL_PREFIX.test(segment) ? HIDDEN_MARK : span.output;
    cursor = span.end;
  }
  return out + redactNonUrlText(text.slice(cursor));
}

export function feedbackBoardName(path: string): string {
  const parts = path.split(/[\\/]/).filter(Boolean);
  return parts.at(-1)?.replace(/\.ugcboard\.json$/i, '') ?? '';
}

function feedbackMessage(outcome: FeedbackOutcome): string {
  if (outcome.kind === 'duplicate' && outcome.number) return `刚刚已提交过 #${outcome.number}，请勿重复提交。`;
  return FEEDBACK_MESSAGES[outcome.kind as Exclude<FeedbackKind, 'ok'>];
}

export function formatSystemLabel(userAgent: string): string {
  if (/Windows|Win32|Win64/i.test(userAgent)) return 'Windows';
  if (/Mac OS X|Macintosh|darwin/i.test(userAgent)) return 'macOS';
  if (/Linux/i.test(userAgent)) return 'Linux';
  return userAgent.trim() ? '桌面系统' : '未知系统';
}

function formatVersionLabel(version: string, build: string): string {
  return build && build !== version ? `${version}（${build}）` : version;
}

export function feedbackSubmitterLabel(auth: Pick<FeedbackAuthStatus, 'user_id' | 'user_name'>): string {
  if (auth.user_id && auth.user_name?.trim()) return `${auth.user_name.trim()}（ID: ${auth.user_id}）`;
  return '当前 Gitea 授权账号';
}

function feedbackClipboardText(spec: FeedbackSpec, submitter: string): string {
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

function isFailure(outcome: FeedbackOutcome): boolean {
  return !outcome.ok;
}

function screenshotError(file: File): string | null {
  if (!IMAGE_TYPES.includes(file.type)) return `截图 ${file.name} 只支持 PNG/JPG 格式，请转换格式后重试`;
  if (file.size > MAX_SCREENSHOT_BYTES) return `截图 ${file.name} 超过 10MB，请压缩后重试`;
  return null;
}

async function attachmentOf(file: File): Promise<FeedbackAttachment> {
  let bytes: Uint8Array;
  if (typeof file.arrayBuffer === 'function') {
    bytes = new Uint8Array(await file.arrayBuffer());
  } else {
    bytes = await new Promise<Uint8Array>((resolve, reject) => {
      const reader = new FileReader();
      reader.onerror = () => reject(new Error('读取截图失败'));
      reader.onload = () => resolve(new Uint8Array(reader.result as ArrayBuffer));
      reader.readAsArrayBuffer(file);
    });
  }
  let binary = '';
  for (let i = 0; i < bytes.length; i += 8192) {
    binary += String.fromCharCode(...bytes.subarray(i, i + 8192));
  }
  return { name: file.name, content_type: file.type, data: btoa(binary) };
}

export interface FeedbackDialogProps {
  version: string;
  build: string;
  boardName: string;
  onClose(): void;
  /** 工作台共享的回执状态；省略时弹窗自行建立本地状态。 */
  receipts?: FeedbackReceiptsControl;
}

type FeedbackStep = 'form' | 'preview' | 'receipt';
type Setter<T> = (next: T | ((current: T) => T)) => void;

interface FeedbackSpecInput {
  title: string;
  category: string;
  body: string;
  version: string;
  build: string;
  boardName: string;
  screenshots: FeedbackAttachment[];
  diagnosticsPack: FeedbackAttachment | null;
}

function feedbackSpecOf(input: FeedbackSpecInput): FeedbackSpec {
  return {
    title: redactFeedbackText(input.title.trim()),
    category: input.category,
    body: redactFeedbackText(input.body.trim()),
    version: input.version,
    build: input.build,
    os: navigator.userAgent,
    board_name: feedbackBoardName(input.boardName),
    ...(input.screenshots.length ? { screenshots: input.screenshots } : {}),
    ...(input.diagnosticsPack ? { diagnostics_pack: input.diagnosticsPack } : {}),
  };
}

async function addScreenshots(files: File[], current: FeedbackAttachment[], setScreenshots: Setter<FeedbackAttachment[]>, setAttachmentError: Setter<string>): Promise<void> {
  if (files.length === 0) return;
  if (current.length + files.length > MAX_SCREENSHOTS) {
    setAttachmentError('最多 5 张截图，请删掉多余的再添加');
    return;
  }
  for (const file of files) {
    const error = screenshotError(file);
    if (error) {
      setAttachmentError(error);
      return;
    }
  }
  const added = await Promise.all(files.map(attachmentOf));
  setScreenshots((items) => [...items, ...added].slice(0, MAX_SCREENSHOTS));
  setAttachmentError('');
}

async function pickScreenshots(port: ReturnType<typeof useShell>, add: (files: File[]) => Promise<void>, setAttachmentError: Setter<string>): Promise<void> {
  try {
    await add(await port.media.pickImages(true));
  } catch {
    setAttachmentError('选择截图失败，请重新选择 PNG/JPG 图片');
  }
}

async function pasteScreenshots(event: React.ClipboardEvent, add: (files: File[]) => Promise<void>): Promise<void> {
  const files = Array.from(event.clipboardData?.files ?? []);
  if (files.length === 0 && event.clipboardData?.items) {
    for (const item of Array.from(event.clipboardData.items)) {
      const file = item.getAsFile?.();
      if (file) files.push(file);
    }
  }
  if (files.length === 0) return;
  event.preventDefault();
  await add(files);
}

async function toggleDiagnostics(port: ReturnType<typeof useShell>, pressed: boolean, setPack: Setter<FeedbackAttachment | null>, setAttachmentError: Setter<string>): Promise<void> {
  if (!pressed) {
    setPack(null);
    setAttachmentError('');
    return;
  }
  const result: DiagnosticsPackOutcome = await port.ui.diagnosticsPack();
  if (result.kind === 'failed') {
    setPack(null);
    setAttachmentError(result.message || '诊断包生成失败，请重试');
    return;
  }
  setPack({ name: result.name, content_type: result.contentType, data: result.data });
  setAttachmentError('');
}

async function sendFeedback(port: ReturnType<typeof useShell>, request: FeedbackSpec, sending: boolean, setSending: Setter<boolean>, setOutcome: Setter<FeedbackOutcome | null>, setStep: Setter<FeedbackStep>, setSubmittedSpec: Setter<FeedbackSpec | null>, onSent?: (outcome: FeedbackOutcome) => void): Promise<void> {
  if (sending) return;
  setSending(true);
  setSubmittedSpec(request);
  try {
    const result = await port.feedback.send(request);
    setOutcome(result);
    setStep('receipt');
    onSent?.(result);
  } finally {
    setSending(false);
  }
}

interface FeedbackFormProps {
  title: string; setTitle: Setter<string>;
  category: string; setCategory: Setter<string>;
  body: string; setBody: Setter<string>;
  auth: FeedbackAuthStatus; authBusy: boolean; authUrl: string; authMessage: string; onAuthStart(): void;
  screenshots: FeedbackAttachment[]; setScreenshots: Setter<FeedbackAttachment[]>;
  diagnosticsPack: FeedbackAttachment | null; attachmentError: string;
  onPick(): void; onToggleDiagnostics(pressed: boolean): void;
  onClose(): void; onPreview(): void;
}

interface FeedbackAuthRowProps {
  auth: FeedbackAuthStatus; busy: boolean; url: string; message: string; onStart(): void;
}

function FeedbackAuthRow(props: FeedbackAuthRowProps) {
  return (
    <div className='form-row feedback-auth'>
      {props.auth.authorized ? (
        <span className='form-row-hint'>
          {props.auth.user_name && props.auth.user_id
            ? `将以 ${props.auth.user_name}（ID: ${props.auth.user_id}）的身份提交反馈。`
            : '已完成授权，将以 Gitea 账号身份提交反馈。'}
        </span>
      ) : (
        <>
          <button type='button' onClick={props.onStart} disabled={props.busy || props.auth.pending}>{props.auth.pending ? '等待授权…' : '一键授权 Gitea'}</button>
          <span className='form-row-hint'>授权凭据仅保存在本机，用于直接提交反馈。</span>
          {(props.message || props.auth.message) && <span className='form-error modal-foot-note' role='alert'>{props.message || props.auth.message}</span>}
          {props.url && <a href={props.url} target='_blank' rel='noreferrer'>打开授权页面</a>}
        </>
      )}
    </div>
  );
}

function FeedbackForm(props: FeedbackFormProps) {
  return (
    <>
      <label className='form-row'>
        <span className='form-row-label'>标题（可选）</span>
        <input value={props.title} onChange={(event) => props.setTitle(event.target.value)} />
      </label>
      <label className='form-row'>
        <span className='form-row-label'>分类</span>
        <select value={props.category} onChange={(event) => props.setCategory(event.target.value)}>{FEEDBACK_CATEGORIES.map((item) => <option key={item.code} value={item.code}>{item.label}</option>)}</select>
      </label>
      <label className='form-row'>
        <span className='form-row-label'>正文</span>
        <textarea value={props.body} onChange={(event) => props.setBody(event.target.value)} rows={8} />
      </label>
      <FeedbackAuthRow auth={props.auth} busy={props.authBusy} url={props.authUrl} message={props.authMessage} onStart={props.onAuthStart} />
      <div className='form-row feedback-pick-row'>
        <span className='form-row-label'>截图（可粘贴，0–5 张 PNG/JPG，单张 ≤10MB）</span>
        <button type='button' onClick={props.onPick}>选择截图</button>
      </div>
      {props.screenshots.length > 0 && (
        <ul className='feedback-attachments'>
          {props.screenshots.map((shot, index) => (
            <li className='feedback-attachment' key={`${shot.name}-${index}`}>
              <span className='feedback-attachment-name'>{shot.name}</span>
              <button className='feedback-attachment-remove' type='button' aria-label={`移除 ${shot.name}`} onClick={() => props.setScreenshots((items) => items.filter((_, i) => i !== index))}>移除</button>
            </li>
          ))}
        </ul>
      )}
      <div className='form-row feedback-actions'>
        <button type='button' aria-pressed={props.diagnosticsPack !== null} onClick={() => props.onToggleDiagnostics(props.diagnosticsPack === null)}>
          {props.diagnosticsPack ? '取消附带脱敏诊断包' : '附带脱敏诊断包'}
        </button>
        <span className='form-row-hint'>仅版本、平台、运行状态与脱敏日志；不含密钥、凭据、主机名或画板内容。</span>
      </div>
      {props.attachmentError && <div className='form-alert form-alert-error' role='alert'>{props.attachmentError}</div>}
      <div className='modal-foot'>
        {!props.auth.authorized && <span className='form-error modal-foot-note' role='alert'>{FEEDBACK_AUTH_REQUIRED}</span>}
        <button onClick={props.onClose}>取消</button>
        <button className='primary' onClick={props.onPreview} disabled={!props.body.trim() || !props.auth.authorized}>预览</button>
      </div>
    </>
  );
}

interface FeedbackPreviewProps {
  title: string; setTitle: Setter<string>;
  category: string; setCategory: Setter<string>;
  body: string; setBody: Setter<string>;
  spec: FeedbackSpec; submitter: string; attachmentSummary: string;
  sending: boolean; onBack(): void; onClose(): void; onSend(): void;
}

function FeedbackPreview(props: FeedbackPreviewProps) {
  return (
    <>
      <div className='feedback-preview'>
        {/* 可编辑控件一律绑定原始值：绑脱敏值会让用户看到「<已隐藏>」，一编辑又把原文写回 state，
            输入框随即回弹（#229 复审必修 1）。 */}
        <label className='form-row'>
          <span className='form-row-label'>标题（可选）</span>
          <input value={props.title} onChange={(event) => props.setTitle(event.target.value)} />
        </label>
        <label className='form-row'>
          <span className='form-row-label'>分类</span>
          <select value={props.category} onChange={(event) => props.setCategory(event.target.value)}>{FEEDBACK_CATEGORIES.map((item) => <option key={item.code} value={item.code}>{item.label}</option>)}</select>
        </label>
        <label className='form-row'>
          <span className='form-row-label'>正文（可修改）</span>
          <textarea value={props.body} onChange={(event) => props.setBody(event.target.value)} rows={6} />
        </label>
        <div className='feedback-preview-submit feedback-summary'>
          <p className='feedback-preview-heading'>将要提交的内容（已脱敏，不可在此修改）</p>
          <p className='feedback-line'>标题：{props.spec.title || '（无）'}</p>
          <p className='feedback-line'>分类：{feedbackCategoryLabel(props.spec.category)}</p>
          <p className='feedback-line'>正文：{props.spec.body}</p>
          <p className='feedback-preview-meta'>附带环境信息：版本 {formatVersionLabel(props.spec.version, props.spec.build)}、系统 {formatSystemLabel(props.spec.os)}、当前画板 {props.spec.board_name || '（未打开画板）'}；只含画板名字，不含路径或密钥。</p>
          <p className='feedback-token-notice'>{FEEDBACK_TOKEN_NOTICE}</p>
          <p className='feedback-token-scope'>{FEEDBACK_TOKEN_SCOPE}</p>
          <p className='feedback-line'>提交者：{props.submitter}</p>
          <p className='feedback-line'>附件摘要：{props.attachmentSummary}。</p>
        </div>
      </div>
      <div className='modal-foot'>
        <button disabled={props.sending} onClick={props.onBack}>返回修改</button>
        <button disabled={props.sending} onClick={props.onClose}>取消</button>
        <button className='primary' disabled={props.sending} onClick={props.onSend}>确认发送</button>
      </div>
    </>
  );
}

interface FeedbackSuccessProps { outcome: FeedbackOutcome; onClose(): void; }

function FeedbackSuccess({ outcome, onClose }: FeedbackSuccessProps) {
  return (
    <>
      <div className='feedback-receipt'>
        <p className='feedback-receipt-title'>已提交 {outcome.number ? <a href={outcome.url} target='_blank' rel='noreferrer'>#{outcome.number}</a> : ''}</p>
        {outcome.url && <p className='feedback-url'>{outcome.url}</p>}
      </div>
      <div className='modal-foot'>
        <button className='primary' onClick={onClose}>关闭</button>
      </div>
    </>
  );
}

interface FeedbackFailureProps {
  outcome: FeedbackOutcome; copied: boolean; sending: boolean;
  onClose(): void; onEditAgain(): void; onCopy(): void; onRetry(): void; onReauth(): void;
}

function FeedbackFailure(props: FeedbackFailureProps) {
  return (
    <>
      <div className='form-alert form-alert-error' role='alert'><p>{feedbackMessage(props.outcome)}</p></div>
      {props.outcome.url && (
        <p className='feedback-return-link'>返回链接：<a href={props.outcome.url} target='_blank' rel='noreferrer'>{props.outcome.number ? `#${props.outcome.number}` : '查看反馈'}</a></p>
      )}
      <div className='modal-foot'>
        <button onClick={props.onClose}>关闭</button>
        <button onClick={props.onEditAgain}>返回修改</button>
        <button disabled={props.copied} onClick={props.onCopy}>{props.copied ? '已复制内容' : '复制内容'}</button>
        {props.outcome.kind === 'unauthorized'
          ? <button className='primary' disabled={props.sending} onClick={props.onReauth}>重新授权 Gitea</button>
          : props.outcome.kind !== 'duplicate' && <button className='primary' disabled={props.sending} onClick={props.onRetry}>重试</button>}
      </div>
    </>
  );
}

interface FeedbackReceiptProps {
  outcome: FeedbackOutcome; copied: boolean; sending: boolean;
  onClose(): void; onEditAgain(): void; onCopy(): void; onRetry(): void; onReauth(): void;
}

function FeedbackReceipt(props: FeedbackReceiptProps) {
  if (isFailure(props.outcome)) return <FeedbackFailure {...props} />;
  return <FeedbackSuccess outcome={props.outcome} onClose={props.onClose} />;
}


type FeedbackTab = 'submit' | 'mine';

function feedbackAttachmentSummary(screenshots: FeedbackAttachment[], diagnosticsPack: FeedbackAttachment | null): string {
  const shotSummary = screenshots.length ? `截图 ${screenshots.length} 张（${screenshots.map((a) => a.name).join('、')}）` : '截图 0 张（无）';
  return [shotSummary, `诊断包 ${diagnosticsPack?.name ?? '未附带'}`].join('；');
}

function feedbackModalClass(tab: FeedbackTab): string {
  return tab === 'mine' ? 'modal feedback-modal-wide' : 'modal';
}

function feedbackDismiss(sending: boolean, onClose: () => void): (() => void) | undefined {
  return sending ? undefined : onClose;
}

function refreshAfterSend(result: FeedbackOutcome, activate: () => void, refresh: (force?: boolean) => Promise<void>): void {
  if (result.ok) {
    activate();
    void refresh(true);
  }
}

function useFeedbackDialogTab(initialUnread: number, authorized: boolean, sending: boolean, activate: () => void, refresh: (force?: boolean) => Promise<void>) {
  const [tab, setTab] = useState<FeedbackTab>(() => initialUnread > 0 ? 'mine' : 'submit');
  const [touched, setTouched] = useState(false);
  const wasAuthorized = useRef(authorized);
  useEffect(() => {
    if (authorized && !wasAuthorized.current) {
      activate();
      void refresh(false);
    }
    wasAuthorized.current = authorized;
  }, [authorized, activate, refresh]);
  useEffect(() => {
    if (!touched && initialUnread > 0) setTab('mine');
  }, [initialUnread, touched]);
  const select = (next: FeedbackTab) => {
    if (sending) return;
    setTouched(true);
    setTab(next);
    if (next === 'mine') activate();
  };
  return { tab, select };
}

function FeedbackDialogTabs({ tab, unreadCount, sending, showMine, onSelect }: { tab: FeedbackTab; unreadCount: number; sending: boolean; showMine: boolean; onSelect(next: FeedbackTab): void }) {
  return (
    <div className='feedback-tabs' role='tablist' aria-label='反馈视图'>
      <button type='button' role='tab' aria-selected={tab === 'submit'} className={tab === 'submit' ? 'is-active' : ''} disabled={sending} onClick={() => onSelect('submit')}>提交反馈</button>
      {showMine && (
        <button type='button' role='tab' aria-selected={tab === 'mine'} className={tab === 'mine' ? 'is-active' : ''} disabled={sending} onClick={() => onSelect('mine')}>
          我的反馈{unreadCount > 0 && <span className='feedback-tab-badge' aria-label={`${unreadCount} 条未读`}>{unreadCount}</span>}
        </button>
      )}
    </div>
  );
}

interface FeedbackSubmitPanelsProps {
  step: FeedbackStep; outcome: FeedbackOutcome | null; copied: boolean; sending: boolean;
  title: string; setTitle: Setter<string>; category: string; setCategory: Setter<string>; body: string; setBody: Setter<string>;
  screenshots: FeedbackAttachment[]; setScreenshots: Setter<FeedbackAttachment[]>; diagnosticsPack: FeedbackAttachment | null; attachmentError: string;
  auth: FeedbackAuthStatus; authBusy: boolean; authUrl: string; authMessage: string; onAuthStart(): void;
  spec: FeedbackSpec; submitter: string; attachmentSummary: string; submittedSpec: FeedbackSpec | null;
  onPick(): void; onToggleDiagnostics(pressed: boolean): void; onClose(): void; setStep: Setter<FeedbackStep>;
  onSend(request: FeedbackSpec): void; onEditAgain(): void; onCopy(): void; onReauth(): void;
}

function FeedbackSubmitPanels(props: FeedbackSubmitPanelsProps) {
  return (
    <>
      {props.step === 'form' && <FeedbackForm title={props.title} setTitle={props.setTitle} category={props.category} setCategory={props.setCategory} body={props.body} setBody={props.setBody} screenshots={props.screenshots} setScreenshots={props.setScreenshots} diagnosticsPack={props.diagnosticsPack} attachmentError={props.attachmentError} onPick={props.onPick} onToggleDiagnostics={props.onToggleDiagnostics} auth={props.auth} authBusy={props.authBusy} authUrl={props.authUrl} authMessage={props.authMessage} onAuthStart={props.onAuthStart} onClose={props.onClose} onPreview={() => props.setStep('preview')} />}
      {props.step === 'preview' && <FeedbackPreview title={props.title} setTitle={props.setTitle} category={props.category} setCategory={props.setCategory} body={props.body} setBody={props.setBody} spec={props.spec} submitter={props.submitter} attachmentSummary={props.attachmentSummary} sending={props.sending} onBack={() => props.setStep('form')} onClose={props.onClose} onSend={() => props.onSend(props.spec)} />}
      {props.step === 'receipt' && props.outcome && <FeedbackReceipt outcome={props.outcome} copied={props.copied} sending={props.sending} onClose={props.onClose} onEditAgain={props.onEditAgain} onCopy={props.onCopy} onRetry={() => props.onSend(props.submittedSpec ?? props.spec)} onReauth={props.onReauth} />}
    </>
  );
}

export function FeedbackDialog({ version, build, boardName, onClose, receipts: sharedReceipts }: FeedbackDialogProps) {
  const port = useShell();
  const localReceipts = useFeedbackReceipts(port, { auto: false });
  const receipts = sharedReceipts ?? localReceipts;
  const [title, setTitle] = useState('');
  const [category, setCategory] = useState<string>(FEEDBACK_CATEGORIES[0].code);
  const [body, setBody] = useState('');
  const authView = useFeedbackAuth(port);
  const [screenshots, setScreenshots] = useState<FeedbackAttachment[]>([]);
  const [diagnosticsPack, setDiagnosticsPack] = useState<FeedbackAttachment | null>(null);
  const [attachmentError, setAttachmentError] = useState('');
  const [step, setStep] = useState<FeedbackStep>('form');
  const [outcome, setOutcome] = useState<FeedbackOutcome | null>(null);
  const [sending, setSending] = useState(false);
  const [submittedSpec, setSubmittedSpec] = useState<FeedbackSpec | null>(null);
  const [copied, setCopied] = useState(false);
  const closeRef = useRef<HTMLButtonElement>(null);
  const dismiss = feedbackDismiss(sending, onClose);
  const modalProps = useModalFocus({ onClose: dismiss, initialFocusRef: closeRef });
  const activateReceipts = receipts.activate;
  const refreshReceipts = receipts.refresh;
  const clearReceipts = receipts.clear;
  const feedbackEnabled = port.features.feedback === true;
  const { tab, select: selectTab } = useFeedbackDialogTab(feedbackEnabled ? receipts.unreadCount : 0, authView.auth.authorized, sending, activateReceipts, refreshReceipts);
  const spec = feedbackSpecOf({ title, category, body, version, build, boardName, screenshots, diagnosticsPack });
  const submitter = feedbackSubmitterLabel(authView.auth);
  const attachmentSummary = feedbackAttachmentSummary(screenshots, diagnosticsPack);
  const add = (files: File[]) => addScreenshots(files, screenshots, setScreenshots, setAttachmentError);
  const pick = () => pickScreenshots(port, add, setAttachmentError);
  const paste = (event: React.ClipboardEvent) => pasteScreenshots(event, add);
  const toggle = (pressed: boolean) => toggleDiagnostics(port, pressed, setDiagnosticsPack, setAttachmentError);
  const send = (request: FeedbackSpec) => sendFeedback(port, request, sending, setSending, setOutcome, setStep, setSubmittedSpec, (result) => refreshAfterSend(result, activateReceipts, refreshReceipts));
  const editAgain = () => { setOutcome(null); setCopied(false); setStep('form'); };
  const reauth = () => { clearReceipts(); authView.restart(); editAgain(); };
  const copyContent = () => { void port.media.copyText(feedbackClipboardText(submittedSpec ?? spec, submitter)).then(() => setCopied(true)); };

  return (
    <div className='modal-backdrop' onMouseDown={(event) => closeOnBackdrop(event, dismiss)}>
      <div {...modalProps} className={feedbackModalClass(tab)} aria-labelledby='feedback-title' onPaste={(event) => void paste(event)}>
        <div className='modal-head'>
          <h2 id='feedback-title'>反馈</h2>
          <button ref={closeRef} className='icon-button' aria-label='关闭反馈' disabled={sending} onClick={onClose}><CloseIcon /></button>
        </div>
        <FeedbackDialogTabs tab={tab} unreadCount={receipts.unreadCount} sending={sending} showMine={feedbackEnabled} onSelect={selectTab} />
        {tab === 'mine' && feedbackEnabled
          ? <FeedbackMineView receipts={receipts} version={version} onGoSubmit={() => selectTab('submit')} />
          : <FeedbackSubmitPanels step={step} outcome={outcome} copied={copied} sending={sending} title={title} setTitle={setTitle} category={category} setCategory={setCategory} body={body} setBody={setBody} screenshots={screenshots} setScreenshots={setScreenshots} diagnosticsPack={diagnosticsPack} attachmentError={attachmentError} auth={authView.auth} authBusy={authView.busy} authUrl={authView.url} authMessage={authView.message} onAuthStart={authView.start} spec={spec} submitter={submitter} attachmentSummary={attachmentSummary} submittedSpec={submittedSpec} onPick={() => void pick()} onToggleDiagnostics={(pressed) => void toggle(pressed)} onClose={onClose} setStep={setStep} onSend={(request) => void send(request)} onEditAgain={editAgain} onCopy={copyContent} onReauth={reauth} />}
      </div>
    </div>
  );
}
