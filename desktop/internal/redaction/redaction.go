package redaction

import (
	"net/url"
	"regexp"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	Marker          = "[REDACTED]"
	clientHiddenTag = "<已隐藏>"

	// 与 JS \s 一致的 Unicode 空白集合，保证凭据赋值、Bearer 头与跨 URL 凭据前缀在两端使用同一空白边界。
	unicodeSpaces      = `\t\n\f\r\x0b \x{00a0}\x{1680}\x{2000}-\x{200a}\x{2028}\x{2029}\x{202f}\x{205f}\x{3000}\x{feff}`
	spaceClass         = `[` + unicodeSpaces + `]`
	nonSpaceClass      = `[^` + unicodeSpaces + `]`
	nonSpaceTokenClass = `[^` + unicodeSpaces + `,;]`
	pathTokenClass     = `[^` + unicodeSpaces + `"<>|*?，。；,;！？、（）【】《》:：]+`
	// 相对引用可含 Unicode 字母/数字/组合符与方括号、花括号、右括号；紧邻这些字符的斜杠不是新的 Unix 绝对路径。
	unixPathBoundary = `[^\p{L}\p{N}\p{M}_.~/\\\]})-]`
)

const (
	secPath     = "path"
	secQuery    = "query"
	secFragment = "fragment"

	tokRaw       = "raw"
	tokAuthority = "authority"
	tokParam     = "param"
)

var (
	StandaloneKey        = regexp.MustCompile(`\b(sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b`)
	CredentialAssignment = regexp.MustCompile(`(?i)\b(api[_-]?key|gateway[_-]?key|token|secret|authorization|bearer)` + spaceClass + `*[:=]` + spaceClass + `*("[^"]+"|'[^']+'|` + nonSpaceTokenClass + `+)`)
	BearerToken          = regexp.MustCompile(`(?i)(bearer` + spaceClass + `+)(` + nonSpaceClass + `+)`)
	BareHexToken         = regexp.MustCompile(`(?i)\b[0-9a-f]{40}\b`)
	SecretPlaceholder    = regexp.MustCompile(`(?i)\{\{SECRET_[A-Za-z0-9_]+\}\}`)
	WindowsPath          = regexp.MustCompile(`[A-Za-z]:[\\/]` + pathTokenClass)
	UncPath              = regexp.MustCompile(`\\\\` + pathTokenClass)
	UnixPath             = regexp.MustCompile(`(^|` + unixPathBoundary + `)/` + pathTokenClass)

	urlSchemePattern       = regexp.MustCompile(`(?i)https?://`)
	urlCredentialPrefix    = regexp.MustCompile(`(?i)\b(?:api[_-]?key|gateway[_-]?key|token|secret|authorization|bearer)` + spaceClass + `*[:=]` + spaceClass + `*["']?$|\bbearer` + spaceClass + `+["']?$`)
	trailingCloseParens    = regexp.MustCompile(`\)*$`)
	urlPlaceholder         = regexp.MustCompile(`(?i)\{\{SECRET_[A-Za-z0-9_]+\}\}`)
	urlEmbeddedToken       = regexp.MustCompile(`(?i)(?:sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|[0-9a-f]{40})`)
	windowsPathHead        = regexp.MustCompile(`(^|[^A-Za-z])([A-Za-z]:[\\/])`)
	uncPathHead            = regexp.MustCompile(`(^|[^\\])(\\\\)`)
	knownUnixRoot          = regexp.MustCompile(`^/(?:Users|home|tmp|var|mnt|opt|etc|usr|root|srv|private|Volumes|media|run|proc|dev|bin|sbin|lib)(?:/|$)`)
	pathCredentialBoundary = regexp.MustCompile(`(?i)^(?:(?:api[_-]?key|gateway[_-]?key|token|secret|authorization|bearer)` + spaceClass + `*[:=]|bearer` + spaceClass + `+` + nonSpaceClass + `+)`)

	sensitiveQueryParams = map[string]bool{
		"api_key": true, "apikey": true, "gateway_key": true, "gatewaykey": true,
		"token": true, "access_token": true,
		"refresh_token": true, "id_token": true, "secret": true, "client_secret": true,
		"authorization": true, "bearer": true, "key": true, "password": true, "passwd": true,
	}
)

type urlToken struct {
	kind       string
	start, end int
	eq         int
}

type urlLexState struct {
	i                    int
	section              string
	quote                byte
	paramStart, rawStart int
	eq                   int
}

