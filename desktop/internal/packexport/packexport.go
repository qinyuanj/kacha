package packexport

import (
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"sort"
	"strings"

	"github.com/qinyuanj/kacha/desktop/internal/pathguard"
	"github.com/qinyuanj/kacha/desktop/internal/redaction"
	"github.com/qinyuanj/kacha/desktop/internal/taskref"
)

const (
	KindInvalid   = "invalid"
	KindCancelled = "cancelled"
	KindFailed    = "failed"
)

const (
	StepCheck = "check"
	StepPack  = "pack"
)

type Error struct {
	Kind    string
	Step    string
	Message string
}

func (e *Error) Error() string { return e.Message }

func invalidf(format string, args ...any) *Error {
	return &Error{Kind: KindInvalid, Step: StepCheck, Message: fmt.Sprintf(format, args...)}
}

func failedf(format string, args ...any) *Error {
	return &Error{Kind: KindFailed, Step: StepPack, Message: fmt.Sprintf(format, args...)}
}

type Fact struct {
	Entry  string `json:"entry"`
	Size   int64  `json:"size"`
	Sha256 string `json:"sha256"`
}

type TextEntry struct {
	Entry string `json:"entry"`
	Text  string `json:"text"`
}

type FileEntry struct {
	Source string `json:"source"`
	Entry  string `json:"entry"`
}

type Spec struct {
	Texts    []TextEntry `json:"texts"`
	TaskDirs []string    `json:"task_dirs"`
	Files    []FileEntry `json:"files"`
	Omitted  []string    `json:"omitted"`
}

type Progress struct {
	Step       string `json:"step"`
	Done       int    `json:"done"`
	Total      int    `json:"total"`
	BytesDone  int64  `json:"bytes_done"`
	BytesTotal int64  `json:"bytes_total"`
	Detail     string `json:"detail"`
}

type Result struct {
	TaskDirs int   `json:"task_dirs"`
	Bytes    int64 `json:"bytes"`
}

type item struct {
	entry  string
	source string
	data   []byte
}

func Facts(root string, spec Spec) ([]Fact, *Error) {
	items, err := collect(root, spec, true)
	if err != nil {
		return nil, err
	}
	facts := make([]Fact, 0, len(items))
	for _, it := range items {
		if it.data != nil {
			sum := sha256.Sum256(it.data)
			facts = append(facts, Fact{Entry: it.entry, Size: int64(len(it.data)), Sha256: fmt.Sprintf("%x", sum)})
			continue
		}
		info, err := os.Lstat(it.source)
		if err != nil || !info.Mode().IsRegular() {
			return nil, invalidf("包源文件读不出来：%s", it.entry)
		}
		sum, err := fileSha256(it.source)
		if err != nil {
			return nil, failedf("算哈希失败：%v", err)
		}
		facts = append(facts, Fact{Entry: it.entry, Size: info.Size(), Sha256: sum})
	}
	return facts, nil
}

func fileSha256(path string) (string, error) {
	file, err := os.Open(path)
	if err != nil {
		return "", err
	}
	defer file.Close()
	hash := sha256.New()
	if _, err := io.Copy(hash, file); err != nil {
		return "", err
	}
	return fmt.Sprintf("%x", hash.Sum(nil)), nil
}

func collect(root string, spec Spec, includeOmitted bool) ([]item, *Error) {
	omitted := map[string]bool{}
	for _, entry := range spec.Omitted {
		if !safePath(entry) {
			return nil, invalidf("duplicates 含无效路径：%s", entry)
		}
		omitted[entry] = true
	}
	items := []item{}
	for _, dir := range spec.TaskDirs {
		if !taskref.IsTaskDir(dir) {
			return nil, invalidf("任务目录路径无效：%s", dir)
		}
		abs := filepath.Join(root, filepath.FromSlash(dir))
		if !pathguard.Inside(root, abs) {
			return nil, invalidf("任务目录越出数据根：%s", dir)
		}
		found, err := walkTaskDir(root, abs, dir, omitted, includeOmitted)
		if err != nil {
			return nil, err
		}
		items = append(items, found...)
	}
	for _, file := range spec.Files {
		if !safePath(file.Entry) {
			return nil, invalidf("包内路径无效：%s", file.Entry)
		}
		abs := filepath.Clean(file.Source)
		if !filepath.IsAbs(abs) {
			abs = filepath.Join(root, abs)
		}
		if !pathguard.Inside(root, abs) {
			return nil, invalidf("源文件越出数据根：%s", file.Source)
		}
		if !omitted[file.Entry] || includeOmitted {
			items = append(items, item{entry: file.Entry, source: abs})
		}
	}
	sort.Slice(items, func(i, j int) bool { return items[i].entry < items[j].entry })
	if err := checkPaths(items, spec, omitted, includeOmitted); err != nil {
		return nil, err
	}
	for i := range items {
		prepared, err := prepareItemData(items[i])
		if err != nil {
			return nil, err
		}
		items[i] = prepared
	}
	return items, nil
}

