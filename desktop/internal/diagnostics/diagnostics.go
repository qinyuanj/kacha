package diagnostics

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"runtime"
	"sort"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/localstore"
	"github.com/qinyuanj/kacha/desktop/internal/redaction"
)

const (
	maxLogEntries   = 200
	maxFieldCount   = 24
	maxFieldBytes   = 2048
	maxBundleBytes  = 4 << 20
	maxLogFileBytes = 1 << 20
	redacted        = redaction.Marker
)

var (
	sensitiveField = regexp.MustCompile(`(?i)(authorization|api[-_]?key|gateway[-_]?key|access[-_]?key|private[-_]?key|token|secret|password|credential|client[-_]?secret)`)

	hostnameOnce   sync.Once
	cachedHostname string

	endpointURLPattern       = regexp.MustCompile(`(?i)https?://[^\s"'<>，。；）)]+`)
	endpointLookupPattern    = regexp.MustCompile(`(?i)\blookup\s+[^\s:"'<>，。；）)]+`)
	endpointHostPortPattern  = regexp.MustCompile(`(?i)\b[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*:\d{1,5}(?:/[^\s"'<>，。；）)]*)?`)
	endpointIPv6Pattern      = regexp.MustCompile(`\[[0-9a-fA-F:]+\](?::\d{1,5})?(?:/[^\s"'<>，。；）)]*)?`)
	endpointHostPattern      = regexp.MustCompile(`(?i)\b(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}(?:/[^\s"'<>，。；）)]*)?`)
	endpointIPv4Pattern      = regexp.MustCompile(`\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?(?:/[^\s"'<>，。；）)]*)?`)
	endpointLocalhostPattern = regexp.MustCompile(`(?i)\blocalhost(?::\d{1,5})?(?:/[^\s"'<>，。；）)]*)?`)

	ignoredFileExtensions = map[string]bool{
		"json": true, "jsonl": true, "png": true, "jpg": true, "jpeg": true, "webp": true,
		"mp4": true, "mov": true, "webm": true, "zip": true, "txt": true, "log": true,
		"bak": true, "tmp": true, "protected": true, "ugcpack": true, "ugcboard": true,
	}
)

func localHostname() string {
	hostnameOnce.Do(func() {
		if host, err := os.Hostname(); err == nil {
			cachedHostname = host
		}
	})
	return cachedHostname
}

const logFileName = "diagnostics.log.jsonl"

var saveDialog = func(opts mygo.SaveDialogOptions) (string, error) { return mygo.Dialog.Save(opts) }

type Outcome struct {
	OK      bool   `json:"ok"`
	Kind    string `json:"kind"`
	Message string `json:"message"`
	Bytes   int64  `json:"bytes"`
}

type logEntry struct {
	At     string            `json:"at"`
	Kind   string            `json:"kind"`
	Fields map[string]string `json:"fields"`
}

type Service struct {
	version string
	roots   *dataroot.Roots
	secrets func() []string

	mu          sync.Mutex
	logs        []logEntry
	dropped     int
	seenSecrets []string
}

func NewFollowing(version string, roots *dataroot.Roots, secrets func() []string) *Service {
	return &Service{version: version, roots: roots, secrets: orNone(secrets)}
}

func orNone(secrets func() []string) func() []string {
	if secrets == nil {
		return func() []string { return nil }
	}
	return secrets
}

func (s *Service) Root() string {
	return s.roots.Current()
}

func truncate(s string, max int) string {
	if len(s) <= max {
		return s
	}
	runes := []rune(s)
	if len(runes) > max {
		runes = runes[:max]
	}
	return string(runes) + "...(truncated)"
}

func redactText(text string, secrets []string) string {
	if host := localHostname(); host != "" {
		text = strings.ReplaceAll(text, host, redacted)
	}
	for _, secret := range secrets {
		if secret != "" {
			text = strings.ReplaceAll(text, secret, redacted)
		}
	}
	text = redaction.Redact(text)
	// Defense in depth for legacy raw transport errors: diagnostics must not
	// carry source base URLs, hosts or request paths.
	text = endpointURLPattern.ReplaceAllString(text, redacted)
	text = endpointLookupPattern.ReplaceAllString(text, "lookup "+redacted)
	text = endpointHostPortPattern.ReplaceAllString(text, redacted)
	text = endpointIPv6Pattern.ReplaceAllString(text, redacted)
	text = endpointIPv4Pattern.ReplaceAllString(text, redacted)
	text = endpointLocalhostPattern.ReplaceAllString(text, redacted)
	text = endpointHostPattern.ReplaceAllStringFunc(text, func(m string) string {
		if !strings.Contains(m, "/") {
			if dot := strings.LastIndexByte(m, '.'); dot >= 0 && ignoredFileExtensions[strings.ToLower(m[dot+1:])] {
				return m
			}
		}
		return redacted
	})
	return truncate(text, maxFieldBytes)
}