func isSensitiveParamName(rawName string) bool {
	decoded, err := url.PathUnescape(rawName)
	if err != nil {
		decoded = rawName
	}
	normalized := strings.ReplaceAll(strings.ToLower(decoded), "-", "_")
	return sensitiveQueryParams[normalized]
}

func isURLStopRune(r rune) bool {
	switch r {
	case '\t', '\n', '\f', '\r', '\v', ' ', '"', '<', '>', '\\',
		'\u00a0', '\u1680', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff',
		'，', '。', '；', '！', '？', '、', '（', '）', '【', '】', '《', '》':
		return true
	}
	return r >= '\u2000' && r <= '\u200a'
}

func isListURLSeparator(text string, i int) bool {
	if text[i] != ',' && text[i] != ';' {
		return false
	}
	rest := strings.ToLower(text[i+1:])
	return strings.HasPrefix(rest, "https://") || strings.HasPrefix(rest, "http://")
}

func scanAuthorityEnd(text string, schemeEnd int) int {
	i := schemeEnd
	for i < len(text) {
		if strings.HasPrefix(text[i:], clientHiddenTag) {
			i += len(clientHiddenTag)
			continue
		}
		r, w := utf8.DecodeRuneInString(text[i:])
		if isURLStopRune(r) || strings.ContainsRune("/?#", r) || isListURLSeparator(text, i) {
			break
		}
		i += w
	}
	return i
}

// lexURL 是唯一的 URL 词法扫描器：authority、path、query、fragment、参数边界与引号状态都在这里
// 一次决定并输出连续 token；渲染层只按 token 替换，不再按 # 或 & 用另一套引号规则切字符串。
func pushSpan(st *urlLexState, tokens []urlToken, kind string, start, end, eq int) []urlToken {
	tokens = append(tokens, urlToken{kind: tokRaw, start: st.rawStart, end: start, eq: -1})
	tokens = append(tokens, urlToken{kind: kind, start: start, end: end, eq: eq})
	st.rawStart = end
	return tokens
}

func pushParamToken(st *urlLexState, tokens []urlToken, end int) []urlToken {
	return pushSpan(st, tokens, tokParam, st.paramStart, end, st.eq)
}

func nextURLSection(section string, ch byte) string {
	if ch == '#' {
		return secFragment
	}
	if section == secPath && ch == '?' {
		return secQuery
	}
	return section
}

func consumeQuoted(text string, st *urlLexState) {
	if text[st.i] == st.quote {
		st.quote = 0
	}
	st.i++
}

func isSensitiveValueStart(text string, st *urlLexState) bool {
	return st.section != secPath && st.eq >= 0 && st.i == st.eq+1 && isSensitiveParamName(text[st.paramStart:st.eq])
}

func tryOpenQuote(text string, st *urlLexState) bool {
	if !isSensitiveValueStart(text, st) {
		return false
	}
	ch := text[st.i]
	if ch != '"' && ch != '\'' {
		return false
	}
	if strings.IndexByte(text[st.i+1:], ch) >= 0 {
		st.quote = ch
	}
	st.i++
	return true
}

func consumeURLChar(text string, st *urlLexState) {
	if st.section != secPath && text[st.i] == '=' && st.eq < 0 {
		st.eq = st.i
	}
	_, w := utf8.DecodeRuneInString(text[st.i:])
	st.i += w
}

func changeSection(text string, st *urlLexState, tokens []urlToken) ([]urlToken, bool) {
	next := nextURLSection(st.section, text[st.i])
	if next == st.section {
		return tokens, false
	}
	if st.section == secQuery {
		tokens = pushParamToken(st, tokens, st.i)
	}
	st.section = next
	st.paramStart = st.i + 1
	st.eq = -1
	st.i++
	return tokens, true
}

func breakOnAmp(ch byte, st *urlLexState, tokens []urlToken) ([]urlToken, bool) {
	if st.section == secPath || ch != '&' {
		return tokens, false
	}
	tokens = pushParamToken(st, tokens, st.i)
	st.paramStart = st.i + 1
	st.eq = -1
	st.i++
	return tokens, true
}

func stepStructural(text string, st *urlLexState, tokens []urlToken) ([]urlToken, string) {
	if tryOpenQuote(text, st) {
		return tokens, "done"
	}
	r, _ := utf8.DecodeRuneInString(text[st.i:])
	if isURLStopRune(r) || isListURLSeparator(text, st.i) {
		return tokens, "stop"
	}
	if tokens, changed := changeSection(text, st, tokens); changed {
		return tokens, "done"
	}
	if tokens, broken := breakOnAmp(text[st.i], st, tokens); broken {
		return tokens, "done"
	}
	return tokens, "more"
}

