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

	ctx, cancel := context.WithTimeout(context.Background(), contributorsFetchTimeout)
	defer cancel()

	names, ok := s.fetchContributors(ctx)

	cache.mu.Lock()
	if !ok || ctx.Err() != nil {
		names = []string{}
		ok = false
	}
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

func (s *Service) contributorsHTTPClient() *http.Client {
	client := *s.client
	client.Jar = nil
	client.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &client
}

func (s *Service) fetchContributors(ctx context.Context) ([]string, bool) {
	client := s.contributorsHTTPClient()
	issues := make([]contributorIssue, 0, contributorsPageSize)
	remainingBytes := int64(contributorsTotalLimit)
	for page := 1; page <= contributorsMaxPages && len(issues) < contributorsMaxIssues; page++ {
		if ctx.Err() != nil {
			return []string{}, false
		}
		pageLimit := min(int64(contributorsResponseLimit), remainingBytes)
		room := contributorsMaxIssues - len(issues)
		rows, totalRows, readBytes, hasNext, ok := s.fetchContributorPage(ctx, client, page, pageLimit, room)
		if !ok {
			return []string{}, false
		}
		remainingBytes -= readBytes
		issues = append(issues, rows...)
		if totalRows == 0 || (totalRows < contributorsPageSize && !hasNext) {
			// 空页一律结束；短非空页仅在 Link 明确提示 rel=next 时续页；
			// 满页保持旧逻辑探测下一页，避免 canonical 等无关 Link 截断分页。
			break
		}
	}
	return contributorsFromIssues(issues), true
}

func (s *Service) fetchContributorPage(ctx context.Context, client *http.Client, page int, pageLimit int64, maxRows int) (rows []contributorIssue, totalRows int, readBytes int64, hasNext bool, ok bool) {
	query := url.Values{}
	query.Set("state", "all")
	query.Set("type", "issues")
	query.Set("limit", strconv.Itoa(contributorsPageSize))
	query.Set("page", strconv.Itoa(page))
	endpoint := s.apiURL(s.issuesPath()) + "?" + query.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, 0, 0, false, false
	}
	req.URL.User = nil
	req.Header.Set("Accept", "application/json")
	resp, err := client.Do(req)
	if err != nil {
		return nil, 0, 0, false, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, 0, 0, false, false
	}
	rows, totalRows, readBytes, ok = decodeContributorPage(ctx, resp.Body, pageLimit, maxRows)
	if !ok {
		return nil, 0, 0, false, false
	}
	return rows, totalRows, readBytes, parseLinkHasNext(resp.Header.Values("Link")), true
}

type ctxReader struct {
	ctx context.Context
	r   io.Reader
}

func (cr ctxReader) Read(p []byte) (int, error) {
	if err := cr.ctx.Err(); err != nil {
		return 0, err
	}
	n, err := cr.r.Read(p)
	if ctxErr := cr.ctx.Err(); ctxErr != nil {
		return n, ctxErr
	}
	return n, err
}

// decodeContributorPage streams a single JSON array element by element so a
// large issue body is discarded instead of buffering the whole response, and
// retains at most maxRows elements while still validating every remaining
// element, rejecting null rows, trailing data, context cancellation, or any
// response that actually reads more than limit bytes (including whitespace).
func decodeContributorPage(ctx context.Context, r io.Reader, limit int64, maxRows int) ([]contributorIssue, int, int64, bool) {
	if limit < 0 {
		return nil, 0, 0, false
	}
	lr := &io.LimitedReader{R: ctxReader{ctx: ctx, r: r}, N: limit + 1}
	dec := json.NewDecoder(lr)
	first, err := dec.Token()
	if err != nil {
		return nil, 0, 0, false
	}
	if delim, ok := first.(json.Delim); !ok || delim != '[' {
		return nil, 0, 0, false
	}
	var rows []contributorIssue
	if maxRows > 0 {
		rows = make([]contributorIssue, 0, min(maxRows, contributorsPageSize))
	}
	var scratch contributorIssue
	var scratchUser giteaUser
	totalRows := 0
	for dec.More() {
		if len(rows) < maxRows {
			if len(rows) == cap(rows) {
				nextCap := min(maxRows, max(cap(rows)*2, contributorsPageSize))
				grown := make([]contributorIssue, len(rows), nextCap)
				copy(grown, rows)
				rows = grown
			}
			rows = rows[:len(rows)+1]
			p := &rows[len(rows)-1]
			if err := dec.Decode(&p); err != nil || p == nil {
				return nil, 0, 0, false
			}
		} else {
			scratchUser = giteaUser{}
			scratch = contributorIssue{User: &scratchUser}
			p := &scratch
			if err := dec.Decode(&p); err != nil || p == nil {
				return nil, 0, 0, false
			}
		}
		totalRows++
	}
	closing, err := dec.Token()
	if err != nil {
		return nil, 0, 0, false
	}
	if delim, ok := closing.(json.Delim); !ok || delim != ']' {
		return nil, 0, 0, false
	}
	// 数组结束后只允许 EOF：拒绝第二段 JSON 或尾随垃圾。
	if _, err := dec.Token(); err != io.EOF {
		return nil, 0, 0, false
	}
	// 排空解码器之外的剩余字节并核对真实读取量：恰好 limit 字节仍接纳，
	// 实际读到 limit+1 字节（包括合法 JSON 后的超限尾随空白）一律拒绝；
	// 即使数组已读完，这里通过 ctxReader 的读取也会同时校验上下文状态。
	if _, err := io.Copy(io.Discard, lr); err != nil || lr.N == 0 {
		return nil, 0, 0, false
	}
	return rows, totalRows, (limit + 1) - lr.N, true
}

