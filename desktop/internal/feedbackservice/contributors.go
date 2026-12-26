package feedbackservice

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"
)

const (
	contributorsPageSize      = 50
	contributorsMaxIssues     = 500
	contributorsMaxPages      = 25
	contributorsTTL           = 5 * time.Minute
	contributorsFetchTimeout  = 5 * time.Second
	contributorsMaxRunes      = 32
	contributorsResponseLimit = 32 << 20
	contributorsTotalLimit    = 64 << 20
)

type contributorCache struct {
	mu      sync.Mutex
	names   []string
	at      time.Time
	valid   bool
	loading chan struct{}
	gen     uint64
}

type contributorIssue struct {
	Number      int        `json:"number"`
	PullRequest *struct{}  `json:"pull_request"`
	User        *giteaUser `json:"user"`
}

// Contributors returns display names from public feedback issues. Network
// failures are deliberately silent: this is optional enrichment for the
// changelog dialog and must never block offline use.
func (s *Service) Contributors() []string {
	cache := &s.contributors
	cache.mu.Lock()
	if cache.valid && s.now().Before(cache.at.Add(contributorsTTL)) {
		names := append([]string{}, cache.names...)
		cache.mu.Unlock()
		return names
	}
	if cache.loading != nil {
		wait := cache.loading
		cache.mu.Unlock()
		<-wait
		cache.mu.Lock()
		if cache.valid && s.now().Before(cache.at.Add(contributorsTTL)) {
			names := append([]string{}, cache.names...)
			cache.mu.Unlock()
			return names
		}
		cache.mu.Unlock()
		return []string{}
	}

	done := make(chan struct{})
	cache.loading = done
	startGen := cache.gen
	cache.mu.Unlock()

	names, ok := s.fetchContributors()

	cache.mu.Lock()
	if ok && cache.gen == startGen {
		cache.names = append([]string{}, names...)
		cache.at = s.now()
		cache.valid = true
	}
	if cache.loading == done {
		cache.loading = nil
	}
	close(done)
	cache.mu.Unlock()
	return append([]string{}, names...)
}

func (s *Service) invalidateContributors() {
	cache := &s.contributors
	cache.mu.Lock()
	cache.valid = false
	cache.names = nil
	cache.at = time.Time{}
	cache.loading = nil
	cache.gen++
	cache.mu.Unlock()
}

func (s *Service) fetchContributors() ([]string, bool) {
	ctx, cancel := context.WithTimeout(context.Background(), contributorsFetchTimeout)
	defer cancel()

	issues := make([]contributorIssue, 0, contributorsPageSize)
	remainingBytes := int64(contributorsTotalLimit)
	for page := 1; page <= contributorsMaxPages && len(issues) < contributorsMaxIssues; page++ {
		pageLimit := min(int64(contributorsResponseLimit), remainingBytes)
		rows, readBytes, hasLink, hasNext, ok := s.fetchContributorPage(ctx, page, pageLimit)
		if !ok {
			return []string{}, false
		}
		remainingBytes -= readBytes
		if room := contributorsMaxIssues - len(issues); len(rows) > room {
			// 上游可能忽略 limit 参数；无论服务端返回多少条，处理总量都严格封顶。
			rows = rows[:room]
		}
		issues = append(issues, rows...)
		if len(rows) == 0 {
			// 空页即使带 Link: rel="next" 也视为成功结束，避免无意义翻页。
			break
		}
		if hasLink {
			// Link 头只作分页提示：其中的 URL 从不解析或跟随，下一页仍由固定主机与递增页码构造。
			if !hasNext {
				break
			}
		} else if len(rows) < contributorsPageSize {
			break
		}
	}
	return contributorsFromIssues(issues), true
}

func (s *Service) fetchContributorPage(ctx context.Context, page int, pageLimit int64) (rows []contributorIssue, readBytes int64, hasLink bool, hasNext bool, ok bool) {
	query := url.Values{}
	query.Set("state", "all")
	query.Set("type", "issues")
	query.Set("limit", strconv.Itoa(contributorsPageSize))
	query.Set("page", strconv.Itoa(page))
	endpoint := s.apiURL(s.issuesPath()) + "?" + query.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, 0, false, false, false
	}
	req.Header.Set("Accept", "application/json")
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, 0, false, false, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, 0, false, false, false
	}
	rows, readBytes, ok = decodeContributorPage(resp.Body, pageLimit)
	if !ok {
		return nil, 0, false, false, false
	}
	hasLink, hasNext = parseLinkNext(resp.Header.Values("Link"))
	return rows, readBytes, hasLink, hasNext, true
}

// decodeContributorPage streams a single JSON array element by element so a
// large issue body is discarded instead of buffering the whole response. It
// accepts only one top-level array with no trailing data, and rejects any
// response that actually reads more than limit bytes (including whitespace).
func decodeContributorPage(r io.Reader, limit int64) ([]contributorIssue, int64, bool) {
	lr := &io.LimitedReader{R: r, N: limit + 1}
	dec := json.NewDecoder(lr)
	first, err := dec.Token()
	if err != nil {
		return nil, 0, false
	}
	if delim, ok := first.(json.Delim); !ok || delim != '[' {
		return nil, 0, false
	}
	rows := make([]contributorIssue, 0)
	for dec.More() {
		var row contributorIssue
		if err := dec.Decode(&row); err != nil {
			return nil, 0, false
		}
		rows = append(rows, row)
	}
	closing, err := dec.Token()
	if err != nil {
		return nil, 0, false
	}
	if delim, ok := closing.(json.Delim); !ok || delim != ']' {
		return nil, 0, false
	}
	// 数组结束后只允许 EOF：拒绝第二段 JSON 或尾随垃圾。
	if _, err := dec.Token(); err != io.EOF {
		return nil, 0, false
	}
	// 排空解码器之外的剩余字节并核对真实读取量：恰好 limit 字节仍接纳，
	// 实际读到 limit+1 字节（包括合法 JSON 后的超限尾随空白）一律拒绝。
	if _, err := io.Copy(io.Discard, lr); err != nil || lr.N == 0 {
		return nil, 0, false
	}
	return rows, (limit + 1) - lr.N, true
}

