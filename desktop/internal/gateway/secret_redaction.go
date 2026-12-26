package gateway

import (
	"bytes"
	"context"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"net/url"
	"os"
	"sort"
	"strconv"
	"strings"
	"unicode"

	"github.com/qinyuanj/kacha/desktop/internal/redaction"
)

// jsonEscapeInner returns the inner text of a JSON string literal for s.
func jsonEscapeInner(s string, escapeHTML bool) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(escapeHTML)
	if err := enc.Encode(s); err != nil {
		return s
	}
	out := strings.TrimSuffix(buf.String(), "\n")
	if len(out) >= 2 && out[0] == '"' && out[len(out)-1] == '"' {
		return out[1 : len(out)-1]
	}
	return s
}

func unicodeEscapeASCII(s string, upper bool) string {
	var b strings.Builder
	for _, r := range s {
		if r < 0x80 {
			if upper {
				_, _ = b.WriteString(`\u` + strings.ToUpper(hex4(uint16(r))))
			} else {
				_, _ = b.WriteString(`\u` + hex4(uint16(r)))
			}
			continue
		}
		b.WriteRune(r)
	}
	return b.String()
}

func hex4(v uint16) string {
	const digits = "0123456789abcdef"
	return string([]byte{
		digits[(v>>12)&0xf],
		digits[(v>>8)&0xf],
		digits[(v>>4)&0xf],
		digits[v&0xf],
	})
}

func lowerPercentHex(s string) string {
	b := []byte(s)
	for i := 0; i+2 < len(b); i++ {
		if b[i] != '%' {
			continue
		}
		for j := i + 1; j <= i+2; j++ {
			if b[j] >= 'A' && b[j] <= 'F' {
				b[j] += 'a' - 'A'
			}
		}
		i += 2
	}
	return string(b)
}

// buildSecretVariants expands raw credential values into the textual forms a
// server may echo them in: raw, URL encodings (both query and path, upper and
// lower percent hex), JSON-escaped strings (HTML-safe and plain), and a fully
// unicode-escaped ASCII form.
func buildSecretVariants(secrets []string) []string {
	seen := map[string]struct{}{}
	out := make([]string, 0, len(secrets)*10)
	add := func(s string) {
		if s == "" {
			return
		}
		if _, ok := seen[s]; ok {
			return
		}
		seen[s] = struct{}{}
		out = append(out, s)
	}
	for _, secret := range secrets {
		if secret == "" {
			continue
		}
		add(secret)
		for _, encoded := range []string{url.QueryEscape(secret), url.PathEscape(secret)} {
			add(encoded)
			add(lowerPercentHex(encoded))
			if strings.Contains(encoded, "+") {
				spaceEncoded := strings.ReplaceAll(encoded, "+", "%20")
				add(spaceEncoded)
				add(lowerPercentHex(spaceEncoded))
			}
		}
		add(jsonEscapeInner(secret, false))
		add(jsonEscapeInner(secret, true))
		add(unicodeEscapeASCII(secret, false))
		add(unicodeEscapeASCII(secret, true))
	}
	sort.Slice(out, func(i, j int) bool {
		if len(out[i]) != len(out[j]) {
			return len(out[i]) > len(out[j])
		}
		return out[i] < out[j]
	})
	return out
}

func redactTextSecrets(text string, variants []string) string {
	for _, variant := range variants {
		text = strings.ReplaceAll(text, variant, redaction.Marker)
	}
	return text
}

func decodeJSONValue(text string) (any, bool) {
	dec := json.NewDecoder(strings.NewReader(text))
	dec.UseNumber()
	var value any
	if err := dec.Decode(&value); err != nil {
		return nil, false
	}
	var trailing any
	if err := dec.Decode(&trailing); err != io.EOF {
		return nil, false
	}
	return value, true
}

func redactJSONNode(value any, variants []string) (any, bool) {
	switch v := value.(type) {
	case string:
		redacted := redactTextSecrets(v, variants)
		return redacted, redacted != v
	case []any:
		changed := false
		for i := range v {
			next, ok := redactJSONNode(v[i], variants)
			if ok {
				v[i] = next
				changed = true
			}
		}
		return v, changed
	case map[string]any:
		changed := false
		out := make(map[string]any, len(v))
		keys := make([]string, 0, len(v))
		for k := range v {
			keys = append(keys, k)
		}
		sort.Strings(keys)
		for _, k := range keys {
			nextKey := redactTextSecrets(k, variants)
			nextValue, ok := redactJSONNode(v[k], variants)
			if nextKey != k || ok {
				changed = true
			}
			if _, exists := out[nextKey]; exists {
				// Avoid losing data when two keys collapse onto the redaction marker.
				suffix := 2
				for {
					candidate := nextKey + "#" + strconv.Itoa(suffix)
					if _, taken := out[candidate]; !taken {
						nextKey = candidate
						break
					}
					suffix++
				}
			}
			out[nextKey] = nextValue
		}
		return out, changed
	default:
		return value, false
	}
}