// parseLinkHasNext inspects RFC 8288 Link header values for a positive rel=next
// pagination hint. Target URIs inside <...> are skipped verbatim in one linear
// pass and never parsed or followed; malformed entries never produce next, while
// subsequent Link header values are still inspected.
func parseLinkHasNext(values []string) bool {
	for _, value := range values {
		rest := value
		for {
			rest = strings.TrimLeft(rest, " \t,")
			if rest == "" {
				break
			}
			if rest[0] != '<' {
				end, ok := scanQuotedUntil(rest, ',')
				if !ok || end >= len(rest) {
					break
				}
				rest = rest[end+1:]
				continue
			}
			closeIdx := -1
			malformed := false
			for i := 1; i < len(rest); i++ {
				if rest[i] == '>' {
					closeIdx = i
					break
				}
				if rest[i] == '<' {
					malformed = true
				}
			}
			if closeIdx < 0 {
				break
			}
			after := rest[closeIdx+1:]
			end, ok := scanQuotedUntil(after, ',')
			if !ok {
				break
			}
			if !malformed && linkParamsHaveNextRel(after[:end]) {
				return true
			}
			if end >= len(after) {
				break
			}
			rest = after[end+1:]
		}
	}
	return false
}

// scanQuotedUntil returns the index of the first unquoted delim byte in s and
// whether every quoted-string before it closed cleanly (handling HTTP
// quoted-pair escapes).
func scanQuotedUntil(s string, delim byte) (int, bool) {
	inQuotes := false
	for i := 0; i < len(s); i++ {
		c := s[i]
		if inQuotes {
			if c == '\\' {
				if i+1 >= len(s) {
					return len(s), false
				}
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
		if c == delim {
			return i, true
		}
	}
	return len(s), !inQuotes
}

// linkParamsHaveNextRel validates all semicolon-separated parameters of one Link
// entry and reports whether its first rel parameter contains "next". Any
// malformed parameter invalidates the entry; valueless extension tokens are
// allowed per RFC 8288 §3, while bare rel without a value is rejected.
func linkParamsHaveNextRel(params string) bool {
	rest := strings.TrimLeft(params, " \t")
	if rest == "" || rest[0] != ';' {
		return false
	}
	rest = rest[1:]
	hasFirstRel := false
	firstRelIsNext := false
	for {
		end, ok := scanQuotedUntil(rest, ';')
		if !ok {
			return false
		}
		key, rawVal, hasEq := strings.Cut(rest[:end], "=")
		key = strings.Trim(key, " \t")
		if !isHTTPToken(key) {
			return false
		}
		isRel := strings.EqualFold(key, "rel")
		if !hasEq {
			if isRel {
				return false
			}
		} else {
			val, valid := decodeLinkParamValue(rawVal)
			if !valid {
				return false
			}
			if isRel && !hasFirstRel {
				hasFirstRel = true
				for _, token := range strings.Fields(val) {
					if strings.EqualFold(token, "next") {
						firstRelIsNext = true
						break
					}
				}
			}
		}
		if end >= len(rest) {
			break
		}
		rest = rest[end+1:]
	}
	return firstRelIsNext
}

func isHTTPTokenChar(c byte) bool {
	if (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z') || (c >= '0' && c <= '9') {
		return true
	}
	switch c {
	case '!', '#', '$', '%', '&', '\'', '*', '+', '-', '.', '^', '_', '`', '|', '~':
		return true
	}
	return false
}

func isHTTPToken(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if !isHTTPTokenChar(s[i]) {
			return false
		}
	}
	return true
}

func isHTTPQuotedByte(c byte) bool {
	return c == '\t' || (c >= 0x20 && c != 0x7f)
}

func decodeLinkParamValue(raw string) (string, bool) {
	s := strings.Trim(raw, " \t")
	if s == "" {
		return "", false
	}
	if s[0] != '"' {
		if !isHTTPToken(s) {
			return "", false
		}
		return s, true
	}
	if len(s) < 2 || s[len(s)-1] != '"' {
		return "", false
	}
	var b strings.Builder
	b.Grow(len(s) - 2)
	for i := 1; i < len(s)-1; i++ {
		switch s[i] {
		case '\\':
			if i+1 >= len(s)-1 || !isHTTPQuotedByte(s[i+1]) {
				return "", false
			}
			i++
			b.WriteByte(s[i])
		case '"':
			return "", false
		default:
			if !isHTTPQuotedByte(s[i]) {
				return "", false
			}
			b.WriteByte(s[i])
		}
	}
	return b.String(), true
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
