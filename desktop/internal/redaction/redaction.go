package redaction

import (
	"net/url"
	"regexp"
	"strings"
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
	CredentialAssignment = regexp.MustCompile(`(?i)\b(api[_-]?key|gateway[_-]?key|token|secret|authorization|bearer)` + spaceClass + `*[:=]` + spaceClass + `*(?:"[^"]+"|'[^']+'|` + nonSpaceTokenClass + `+)`)
	BearerToken          = regexp.MustCompile(`(?i)(bearer` + spaceClass + `+)` + nonSpaceClass + `+`)
	BareHexToken         = regexp.MustCompile(`(?i)\b[0-9a-f]{40}\b`)
	SecretPlaceholder    = regexp.MustCompile(`(?i)\{\{SECRET_[A-Za-z0-9_]+\}\}`)
	WindowsPath          = regexp.MustCompile(`[A-Za-z]:[\\/][^\s，。；,;]+`)
	UncPath              = regexp.MustCompile(`\\\\[^\s，。；,;]+`)
	UnixPath             = regexp.MustCompile(`(^|[\s(（])(/(?:Users|home|tmp|var|mnt)/[^\s，。；,;]+)`)

	urlSchemePattern    = regexp.MustCompile(`(?i)https?://`)
	urlCredentialPrefix = regexp.MustCompile(`(?i)(?:api[_-]?key|gateway[_-]?key|token|secret|authorization|bearer)` + spaceClass + `*[:=]` + spaceClass + `*["']?$|bearer` + spaceClass + `+["']?$`)
	trailingCloseParens = regexp.MustCompile(`\)*$`)
	urlPlaceholder      = regexp.MustCompile(`(?i)\{\{SECRET_[A-Za-z0-9_]+\}\}`)
	urlEmbeddedToken    = regexp.MustCompile(`(?i)(?:sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,}|[0-9a-f]{40})`)
	windowsPathInText   = regexp.MustCompile(`(^|[^A-Za-z])([A-Za-z]:[\\/][^\s，。；,;]+)`)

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
		if isURLStopRune(r) || strings.ContainsRune("/?#", r) {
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

func tryOpenQuote(text string, st *urlLexState) bool {
	if st.section == secPath {
		return false
	}
	if st.eq < 0 || st.i != st.eq+1 {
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

func redactURLAuthority(authority string) string {
	at := strings.LastIndexByte(authority, '@')
	if at < 0 {
		return authority
	}
	userInfo := authority[:at]
	if userInfo == Marker || userInfo == clientHiddenTag {
		return authority
	}
	return Marker + authority[at:]
}

func renderParam(text string, tok urlToken) string {
	raw := text[tok.start:tok.end]
	if tok.eq < 0 {
		return raw
	}
	name, value := text[tok.start:tok.eq], text[tok.eq+1:tok.end]
	if value == "" || strings.ContainsAny(name, "?/") || !isSensitiveParamName(name) {
		return raw
	}
	closing := trailingCloseParens.FindString(value)
	core := value[:len(value)-len(closing)]
	if core == Marker || core == clientHiddenTag {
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

func redactNonURL(text string) string {
	out := windowsPathInText.ReplaceAllString(text, "${1}"+Marker)
	out = UncPath.ReplaceAllString(out, Marker)
	out = UnixPath.ReplaceAllString(out, "${1}"+Marker)
	out = BearerToken.ReplaceAllString(out, "${1}"+Marker)
	out = StandaloneKey.ReplaceAllString(out, Marker)
	out = SecretPlaceholder.ReplaceAllString(out, Marker)
	out = BareHexToken.ReplaceAllString(out, Marker)
	return CredentialAssignment.ReplaceAllString(out, "$1="+Marker)
}

// beforeWindow 返回 start 之前最多 maxRunes 个字符的起始字节下标（按 rune 边界切，不会切断多字节 UTF-8）。
func beforeWindow(text string, start, maxRunes int) int {
	pos := start
	for k := 0; k < maxRunes && pos > 0; k++ {
		_, size := utf8.DecodeLastRuneInString(text[:pos])
		pos -= size
	}
	return pos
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
		end, tokens := lexURL(text, start)
		b.WriteString(redactNonURL(text[cursor:start]))
		if urlCredentialPrefix.MatchString(text[beforeWindow(text, start, 80):start]) {
			b.WriteString(Marker)
		} else {
			b.WriteString(renderURL(text, tokens))
		}
		cursor = end
	}
	b.WriteString(redactNonURL(text[cursor:]))
	return b.String()
}