func imageContainsSecret(node any, patterns [][]byte) bool {
	switch value := node.(type) {
	case map[string]any:
		for key, child := range value {
			if key == "b64_json" || key == "image" {
				if payload, ok := child.(string); ok && encodedImageContainsSecret(payload, patterns) {
					return true
				}
			}
			if imageContainsSecret(child, patterns) {
				return true
			}
		}
	case []any:
		for _, child := range value {
			if imageContainsSecret(child, patterns) {
				return true
			}
		}
	}
	return false
}

func encodedImageContainsSecret(payload string, patterns [][]byte) bool {
	if strings.HasPrefix(payload, "data:") {
		_, payload, _ = strings.Cut(payload, ";base64,")
	}
	payload = strings.Map(func(r rune) rune {
		if unicode.IsSpace(r) || r == '\ufeff' {
			return -1
		}
		return r
	}, payload)
	decoded, err := base64.RawStdEncoding.DecodeString(strings.TrimRight(payload, "="))
	return err == nil && containsSecretBytes(decoded, patterns)
}

// redactResponseText redacts credentials at the decoded JSON data boundary for
// structured responses (covering JSON/unicode escaping and URL encoding in
// string values and keys). Valid JSON with no secret is returned byte-for-byte
// unchanged. Non-JSON text gets exact raw/encoded replacements.
func redactResponseText(text, contentType string, secrets []string) (string, error) {
	variants := buildSecretVariants(secrets)
	if len(variants) == 0 {
		return text, nil
	}
	trimmed := strings.TrimSpace(text)
	looksJSON := strings.Contains(strings.ToLower(contentType), "json") ||
		strings.HasPrefix(trimmed, "{") || strings.HasPrefix(trimmed, "[")
	if looksJSON {
		if value, ok := decodeJSONValue(text); ok {
			if imageContainsSecret(value, downloadSecretPatterns(secrets)) {
				return "", errors.New("图片结果包含敏感凭据，已拦截")
			}
			redacted, changed := redactJSONNode(value, variants)
			if !changed {
				return text, nil
			}
			var buf bytes.Buffer
			enc := json.NewEncoder(&buf)
			enc.SetEscapeHTML(false)
			if err := enc.Encode(redacted); err == nil {
				return strings.TrimSuffix(buf.String(), "\n"), nil
			}
		}
	}
	return redactTextSecrets(text, variants), nil
}

// downloadSecretPatterns are the byte sequences searched for in a streamed
// download before it is committed: raw credential, standard/raw (and URL-safe)
// Base64, URL-encoded forms and required escaped forms.
func downloadSecretPatterns(secrets []string) [][]byte {
	seen := map[string]struct{}{}
	var out [][]byte
	add := func(s string) {
		if s == "" {
			return
		}
		if _, ok := seen[s]; ok {
			return
		}
		seen[s] = struct{}{}
		out = append(out, []byte(s))
	}
	for _, secret := range secrets {
		if secret == "" {
			continue
		}
		raw := []byte(secret)
		add(secret)
		add(base64.StdEncoding.EncodeToString(raw))
		add(base64.RawStdEncoding.EncodeToString(raw))
		add(base64.URLEncoding.EncodeToString(raw))
		add(base64.RawURLEncoding.EncodeToString(raw))
		for _, variant := range buildSecretVariants([]string{secret}) {
			add(variant)
		}
	}
	sort.Slice(out, func(i, j int) bool { return len(out[i]) > len(out[j]) })
	return out
}

// fileContainsSecretPatterns streams path in bounded chunks with an overlap of
// the longest pattern so a credential cannot hide across a chunk boundary.
func fileContainsSecretPatterns(ctx context.Context, path string, patterns [][]byte) (bool, error) {
	if err := ctx.Err(); err != nil {
		return false, err
	}
	if len(patterns) == 0 {
		return false, nil
	}
	maxLen := 1
	for _, p := range patterns {
		if len(p) > maxLen {
			maxLen = len(p)
		}
	}
	file, err := os.Open(path)
	if err != nil {
		return false, err
	}
	defer file.Close()
	chunk := 64 << 10
	if chunk < maxLen {
		chunk = maxLen
	}
	buf := make([]byte, chunk+maxLen-1)
	keep := 0
	for {
		if err := ctx.Err(); err != nil {
			return false, err
		}
		n, readErr := file.Read(buf[keep:])
		if err := ctx.Err(); err != nil {
			return false, err
		}
		total := keep + n
		window := buf[:total]
		if containsSecretBytes(window, patterns) {
			return true, nil
		}
		if readErr != nil {
			if errors.Is(readErr, io.EOF) {
				return false, nil
			}
			return false, readErr
		}
		carry := maxLen - 1
		if total <= carry {
			keep = total
			continue
		}
		copy(buf, buf[total-carry:total])
		keep = carry
	}
}