func isTaskRemoteJSON(entry string) bool {
	parts := strings.Split(entry, "/")
	return len(parts) == 3 && taskref.IsTaskDir(parts[0]+"/"+parts[1]) && parts[2] == "remote.json"
}

func isTaskOutcomeJSON(entry string) bool {
	parts := strings.Split(entry, "/")
	return len(parts) == 3 && taskref.IsTaskDir(parts[0]+"/"+parts[1]) && parts[2] == "outcome.json"
}

var (
	endpointURLPattern       = regexp.MustCompile(`(?i)https?://[^\s"'<>，。；）)]+`)
	endpointLookupPattern    = regexp.MustCompile(`(?i)\blookup\s+[^\s:"'<>，。；）)]+`)
	endpointHostPortPattern  = regexp.MustCompile(`(?i)\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*:\d{1,5}(?:/[^\s"'<>，。；）)]*)?`)
	endpointIPv6Pattern      = regexp.MustCompile(`\[[0-9a-fA-F:]+\](?::\d{1,5})?(?:/[^\s"'<>，。；）)]*)?`)
	endpointHostPattern      = regexp.MustCompile(`(?i)\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?:/[^\s"'<>，。；）)]*)?`)
	endpointIPv4Pattern      = regexp.MustCompile(`\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?:/[^\s"'<>，。；）)]*)?`)
	endpointLocalhostPattern = regexp.MustCompile(`(?i)\blocalhost(?::\d{1,5})?(?:/[^\s"'<>，。；）)]*)?`)
)

var ignoredFileExtensions = map[string]bool{
	"json": true, "jsonl": true, "png": true, "jpg": true, "jpeg": true, "webp": true,
	"mp4": true, "mov": true, "webm": true, "zip": true, "txt": true, "log": true,
	"bak": true, "tmp": true, "protected": true, "ugcpack": true, "ugcboard": true,
}

// scrubNetworkEndpointText is a pack-export fallback for legacy generation
// errors already persisted on disk: remove any URL/host/path and generic
// credential patterns before such text can enter a shared pack.
func scrubNetworkEndpointText(text string) string {
	text = endpointURLPattern.ReplaceAllString(text, redaction.Marker)
	text = endpointLookupPattern.ReplaceAllString(text, "lookup "+redaction.Marker)
	text = endpointHostPortPattern.ReplaceAllString(text, redaction.Marker)
	text = endpointIPv6Pattern.ReplaceAllString(text, redaction.Marker)
	text = endpointIPv4Pattern.ReplaceAllString(text, redaction.Marker)
	text = endpointLocalhostPattern.ReplaceAllString(text, redaction.Marker)
	text = endpointHostPattern.ReplaceAllStringFunc(text, func(m string) string {
		if !strings.Contains(m, "/") {
			if dot := strings.LastIndexByte(m, '.'); dot >= 0 && ignoredFileExtensions[strings.ToLower(m[dot+1:])] {
				return m
			}
		}
		return redaction.Marker
	})
	return redaction.Redact(text)
}

// sanitizeOutcomeJSON scrubs legacy task outcome error text in packaged copies.
// The local task directory stays untouched; only the packed bytes change.
func sanitizeOutcomeJSON(raw []byte) ([]byte, bool) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return nil, false
	}
	changed := false
	for _, key := range []string{"detail", "message", "error", "reason", "label"} {
		rawValue, ok := fields[key]
		if !ok {
			continue
		}
		var text string
		if json.Unmarshal(rawValue, &text) != nil {
			continue
		}
		clean := scrubNetworkEndpointText(text)
		if clean == text {
			continue
		}
		encoded, err := json.Marshal(clean)
		if err != nil {
			continue
		}
		fields[key] = encoded
		changed = true
	}
	if !changed {
		return nil, false
	}
	out, err := json.MarshalIndent(fields, "", "  ")
	if err != nil {
		return nil, false
	}
	return append(out, '\n'), true
}

func unsafeReceiptField(key string, raw json.RawMessage) bool {
	var value string
	if json.Unmarshal(raw, &value) != nil {
		return true
	}
	if decoded, err := url.PathUnescape(value); err == nil {
		value = decoded
	}
	if key == "request_id" {
		return scrubNetworkEndpointText(value) != value
	}
	return endpointURLPattern.MatchString(value) || endpointHostPortPattern.MatchString(value)
}