func lexURL(text string, start int) (int, []urlToken) {
	schemeEnd := strings.Index(text[start:], "://") + start + 3
	authEnd := scanAuthorityEnd(text, schemeEnd)
	tokens := []urlToken{{kind: tokRaw, start: start, end: schemeEnd, eq: -1}}
	st := urlLexState{i: authEnd, section: secPath, paramStart: authEnd, rawStart: schemeEnd, eq: -1}
	tokens = pushSpan(&st, tokens, tokAuthority, schemeEnd, authEnd, -1)
	for st.i < len(text) {
		if st.quote != 0 {
			consumeQuoted(text, &st)
			continue
		}
		if strings.HasPrefix(text[st.i:], clientHiddenTag) {
			st.i += len(clientHiddenTag)
			continue
		}
		var action string
		tokens, action = stepStructural(text, &st, tokens)
		if action == "stop" {
			break
		}
		if action == "more" {
			consumeURLChar(text, &st)
		}
	}
	if st.section != secPath {
		tokens = pushParamToken(&st, tokens, st.i)
	}
	tokens = append(tokens, urlToken{kind: tokRaw, start: st.rawStart, end: st.i, eq: -1})
	return st.i, tokens
}

func isRedactedMarker(value string) bool {
	return value == Marker || value == clientHiddenTag
}

func redactURLAuthority(authority string) string {
	at := strings.LastIndexByte(authority, '@')
	if at < 0 {
		return authority
	}
	userInfo := authority[:at]
	if isRedactedMarker(userInfo) {
		return authority
	}
	return Marker + authority[at:]
}

func redactURLAt(text string, start int) (int, string) {
	end, tokens := lexURL(text, start)
	return end, renderURL(text, tokens)
}

func redactNestedURLs(value string) string {
	locs := urlSchemePattern.FindAllStringIndex(value, -1)
	if len(locs) == 0 {
		return value
	}
	var b strings.Builder
	cursor := 0
	for _, loc := range locs {
		start := loc[0]
		if start < cursor {
			continue
		}
		end, output := redactURLAt(value, start)
		b.WriteString(value[cursor:start])
		b.WriteString(output)
		cursor = end
	}
	b.WriteString(value[cursor:])
	return b.String()
}

func renderParam(text string, tok urlToken) string {
	raw := text[tok.start:tok.end]
	if tok.eq < 0 {
		return raw
	}
	name, value := text[tok.start:tok.eq], text[tok.eq+1:tok.end]
	if value == "" {
		return raw
	}
	if strings.ContainsAny(name, "?/") || !isSensitiveParamName(name) {
		return name + "=" + redactNestedURLs(value)
	}
	closing := trailingCloseParens.FindString(value)
	core := value[:len(value)-len(closing)]
	if isRedactedMarker(core) {
		return raw
	}
	return name + "=" + Marker + closing
}

func renderURLToken(text string, tok urlToken) string {
	switch tok.kind {
	case tokAuthority:
		return redactURLAuthority(text[tok.start:tok.end])
	case tokParam:
		return renderParam(text, tok)
	default:
		return text[tok.start:tok.end]
	}
}

func isASCIIWordByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z') || (b >= '0' && b <= '9') || b == '_'
}

func redactEmbeddedSecrets(text string) string {
	out := urlPlaceholder.ReplaceAllString(text, Marker)
	locs := urlEmbeddedToken.FindAllStringIndex(out, -1)
	var b strings.Builder
	last := 0
	for _, loc := range locs {
		b.WriteString(out[last:loc[0]])
		beforeWord := loc[0] > 0 && isASCIIWordByte(out[loc[0]-1])
		afterWord := loc[1] < len(out) && isASCIIWordByte(out[loc[1]])
		if beforeWord || afterWord {
			b.WriteString(out[loc[0]:loc[1]])
		} else {
			b.WriteString(Marker)
		}
		last = loc[1]
	}
	b.WriteString(out[last:])
	return b.String()
}

func renderURL(text string, tokens []urlToken) string {
	var b strings.Builder
	for _, tok := range tokens {
		b.WriteString(renderURLToken(text, tok))
	}
	return redactEmbeddedSecrets(b.String())
}

func isUnicodeSpaceRune(r rune) bool {
	switch r {
	case '\t', '\n', '\f', '\r', '\v', ' ',
		'\u00a0', '\u1680', '\u2028', '\u2029', '\u202f', '\u205f', '\u3000', '\ufeff':
		return true
	}
	return r >= '\u2000' && r <= '\u200a'
}

