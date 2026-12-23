package redaction

import (
	"regexp"
	"strings"
)

const Marker = "[REDACTED]"

var (
	StandaloneKey        = regexp.MustCompile(`\b(sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b`)
	CredentialAssignment = regexp.MustCompile(`(?i)\b(api[_-]?key|gateway[_-]?key|token|secret|authorization|bearer)\s*[:=]\s*(?:"[^"]+"|'[^']+'|[^\s,;]+)`)
	BearerToken          = regexp.MustCompile(`(?i)(bearer\s+)\S+`)
	BareHexToken         = regexp.MustCompile(`(?i)\b[0-9a-f]{40}\b`)
	SecretPlaceholder    = regexp.MustCompile(`(?i)\{\{SECRET_[A-Za-z0-9_]+\}\}`)
	WindowsPath          = regexp.MustCompile(`[A-Za-z]:[\\/][^\s，。；,;]+`)
	UncPath              = regexp.MustCompile(`\\\\[^\s，。；,;]+`)
	UnixPath             = regexp.MustCompile(`(^|[\s(（])(/(?:Users|home|tmp|var|mnt)/[^\s，。；,;]+)`)

	urlSpanPattern = regexp.MustCompile(`(?i)https?://[^\s"'<>，。；！？、（）【】《》]+`)
	authorityEnd   = regexp.MustCompile(`[/?#]`)

	sensitiveQueryParams = map[string]bool{
		"api_key": true, "gateway_key": true, "token": true, "access_token": true,
		"refresh_token": true, "id_token": true, "secret": true, "client_secret": true,
		"authorization": true, "bearer": true, "key": true, "password": true, "passwd": true,
	}
)

func redactQueryParam(param string) string {
	eq := strings.IndexByte(param, '=')
	if eq < 0 || !sensitiveQueryParams[strings.ToLower(param[:eq])] {
		return param
	}
	return param[:eq] + "=" + Marker
}

func redactURLQuery(rest string) string {
	q := strings.IndexByte(rest, '?')
	if q < 0 {
		return rest
	}
	queryAndFrag := rest[q+1:]
	query, frag := queryAndFrag, ""
	if h := strings.IndexByte(queryAndFrag, '#'); h >= 0 {
		query, frag = queryAndFrag[:h], queryAndFrag[h:]
	}
	params := strings.Split(query, "&")
	for i, param := range params {
		params[i] = redactQueryParam(param)
	}
	return rest[:q+1] + strings.Join(params, "&") + frag
}

func redactURL(rawURL string) string {
	schemeEnd := strings.Index(rawURL, "://") + 3
	authorityRest := rawURL[schemeEnd:]
	authLen := len(authorityRest)
	if loc := authorityEnd.FindStringIndex(authorityRest); loc != nil {
		authLen = loc[0]
	}
	authority := authorityRest[:authLen]
	if at := strings.LastIndexByte(authority, '@'); at >= 0 {
		authority = Marker + authority[at:]
	}
	out := rawURL[:schemeEnd] + authority + redactURLQuery(authorityRest[authLen:])
	out = StandaloneKey.ReplaceAllString(out, Marker)
	out = SecretPlaceholder.ReplaceAllString(out, Marker)
	return BareHexToken.ReplaceAllString(out, Marker)
}

func redactNonURL(text string) string {
	out := WindowsPath.ReplaceAllString(text, Marker)
	out = UncPath.ReplaceAllString(out, Marker)
	out = UnixPath.ReplaceAllString(out, "${1}"+Marker)
	out = BearerToken.ReplaceAllString(out, "${1}"+Marker)
	out = StandaloneKey.ReplaceAllString(out, Marker)
	out = SecretPlaceholder.ReplaceAllString(out, Marker)
	out = BareHexToken.ReplaceAllString(out, Marker)
	return CredentialAssignment.ReplaceAllString(out, "$1="+Marker)
}

// Redact 只在非 URL 片段应用本地路径与原有凭据规则，避免改写普通 HTTP/HTTPS 链接；
// URL 片段内部按 URL 结构处理 userinfo 与敏感查询参数，并保留其余片段。
func Redact(text string) string {
	var b strings.Builder
	last := 0
	for _, loc := range urlSpanPattern.FindAllStringIndex(text, -1) {
		b.WriteString(redactNonURL(text[last:loc[0]]))
		b.WriteString(redactURL(text[loc[0]:loc[1]]))
		last = loc[1]
	}
	b.WriteString(redactNonURL(text[last:]))
	return b.String()
}
