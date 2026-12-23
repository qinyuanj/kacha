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
)

var (
	StandaloneKey        = regexp.MustCompile(`\b(sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b`)
	CredentialAssignment = regexp.MustCompile(`(?i)\b(api[_-]?key|gateway[_-]?key|token|secret|authorization|bearer)\s*[:=]\s*(?:"[^"]+"|'[^']+'|[^\s,;]+)`)
	BearerToken          = regexp.MustCompile(`(?i)(bearer\s+)\S+`)
	BareHexToken         = regexp.MustCompile(`(?i)\b[0-9a-f]{40}\b`)
	SecretPlaceholder    = regexp.MustCompile(`(?i)\{\{SECRET_[A-Za-z0-9_]+\}\}`)
	WindowsPath          = regexp.MustCompile(`[A-Za-z]:[\\/][^\s，。；,;]+`)
	UncPath              = regexp.MustCompile(`\\\\[^\s，。；,;]+`)
	UnixPath             = regexp.MustCompile(`(^|[\s(（])(/(?:Users|home|tmp|var|mnt)/[^\s，。；,;]+)`)

	urlSchemePattern    = regexp.MustCompile(`(?i)https?://`)
	authorityEnd        = regexp.MustCompile(`[/?#]`)
	urlCredentialPrefix = regexp.MustCompile(`(?i)(?:api[_-]?key|gateway[_-]?key|token|secret|authorization|bearer)\s*[:=]\s*["']?$|bearer\s+["']?$`)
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

func isSensitiveParamName(rawName string) bool {
	decoded, err := url.PathUnescape(rawName)
	if err != nil {
		decoded = rawName
	}
	normalized := strings.ReplaceAll(strings.ToLower(decoded), "-", "_")
	return sensitiveQueryParams[normalized]
}

func redactParamValue(rawName, value string) string {
	closing := trailingCloseParens.FindString(value)
	core := value[:len(value)-len(closing)]
	if core == Marker || core == clientHiddenTag {
		return rawName + "=" + core + closing
	}
	return rawName + "=" + Marker + closing
}

func redactURLParam(param string) string {
	eq := strings.IndexByte(param, '=')
	if eq < 0 {
		return param
	}
	rawName, value := param[:eq], param[eq+1:]
	if value == "" || strings.ContainsAny(rawName, "?/") || !isSensitiveParamName(rawName) {
		return param
	}
	return redactParamValue(rawName, value)
}

func splitParamList(list string) []string {
	parts := make([]string, 0, 4)
	var quote byte
	start := 0
	for i := 0; i < len(list); i++ {
		ch := list[i]
		if quote != 0 {
			if ch == quote {
				quote = 0
			}
		} else if ch == '"' || ch == '\'' {
			quote = ch
		} else if ch == '&' {
			parts = append(parts, list[start:i])
			start = i + 1
		}
	}
	return append(parts, list[start:])
}

func redactParamList(list string) string {
	parts := splitParamList(list)
	for i, p := range parts {
		parts[i] = redactURLParam(p)
	}
	return strings.Join(parts, "&")
}

func redactURLQueryAndFragment(rest string) string {
	head, frag := rest, ""
	if h := strings.IndexByte(rest, '#'); h >= 0 {
		head, frag = rest[:h], "#"+redactParamList(rest[h+1:])
	}
	headOut := head
	if q := strings.IndexByte(head, '?'); q >= 0 {
		headOut = head[:q+1] + redactParamList(head[q+1:])
	}
	return headOut + frag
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

func redactURL(rawURL string) string {
	schemeEnd := strings.Index(rawURL, "://") + 3
	rest := rawURL[schemeEnd:]
	authLen := len(rest)
	if loc := authorityEnd.FindStringIndex(rest); loc != nil {
		authLen = loc[0]
	}
	rebuilt := rawURL[:schemeEnd] + redactURLAuthority(rest[:authLen]) + redactURLQueryAndFragment(rest[authLen:])
	return redactEmbeddedSecrets(rebuilt)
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

func isURLStopRune(r rune) bool {
	switch r {
	case '\t', '\n', '\f', '\r', '\v', ' ', '"', '<', '>', '\\',
		'，', '。', '；', '！', '？', '、', '（', '）', '【', '】', '《', '》':
		return true
	}
	return r == 0x00a0 || r == 0x1680 || (r >= 0x2000 && r <= 0x200a) ||
		r == 0x2028 || r == 0x2029 || r == 0x202f || r == 0x205f || r == 0x3000 || r == 0xfeff
}

func isURLOpeningQuote(text string, i int) bool {
	return (text[i] == '"' || text[i] == '\'') && i > 0 && text[i-1] == '='
}

func isListURLSeparator(text string, i int) bool {
	if text[i] != ',' && text[i] != ';' {
		return false
	}
	rest := strings.ToLower(text[i+1:])
	return strings.HasPrefix(rest, "https://") || strings.HasPrefix(rest, "http://")
}

func scanURLEnd(text string, start int) int {
	var quote byte
	for i := start; i < len(text); {
		if quote != 0 {
			if text[i] == quote {
				quote = 0
			}
			i++
			continue
		}
		if strings.HasPrefix(text[i:], clientHiddenTag) {
			i += len(clientHiddenTag)
			continue
		}
		if isURLOpeningQuote(text, i) {
			quote = text[i]
			i++
			continue
		}
		r, w := utf8.DecodeRuneInString(text[i:])
		if isURLStopRune(r) || isListURLSeparator(text, i) {
			return i
		}
		i += w
	}
	return len(text)
}

func findURLSpans(text string) [][2]int {
	spans := make([][2]int, 0)
	cursor := 0
	for _, loc := range urlSchemePattern.FindAllStringIndex(text, -1) {
		if loc[0] < cursor {
			continue
		}
		end := scanURLEnd(text, loc[0])
		spans = append(spans, [2]int{loc[0], end})
		cursor = end
	}
	return spans
}

// Redact 只在非 URL 片段应用本地路径与原有凭据规则，避免改写普通 HTTP/HTTPS 链接；
// URL 片段内部按 URL 结构处理 userinfo、敏感查询/片段参数与裸密钥，跨边界的明确凭据赋值同样隐藏，
// 且能识别前端 <已隐藏> 标记，支持前端脱敏输出经本函数二次兜底。
func Redact(text string) string {
	var b strings.Builder
	cursor := 0
	for _, span := range findURLSpans(text) {
		start, end := span[0], span[1]
		b.WriteString(redactNonURL(text[cursor:start]))
		beforeStart := start - 80
		if beforeStart < 0 {
			beforeStart = 0
		}
		if urlCredentialPrefix.MatchString(text[beforeStart:start]) {
			b.WriteString(Marker)
		} else {
			b.WriteString(redactURL(text[start:end]))
		}
		cursor = end
	}
	b.WriteString(redactNonURL(text[cursor:]))
	return b.String()
}