// parseLinkNext inspects RFC 8288 Link header values for a rel="next" hint.
// The angle-bracketed URL is skipped verbatim and never parsed or followed, so
// commas or rel="next" text inside a URL cannot influence pagination. Only the
// parameter list after each complete <...> entry is inspected.
func parseLinkNext(values []string) (hasLink bool, hasNext bool) {
	for _, value := range values {
		rest := value
		for {
			open := strings.IndexByte(rest, '<')
			if open < 0 {
				break
			}
			closeRel := strings.IndexByte(rest[open+1:], '>')
			if closeRel < 0 {
				break
			}
			closeIdx := open + 1 + closeRel
			// 畸形头里嵌套的 '<' 说明前一个 '<' 没有形成完整条目，从内层重新扫描。
			if nested := strings.IndexByte(rest[open+1:closeIdx], '<'); nested >= 0 {
				rest = rest[open+1+nested:]
				continue
			}
			hasLink = true
			after := rest[closeIdx+1:]
			end := len(after)
			inQuotes := false
			for i := 0; i < len(after); i++ {
				c := after[i]
				if inQuotes {
					if c == '\\' {
						i++
						continue
					}
					if c == '"' {
						inQuotes = false
					}
					continue
				}
				if c == '"' {
					inQuotes = true
					continue
				}
				if c == ',' {
					end = i
					break
				}
			}
			if linkParamsHaveNextRel(after[:end]) {
				hasNext = true
			}
			if end >= len(after) {
				break
			}
			rest = after[end+1:]
		}
	}
	return hasLink, hasNext
}

// linkParamsHaveNextRel splits one link's parameters on unquoted semicolons
// and reports whether a rel parameter contains the case-insensitive token "next".
func linkParamsHaveNextRel(params string) bool {
	inQuotes := false
	start := 0
	for i := 0; i <= len(params); i++ {
		if i < len(params) {
			c := params[i]
			if inQuotes {
				if c == '\\' {
					i++
					continue
				}
				if c == '"' {
					inQuotes = false
				}
				continue
			}
			if c == '"' {
				inQuotes = true
				continue
			}
			if c != ';' {
				continue
			}
		}
		segment := params[start:i]
		start = i + 1
		key, value, found := strings.Cut(segment, "=")
		if !found || !strings.EqualFold(strings.TrimSpace(key), "rel") {
			continue
		}
		value = strings.TrimSpace(value)
		if len(value) >= 2 && value[0] == '"' && value[len(value)-1] == '"' {
			value = value[1 : len(value)-1]
		}
		for _, word := range strings.Fields(value) {
			if strings.EqualFold(word, "next") {
				return true
			}
		}
	}
	return false
}

// contributorsFromIssues is the independent pure selection/ordering step.
func contributorsFromIssues(issues []contributorIssue) []string {
	ordered := append([]contributorIssue(nil), issues...)
	sort.SliceStable(ordered, func(i, j int) bool { return ordered[i].Number < ordered[j].Number })

	names := make([]string, 0)
	seen := make(map[string]struct{})
	for _, issue := range ordered {
		if issue.PullRequest != nil || issue.User == nil {
			continue
		}
		name, ok := contributorName(*issue.User)
		if !ok {
			continue
		}
		key := strings.ToLower(name)
		if _, exists := seen[key]; exists {
			continue
		}
		seen[key] = struct{}{}
		names = append(names, name)
	}
	return names
}

func contributorName(user giteaUser) (string, bool) {
	switch strings.ToLower(strings.TrimSpace(user.Login)) {
	case "qinyuanj", "admin", "root":
		return "", false
	}

	candidate := strings.TrimSpace(user.FullName)
	if candidate == "" {
		candidate = strings.TrimSpace(user.Login)
	}
	if first, _, found := strings.Cut(candidate, "-"); found {
		candidate = first
	}
	candidate = cleanContributorName(candidate)
	switch strings.ToLower(candidate) {
	case "", "覃远杰", "qinyuanj", "匿名":
		return "", false
	}
	return candidate, true
}

func cleanContributorName(raw string) string {
	var b strings.Builder
	pendingSpace := false
	for _, r := range raw {
		if unicode.IsSpace(r) {
			if b.Len() > 0 {
				pendingSpace = true
			}
			continue
		}
		if unicode.IsControl(r) || unicode.Is(unicode.Cf, r) {
			continue
		}
		if pendingSpace {
			b.WriteByte(' ')
			pendingSpace = false
		}
		b.WriteRune(r)
	}
	name := strings.Trim(b.String(), " \t\r\n、,，;；")
	runes := []rune(name)
	if len(runes) > contributorsMaxRunes {
		runes = runes[:contributorsMaxRunes]
	}
	return strings.Trim(string(runes), " \t\r\n、,，;；")
}