func sanitizeRemoteJSON(raw []byte) ([]byte, bool) {
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return nil, false
	}
	_, blockResume := fields["base_url"]
	delete(fields, "base_url")
	changed := false
	for _, key := range []string{"request_id", "remote_task_id", "poll_path"} {
		value, ok := fields[key]
		if !ok || !unsafeReceiptField(key, value) {
			continue
		}
		changed = true
		if key == "remote_task_id" {
			fields[key], _ = json.Marshal(redaction.Marker)
		} else {
			delete(fields, key)
		}
		if key != "request_id" {
			blockResume = true
		}
	}
	if blockResume {
		fields["base_url_redacted"] = json.RawMessage("true")
	} else if !changed {
		return nil, false
	}
	out, err := json.MarshalIndent(fields, "", "  ")
	if err != nil {
		return nil, false
	}
	return append(out, '\n'), true
}

func prepareItemData(it item) (item, *Error) {
	if isTaskOutcomeJSON(it.entry) {
		info, err := os.Lstat(it.source)
		if err != nil || !info.Mode().IsRegular() {
			return item{}, invalidf("包源文件读不出来：%s", it.entry)
		}
		raw, err := os.ReadFile(it.source)
		if err != nil {
			return item{}, failedf("读包源文件失败：%v", err)
		}
		if sanitized, changed := sanitizeOutcomeJSON(raw); changed {
			it.data = sanitized
		}
		return it, nil
	}
	if !isTaskRemoteJSON(it.entry) {
		return it, nil
	}
	info, err := os.Lstat(it.source)
	if err != nil || !info.Mode().IsRegular() {
		return item{}, invalidf("包源文件读不出来：%s", it.entry)
	}
	raw, err := os.ReadFile(it.source)
	if err != nil {
		return item{}, failedf("读包源文件失败：%v", err)
	}
	if sanitized, changed := sanitizeRemoteJSON(raw); changed {
		it.data = sanitized
		return it, nil
	}
	// A task's remote.json must never be copied verbatim unless it is a
	// readable object with no address field; fail closed on malformed records
	// so a damaged file cannot leak a literal base_url into a shared pack.
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(raw, &fields); err != nil || fields == nil {
		return item{}, invalidf("任务目录的 remote.json 无法解析，不能安全导出：%s", it.entry)
	}
	return it, nil
}

func checkPaths(items []item, spec Spec, omitted map[string]bool, includeOmitted bool) *Error {
	seen := map[string]bool{}
	for _, it := range items {
		if seen[it.entry] {
			return invalidf("包内路径重复：%s", it.entry)
		}
		seen[it.entry] = true
	}
	for _, text := range spec.Texts {
		if !safePath(text.Entry) || seen[text.Entry] {
			return invalidf("文本条目路径无效或重复：%s", text.Entry)
		}
		seen[text.Entry] = true
	}
	if !includeOmitted {
		for entry := range omitted {
			if seen[entry] {
				return invalidf("被省略的路径同时出现在包里：%s", entry)
			}
		}
	}
	return nil
}

func walkTaskDir(root, abs, rel string, omitted map[string]bool, includeOmitted bool) ([]item, *Error) {
	items := []item{}
	err := filepath.WalkDir(abs, func(path string, entry os.DirEntry, err error) error {
		if err != nil {
			return failedf("读任务目录失败：%v", err)
		}
		if entry.Type()&os.ModeSymlink != 0 {
			return invalidf("任务目录含符号链接：%s", path)
		}
		if entry.IsDir() {
			return nil
		}
		name, err := filepath.Rel(root, path)
		if err != nil {
			return failedf("算包内路径失败：%v", err)
		}
		packPath := filepath.ToSlash(name)
		if !safePath(packPath) {
			return invalidf("包内路径无效：%s", packPath)
		}
		if omitted[packPath] && !includeOmitted {
			return nil
		}
		items = append(items, item{entry: packPath, source: path})
		return nil
	})
	if err != nil {
		return nil, failedf("读任务目录失败：%v", err)
	}
	return items, nil
}

func safePath(name string) bool {
	if name == "" {
		return false
	}
	for _, segment := range strings.Split(name, "/") {
		if segment == "" || segment == "." || segment == ".." || strings.ContainsAny(segment, "\\:") {
			return false
		}
		for _, r := range segment {
			if r < 0x20 || r == 0x7f {
				return false
			}
		}
	}
	return true
}