func isPathStopRune(r rune) bool {
	if isUnicodeSpaceRune(r) {
		return true
	}
	switch r {
	case '"', '<', '>', '|', '*', '?', ':', ',', ';',
		'，', '。', '；', '！', '？', '、', '（', '）', '【', '】', '《', '》', '：':
		return true
	}
	return false
}

func isPathContinuationRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsNumber(r) || unicode.IsMark(r) ||
		r == '_' || r == '.' || r == '~' || r == '\\' || r == '/' || r == '-'
}

func matchingOpenBracket(r rune) (rune, bool) {
	switch r {
	case ']':
		return '[', true
	case ')':
		return '(', true
	case '}':
		return '{', true
	}
	return 0, false
}

func isClosingSingleQuote(text string, quoteIndex int) bool {
	if quoteIndex+1 >= len(text) || text[quoteIndex+1] == '\'' {
		return true
	}
	for j := quoteIndex + 1; j < len(text); {
		r, w := utf8.DecodeRuneInString(text[j:])
		if isPathStopRune(r) {
			return true
		}
		if _, isClose := matchingOpenBracket(r); isClose {
			return true
		}
		if r == '\'' || r == '\\' || r == '/' {
			return false
		}
		j += w
	}
	return true
}

func isPathWordRune(r rune) bool {
	return unicode.IsLetter(r) || unicode.IsNumber(r) || unicode.IsMark(r) || r == '_'
}

func isASCIILetterByte(b byte) bool {
	return (b >= 'a' && b <= 'z') || (b >= 'A' && b <= 'Z')
}

func startsPathHead(text string, index int) bool {
	if index >= len(text) {
		return false
	}
	r, w := utf8.DecodeRuneInString(text[index:])
	j := index
	switch r {
	case '(', '[', '{', '\'':
		j += w
	}
	if j >= len(text) {
		return false
	}
	rest := text[j:]
	if len(rest) >= 3 && isASCIILetterByte(rest[0]) && rest[1] == ':' && (rest[2] == '\\' || rest[2] == '/') {
		return true
	}
	return strings.HasPrefix(rest, `\\`)
}

func isPathHardBoundary(text string, closeIndex int) bool {
	_, w := utf8.DecodeRuneInString(text[closeIndex:])
	next := closeIndex + w
	if next >= len(text) {
		return false
	}
	return pathCredentialBoundary.MatchString(text[next:]) || startsPathHead(text, next)
}

func isPathFieldBoundary(text string, closeIndex int) bool {
	_, w := utf8.DecodeRuneInString(text[closeIndex:])
	next := closeIndex + w
	if next >= len(text) {
		return true
	}
	r, _ := utf8.DecodeRuneInString(text[next:])
	if isPathStopRune(r) {
		return true
	}
	switch r {
	case ')', ']', '}':
		return true
	}
	return isPathHardBoundary(text, closeIndex)
}

// scanPathEnd 按括号配对与路径分隔符扫描本地路径末尾：路径内部未配对闭括号继续作为路径内容，
// 只有明确字段/结束边界或外层闭括号后的边界才终止，避免越界吞掉紧邻字段或提前截断私密路径。
func scanPathEnd(text string, start int, prefix string) int {
	var brackets []rune
	i := start
	for i < len(text) {
		r, w := utf8.DecodeRuneInString(text[i:])
		if isPathStopRune(r) {
			break
		}
		if r == '\'' && prefix == "'" && isClosingSingleQuote(text, i) {
			break
		}
		switch r {
		case '[', '(', '{':
			brackets = append(brackets, r)
		case ']', ')', '}':
			open, _ := matchingOpenBracket(r)
			matched := len(brackets) > 0 && brackets[len(brackets)-1] == open
			if isPathHardBoundary(text, i) || (!matched && isPathFieldBoundary(text, i)) {
				return i
			}
			if matched {
				brackets = brackets[:len(brackets)-1]
			}
		}
		i += w
	}
	return i
}

func findMatchingOpenBracket(text string, closeIndex int, open, closeRune rune) int {
	depth := 0
	i := closeIndex + 1
	for i > 0 {
		r, w := utf8.DecodeLastRuneInString(text[:i])
		i -= w
		if r == closeRune {
			depth++
		} else if r == open {
			depth--
			if depth == 0 {
				return i
			}
		}
	}
	return -1
}

