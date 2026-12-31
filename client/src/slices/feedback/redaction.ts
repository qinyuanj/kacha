// 反馈脱敏纯无头引擎：零 DOM、零 I/O；URL 词法、路径与凭据规则与 desktop/internal/redaction 跨语言对拍。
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
