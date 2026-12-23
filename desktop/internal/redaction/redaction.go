package redaction

import "regexp"

const Marker = "[REDACTED]"

var (
	StandaloneKey        = regexp.MustCompile(`\b(sk-[A-Za-z0-9_-]{6,}|gh[pousr]_[A-Za-z0-9]{16,}|AKIA[0-9A-Z]{16}|AIza[0-9A-Za-z_-]{20,})\b`)
	CredentialAssignment = regexp.MustCompile(`(?i)\b(api[_-]?key|gateway[_-]?key|token|secret|authorization|bearer)\s*[:=]\s*(?:"[^"]+"|'[^']+'|[^\s,;&]+)`)
	BearerToken          = regexp.MustCompile(`(?i)(bearer\s+)\S+`)
	BareHexToken         = regexp.MustCompile(`(?i)\b[0-9a-f]{40}\b`)
	SecretPlaceholder    = regexp.MustCompile(`(?i)\{\{SECRET_[A-Za-z0-9_]+\}\}`)
	// 盘符左侧必须是行首或非字母数字字符，避免误匹配 https:// 中的 s://；中文紧邻盘符仍可脱敏。
	WindowsPath          = regexp.MustCompile(`(^|[^A-Za-z0-9])[A-Za-z]:[\\/][^\s，。；,;]+`)
	UncPath              = regexp.MustCompile(`\\\\[^\s，。；,;]+`)
	UnixPath             = regexp.MustCompile(`(^|[\s(（])(/(?:Users|home|tmp|var|mnt)/[^\s，。；,;]+)`)
)

func Redact(text string) string {
	out := WindowsPath.ReplaceAllString(text, "${1}"+Marker)
	out = UncPath.ReplaceAllString(out, Marker)
	out = UnixPath.ReplaceAllString(out, "${1}"+Marker)
	out = BearerToken.ReplaceAllString(out, "${1}"+Marker)
	out = StandaloneKey.ReplaceAllString(out, Marker)
	out = SecretPlaceholder.ReplaceAllString(out, Marker)
	out = BareHexToken.ReplaceAllString(out, Marker)
	out = CredentialAssignment.ReplaceAllString(out, "$1="+Marker)
	return out
}