func (s *Service) knownSecrets() []string {
	current := s.secrets()
	for _, secret := range current {
		if secret == "" {
			continue
		}
		known := false
		for _, seen := range s.seenSecrets {
			if seen == secret {
				known = true
				break
			}
		}
		if !known {
			s.seenSecrets = append(s.seenSecrets, secret)
		}
	}
	out := make([]string, 0, len(current)+len(s.seenSecrets))
	out = append(out, current...)
	out = append(out, s.seenSecrets...)
	return out
}

func (s *Service) Log(kind string, fields map[string]string) {
	s.mu.Lock()
	defer s.mu.Unlock()

	if len(s.logs) >= maxLogEntries {
		copy(s.logs, s.logs[1:])
		s.logs = s.logs[:len(s.logs)-1]
		s.dropped++
	}
	secrets := s.knownSecrets()
	safe := make(map[string]string)
	keys := make([]string, 0, len(fields))
	for k := range fields {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	for _, k := range keys {
		if len(safe) >= maxFieldCount {
			s.dropped++
			continue
		}
		name := truncate(k, 128)
		if sensitiveField.MatchString(name) {
			safe[name] = redacted
			continue
		}
		safe[name] = redactText(fields[k], secrets)
	}
	entry := logEntry{
		At:     time.Now().UTC().Format(time.RFC3339),
		Kind:   truncate(kind, 128),
		Fields: safe,
	}
	s.logs = append(s.logs, entry)
	s.appendToFile(entry)
}

func (s *Service) appendToFile(entry logEntry) {
	line, err := json.Marshal(entry)
	if err != nil {
		return
	}
	path := filepath.Join(s.Root(), logFileName)
	if info, statErr := os.Stat(path); statErr == nil && info.Size() >= maxLogFileBytes {
		_ = os.Remove(path)
	}
	f, err := os.OpenFile(path, os.O_APPEND|os.O_CREATE|os.O_WRONLY, 0o600)
	if err != nil {
		return
	}
	defer func() { _ = f.Close() }()
	_, _ = f.Write(append(line, '\n'))
}

func (s *Service) readFileLogs() []logEntry {
	data, err := os.ReadFile(filepath.Join(s.Root(), logFileName))
	if err != nil {
		return nil
	}
	entries := []logEntry{}
	for _, line := range bytes.Split(data, []byte("\n")) {
		if len(line) == 0 {
			continue
		}
		var entry logEntry
		if err := json.Unmarshal(line, &entry); err != nil {
			continue
		}
		entries = append(entries, entry)
	}
	return entries
}

type collector struct {
	name    string
	limit   int
	collect func() ([]byte, error)
}

func (s *Service) allowlist() []collector {
	return []collector{
		{name: "diagnostics.json", limit: 64 << 10, collect: s.collectFacts},
		{name: "logs.jsonl", limit: 1 << 20, collect: s.collectLogs},
		{name: "README.txt", limit: 8 << 10, collect: collectReadme},
	}
}

func (s *Service) collectFacts() ([]byte, error) {
	info, err := os.Stat(s.Root())
	if err != nil {
		return nil, fmt.Errorf("数据根不可读: %w", err)
	}
	if !info.IsDir() {
		return nil, errors.New("数据根不是目录")
	}
	count := 0
	entries, err := os.ReadDir(filepath.Join(s.Root(), localstore.BoardsDir))
	if err == nil {
		for _, e := range entries {
			if !e.IsDir() && !strings.HasSuffix(e.Name(), ".bak") {
				count++
			}
		}
	}
	s.mu.Lock()
	hasSecret := len(s.knownSecrets()) > 0
	dropped := s.dropped
	s.mu.Unlock()
	facts := map[string]any{
		"version": s.version,
		"platform": map[string]string{
			"os":   runtime.GOOS,
			"arch": runtime.GOARCH,
			"go":   runtime.Version(),
		},
		"runtime": map[string]any{
			"credential_present": hasSecret,
			"board_count":        count,
			"boards_readable":    err == nil,
		},
		"captured_at":  time.Now().UTC().Format(time.RFC3339),
		"dropped_logs": dropped,
		"redaction":    "sensitive fields, known secrets and bearer tokens are replaced with " + redacted,
	}
	data, err := json.MarshalIndent(facts, "", "  ")
	if err != nil {
		return nil, fmt.Errorf("序列化诊断事实失败: %w", err)
	}
	return append(data, '\n'), nil
}

func (s *Service) collectLogs() ([]byte, error) {
	s.mu.Lock()
	snapshot := make([]logEntry, len(s.logs))
	copy(snapshot, s.logs)
	entries := s.readFileLogs()
	s.mu.Unlock()

	seen := make(map[string]bool, len(entries))
	for _, entry := range entries {
		seen[entryKey(entry)] = true
	}
	for _, entry := range snapshot {
		key := entryKey(entry)
		if seen[key] {
			continue
		}
		seen[key] = true
		entries = append(entries, entry)
	}
	if len(entries) > maxLogEntries {
		entries = entries[len(entries)-maxLogEntries:]
	}
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	for _, entry := range entries {
		if err := enc.Encode(entry); err != nil {
			return nil, fmt.Errorf("序列化日志失败: %w", err)
		}
	}
	return buf.Bytes(), nil
}

func entryKey(entry logEntry) string {
	fields := make([]string, 0, len(entry.Fields))
	for name, value := range entry.Fields {
		fields = append(fields, name+"="+value)
	}
	sort.Strings(fields)
	return entry.At + "|" + entry.Kind + "|" + strings.Join(fields, ",")
}

func collectReadme() ([]byte, error) {
	return []byte("Kacha 诊断包（脱敏）\n\n" +
		"diagnostics.json：版本、平台与运行状态；凭据只报是否存在，画板只报数量。\n" +
		"logs.jsonl：有限条数的脱敏日志；敏感字段、已知密钥与鉴权串以 [REDACTED] 代替。\n\n" +
		"本包不包含 API 密钥、鉴权头、画板内容、任务目录或画板包。\n"), nil
}

func (s *Service) bundle() ([]byte, error) {
	var buf bytes.Buffer
	zw := zip.NewWriter(&buf)
	total := 0
	for _, item := range s.allowlist() {
		data, err := item.collect()
		if err != nil {
			_ = zw.Close()
			return nil, fmt.Errorf("采集 %s 失败: %w", item.name, err)
		}
		if len(data) > item.limit {
			_ = zw.Close()
			return nil, fmt.Errorf("采集 %s 超过容量上限", item.name)
		}
		total += len(data)
		if total > maxBundleBytes {
			_ = zw.Close()
			return nil, errors.New("诊断包超过容量上限")
		}
		w, err := zw.Create(item.name)
		if err != nil {
			_ = zw.Close()
			return nil, err
		}
		if _, err := w.Write(data); err != nil {
			_ = zw.Close()
			return nil, err
		}
	}
	if err := zw.Close(); err != nil {
		return nil, err
	}
	return buf.Bytes(), nil
}

type BundleOutcome struct {
	OK      bool   `json:"ok"`
	Kind    string `json:"kind"`
	Message string `json:"message,omitempty"`
	Name    string `json:"name"`
	Data    []byte `json:"data"`
	Bytes   int    `json:"bytes"`
}

func (s *Service) Bundle() BundleOutcome {
	data, err := s.bundle()
	if err != nil {
		return BundleOutcome{Kind: "failed", Message: "采集诊断信息失败：" + err.Error()}
	}
	return BundleOutcome{OK: true, Kind: "saved", Name: "diagnostics.zip", Data: data, Bytes: len(data)}
}

func (s *Service) Export() (Outcome, error) {
	target, err := saveDialog(mygo.SaveDialogOptions{
		Title:       "导出诊断包",
		DefaultPath: "kacha-diagnostics-" + time.Now().Format("20060102-150405") + ".zip",
		Filters:     []mygo.FileFilter{{Name: "诊断包", Extensions: []string{"zip"}}},
	})
	if err != nil {
		return Outcome{}, err
	}
	if target == "" {
		return Outcome{OK: false, Kind: "cancelled", Message: "已取消导出诊断包"}, nil
	}
	data, err := s.bundle()
	if err != nil {
		return Outcome{OK: false, Kind: "failed", Message: "采集诊断信息失败：" + err.Error()}, nil
	}
	if err := os.WriteFile(target, data, 0o600); err != nil {
		return Outcome{OK: false, Kind: "failed", Message: "写入诊断包失败：" + err.Error()}, nil
	}
	return Outcome{OK: true, Bytes: int64(len(data))}, nil
}