func closingBracketStartsUnixPath(text string, slashIndex int, closeRune rune, token string) bool {
	open, _ := matchingOpenBracket(closeRune)
	openIndex := findMatchingOpenBracket(text, slashIndex-1, open, closeRune)
	if openIndex < 0 {
		return true
	}
	inside := text[openIndex+1 : slashIndex-1]
	if inside == "" || strings.Contains(inside, Marker) {
		return true
	}
	if strings.Contains(inside, clientHiddenTag) || strings.Contains(inside, "<本地路径>") {
		return false
	}
	if openIndex > 0 {
		prev, _ := utf8.DecodeLastRuneInString(text[:openIndex])
		if prev == '/' || prev == '\\' {
			return false
		}
		if isPathWordRune(prev) {
			return true
		}
	}
	for _, r := range inside {
		if isPathStopRune(r) {
			return true
		}
	}
	return knownUnixRoot.MatchString(token)
}

func precededByRedactionMarker(text string) bool {
	return strings.HasSuffix(text, clientHiddenTag) || strings.HasSuffix(text, "<本地路径>") || strings.HasSuffix(text, Marker)
}

func redactHeadPaths(text string, headRe *regexp.Regexp, headLen int) string {
	matches := headRe.FindAllStringSubmatchIndex(text, -1)
	if len(matches) == 0 {
		return text
	}
	var b strings.Builder
	last := 0
	for _, m := range matches {
		prefixStart, prefixEnd := m[2], m[3]
		if prefixStart < last {
			continue
		}
		prefix := text[prefixStart:prefixEnd]
		pathStart := m[4]
		pathEnd := scanPathEnd(text, pathStart+headLen, prefix)
		if pathEnd <= pathStart+headLen {
			continue
		}
		b.WriteString(text[last:prefixStart])
		b.WriteString(prefix)
		b.WriteString(Marker)
		last = pathEnd
	}
	b.WriteString(text[last:])
	return b.String()
}

func redactUnixPaths(text string) string {
	var b strings.Builder
	last := 0
	i := 0
	for i < len(text) {
		if text[i] != '/' || precededByRedactionMarker(text[:i]) {
			i++
			continue
		}
		var prev rune
		prevStr := ""
		if i > 0 {
			var w int
			prev, w = utf8.DecodeLastRuneInString(text[:i])
			prevStr = text[i-w : i]
			if isPathContinuationRune(prev) {
				i++
				continue
			}
		}
		end := scanPathEnd(text, i, prevStr)
		if end <= i+1 {
			i++
			continue
		}
		if _, isClose := matchingOpenBracket(prev); isClose && !closingBracketStartsUnixPath(text, i, prev, text[i:end]) {
			i++
			continue
		}
		b.WriteString(text[last:i])
		b.WriteString(Marker)
		last = end
		i = end
	}
	b.WriteString(text[last:])
	return b.String()
}

func redactNonURL(text string) string {
	out := redactHeadPaths(text, windowsPathHead, 3)
	out = redactHeadPaths(out, uncPathHead, 2)
	out = redactUnixPaths(out)
	out = BearerToken.ReplaceAllStringFunc(out, func(m string) string {
		sub := BearerToken.FindStringSubmatch(m)
		if isRedactedMarker(sub[2]) {
			return m
		}
		return sub[1] + Marker
	})
	out = StandaloneKey.ReplaceAllString(out, Marker)
	out = SecretPlaceholder.ReplaceAllString(out, Marker)
	out = BareHexToken.ReplaceAllString(out, Marker)
	return CredentialAssignment.ReplaceAllStringFunc(out, func(m string) string {
		sub := CredentialAssignment.FindStringSubmatch(m)
		if isRedactedMarker(sub[2]) {
			return m
		}
		return sub[1] + "=" + Marker
	})
}

// Redact 只在非 URL 片段应用本地路径与原有凭据规则，避免改写普通 HTTP/HTTPS 链接；
// URL 由统一词法扫描器一次切分后按 token 隐藏 userinfo、敏感参数与裸密钥，跨边界的明确凭据赋值
// （含 Unicode 空白分隔）同样隐藏，且能识别前端 <已隐藏> 标记，支持前端输出经本函数二次兜底。
func Redact(text string) string {
	var b strings.Builder
	cursor := 0
	for _, loc := range urlSchemePattern.FindAllStringIndex(text, -1) {
		start := loc[0]
		if start < cursor {
			continue
		}
		seg := text[cursor:start]
		end, output := redactURLAt(text, start)
		b.WriteString(redactNonURL(seg))
		if urlCredentialPrefix.MatchString(seg) {
			b.WriteString(Marker)
		} else {
			b.WriteString(output)
		}
		cursor = end
	}
	b.WriteString(redactNonURL(text[cursor:]))
	return b.String()
}
