package feedbackservice

import (
	"context"
	"encoding/json"
	"io"
	"net/http"
	"net/netip"
	"net/url"
	"sort"
	"strconv"
	"strings"
	"sync"
	"time"
	"unicode"

	"github.com/qinyuanj/kacha/contracts"
)

const (
	contributorsPageSize      = 50
	contributorsMaxIssues     = 500
	contributorsMaxPages      = 25
	contributorsTTL           = 5 * time.Minute
	contributorsFetchTimeout  = 5 * time.Second
	contributorsResponseLimit = 32 << 20
	contributorsTotalLimit    = 64 << 20
)

type ctxLock struct {
	initOnce sync.Once
	sem      chan struct{}
}

func (l *ctxLock) token() chan struct{} {
	l.initOnce.Do(func() {
		l.sem = make(chan struct{}, 1)
	})
	return l.sem
}

func (l *ctxLock) lock() {
	l.token() <- struct{}{}
}

func contextExpired(ctx context.Context) bool {
	if ctx.Err() != nil {
		return true
	}
	if deadline, ok := ctx.Deadline(); ok && !time.Now().Before(deadline) {
		return true
	}
	return false
}

func (l *ctxLock) lockContext(ctx context.Context) bool {
	if contextExpired(ctx) {
		return false
	}
	sem := l.token()
	select {
	case sem <- struct{}{}:
		if contextExpired(ctx) {
			<-sem
			return false
		}
		return true
	case <-ctx.Done():
		return false
	}
}

func (l *ctxLock) unlock() {
	<-l.token()
}

type contributorFetch struct {
	done   chan struct{}
	ctx    context.Context
	cancel context.CancelFunc
	names  []string
	ok     bool
}

type contributorCache struct {
	lock    ctxLock
	names   []string
	at      time.Time
	valid   bool
	loading *contributorFetch
	gen     uint64
}

type contributorIssue struct {
	Number      int        `json:"number"`
	PullRequest *struct{}  `json:"pull_request"`
	User        *giteaUser `json:"user"`
}

// Contributors returns display names from public feedback issues. Network
// failures and deadline expiration are deliberately silent: this is optional
// enrichment for the changelog dialog and must never block offline use.
func (s *Service) Contributors() []string {
	ctx, cancel := context.WithTimeout(context.Background(), contributorsFetchTimeout)
	defer cancel()
	return s.contributorsWithContext(ctx)
}

func (s *Service) contributorsWithContext(ctx context.Context) []string {
	cache := &s.contributors
	if !cache.lock.lockContext(ctx) {
		return []string{}
	}
	if cache.valid {
		now := s.now()
		if contextExpired(ctx) {
			cache.lock.unlock()
			return []string{}
		}
		if now.Before(cache.at.Add(contributorsTTL)) {
			names := append([]string{}, cache.names...)
			cache.lock.unlock()
			if contextExpired(ctx) {
				return []string{}
			}
			return names
		}
	}
	if cache.loading != nil {
		select {
		case <-cache.loading.done:
			cache.loading = nil
		default:
			if contextExpired(cache.loading.ctx) {
				cache.loading = nil
			}
		}
	}
	fetch := cache.loading
	if fetch == nil {
		var fetchCtx context.Context
		var fetchCancel context.CancelFunc
		if deadline, ok := ctx.Deadline(); ok {
			fetchCtx, fetchCancel = context.WithDeadline(context.Background(), deadline)
		} else {
			fetchCtx, fetchCancel = context.WithTimeout(context.Background(), contributorsFetchTimeout)
		}
		fetch = &contributorFetch{
			done:   make(chan struct{}),
			ctx:    fetchCtx,
			cancel: fetchCancel,
		}
		cache.loading = fetch
		startGen := cache.gen
		cache.lock.unlock()
		go s.runContributorFetch(fetch, startGen)
	} else {
		cache.lock.unlock()
	}

	select {
	case <-fetch.done:
		if !fetch.ok || contextExpired(ctx) {
			return []string{}
		}
		names := append([]string{}, fetch.names...)
		if contextExpired(ctx) {
			return []string{}
		}
		return names
	case <-ctx.Done():
		return []string{}
	}
}

func (s *Service) runContributorFetch(fetch *contributorFetch, startGen uint64) {
	defer fetch.cancel()

	names, ok := s.fetchContributors(fetch.ctx)

	if ok && !contextExpired(fetch.ctx) && s.contributors.lock.lockContext(fetch.ctx) {
		sameGen := s.contributors.gen == startGen
		var cachedNames []string
		var cachedAt time.Time
		if sameGen && !contextExpired(fetch.ctx) {
			cachedNames = append([]string{}, names...)
			cachedAt = s.now()
		}
		if !contextExpired(fetch.ctx) {
			if sameGen {
				s.contributors.names = cachedNames
				s.contributors.at = cachedAt
				s.contributors.valid = true
			}
			fetch.names = names
			fetch.ok = true
		}
		if s.contributors.loading == fetch {
			s.contributors.loading = nil
		}
		close(fetch.done)
		s.contributors.lock.unlock()
		return
	}

	// 失败或期限已过时直接关闭 done 并退出，不再无期限等待缓存锁；
	// 至多一个已完结的 loading 由后续入口或失效逻辑回收，且绝不干扰后起刷新。
	close(fetch.done)
}

func (s *Service) invalidateContributors() {
	cache := &s.contributors
	cache.lock.lock()
	cache.valid = false
	cache.names = nil
	cache.at = time.Time{}
	cache.loading = nil
	cache.gen++
	cache.lock.unlock()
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

// parseLinkHasNext scans Link header values linearly for an entry with a
// syntactically valid URI-reference target, no explicit anchor parameter
// (per RFC 8288 §3.2, since this parser does not resolve link contexts), and
// a valid first rel parameter containing "next". Target and extension relation
// URIs are checked for syntax only and are never followed or resolved as
// request targets; malformed or anchored entries are skipped so later valid
// entries or headers can still match.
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
			target := rest[1:closeIdx]
			after := rest[closeIdx+1:]
			end, ok := scanQuotedUntil(after, ',')
			if !ok {
				break
			}
			if !malformed && isValidLinkTargetURI(target) && linkParamsHaveNextRel(after[:end]) {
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

func isASCIIAlpha(c byte) bool {
	return (c >= 'a' && c <= 'z') || (c >= 'A' && c <= 'Z')
}

func isASCIIDigit(c byte) bool {
	return c >= '0' && c <= '9'
}

func isASCIIHex(c byte) bool {
	return isASCIIDigit(c) || (c >= 'a' && c <= 'f') || (c >= 'A' && c <= 'F')
}

func isRFC3986Unreserved(c byte) bool {
	return isASCIIAlpha(c) || isASCIIDigit(c) || c == '-' || c == '.' || c == '_' || c == '~'
}

func isRFC3986SubDelim(c byte) bool {
	switch c {
	case '!', '$', '&', '\'', '(', ')', '*', '+', ',', ';', '=':
		return true
	}
	return false
}

func isRFC3986Char(c byte) bool {
	if isRFC3986Unreserved(c) || isRFC3986SubDelim(c) {
		return true
	}
	switch c {
	case ':', '/', '?', '#', '[', ']', '@':
		return true
	}
	return false
}

func isASCIIDigits(s string) bool {
	for i := 0; i < len(s); i++ {
		if !isASCIIDigit(s[i]) {
			return false
		}
	}
	return true
}

func isValidURIScheme(s string) bool {
	if s == "" || !isASCIIAlpha(s[0]) {
		return false
	}
	for i := 1; i < len(s); i++ {
		c := s[i]
		if !isASCIIAlpha(c) && !isASCIIDigit(c) && c != '+' && c != '-' && c != '.' {
			return false
		}
	}
	return true
}

// isValidIPvFuture checks RFC 3986 §3.2.2:
// IPvFuture = "v" 1*HEXDIG "." 1*( unreserved / sub-delims / ":" ).
func isValidIPvFuture(s string) bool {
	if len(s) < 4 || (s[0] != 'v' && s[0] != 'V') {
		return false
	}
	i := 1
	for i < len(s) && isASCIIHex(s[i]) {
		i++
	}
	if i == 1 || i >= len(s) || s[i] != '.' || i+1 >= len(s) {
		return false
	}
	for j := i + 1; j < len(s); j++ {
		c := s[j]
		if !isRFC3986Unreserved(c) && !isRFC3986SubDelim(c) && c != ':' {
			return false
		}
	}
	return true
}

// isValidPctRun checks an already percent-validated slice against
// *( unreserved / pct-encoded / sub-delims [ / ":" ] ).
func isValidPctRun(s string, allowColon bool) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '%' {
			i += 2
			continue
		}
		if isRFC3986Unreserved(c) || isRFC3986SubDelim(c) || (allowColon && c == ':') {
			continue
		}
		return false
	}
	return true
}

// parseValidURIReference checks RFC 3986 ASCII URI-reference syntax only;
// it never returns a parsed URL or influences any HTTP request target.
func parseValidURIReference(raw string) (hasScheme bool, ok bool) {
	seenHash := false
	for i := 0; i < len(raw); i++ {
		c := raw[i]
		if c == '%' {
			if i+2 >= len(raw) || !isASCIIHex(raw[i+1]) || !isASCIIHex(raw[i+2]) {
				return false, false
			}
			i += 2
			continue
		}
		if c == '#' {
			if seenHash {
				return false, false
			}
			seenHash = true
		}
		if !isRFC3986Char(c) {
			return false, false
		}
	}
	scheme := ""
	afterScheme := raw
	for i := 0; i < len(raw); i++ {
		if raw[i] == '/' || raw[i] == '?' || raw[i] == '#' {
			break
		}
		if raw[i] == ':' {
			if !isValidURIScheme(raw[:i]) {
				return false, false
			}
			scheme = raw[:i]
			afterScheme = raw[i+1:]
			break
		}
	}
	rawRest := afterScheme
	checkURI := raw
	if strings.HasPrefix(afterScheme, "//") {
		rawAuth := afterScheme[2:]
		rawRest = ""
		if end := strings.IndexAny(rawAuth, "/?#"); end >= 0 {
			rawRest = rawAuth[end:]
			rawAuth = rawAuth[:end]
		}
		if !isValidRawAuthority(rawAuth) {
			return false, false
		}
		// Go net/url.Parse rejects valid RFC 3986 percent-encoded reg-names and
		// IPvFuture literals. After strict raw authority validation above, pass
		// a fixed placeholder host strictly for stdlib syntax validation of the
		// remaining components; this synthetic string is never used for requests.
		prefix := ""
		if scheme != "" {
			prefix = scheme + ":"
		}
		checkURI = prefix + "//example.invalid" + rawRest
	}
	if strings.ContainsAny(rawRest, "[]") {
		return false, false
	}
	if _, err := url.Parse(checkURI); err != nil {
		return false, false
	}
	return scheme != "", true
}

func isValidRawAuthority(rawAuth string) bool {
	if strings.Count(rawAuth, "@") > 1 {
		return false
	}
	rawHostPort := rawAuth
	if rawUser, rest, hasUser := strings.Cut(rawAuth, "@"); hasUser {
		if !isValidPctRun(rawUser, true) {
			return false
		}
		rawHostPort = rest
	}
	if strings.HasPrefix(rawHostPort, "[") {
		closeIdx := strings.IndexByte(rawHostPort, ']')
		if closeIdx <= 1 {
			return false
		}
		literal := rawHostPort[1:closeIdx]
		afterBracket := rawHostPort[closeIdx+1:]
		if afterBracket != "" && (afterBracket[0] != ':' || !isASCIIDigits(afterBracket[1:])) {
			return false
		}
		if isValidIPvFuture(literal) {
			return true
		}
		if strings.ContainsAny(literal, "%[]") {
			return false
		}
		addr, err := netip.ParseAddr(literal)
		return err == nil && addr.Is6() && addr.Zone() == ""
	}
	rawHost := rawHostPort
	if host, port, hasPort := strings.Cut(rawHostPort, ":"); hasPort {
		if !isASCIIDigits(port) {
			return false
		}
		rawHost = host
	}
	return isValidPctRun(rawHost, false)
}

func isValidLinkTargetURI(raw string) bool {
	_, ok := parseValidURIReference(raw)
	return ok
}

// isRegRelType checks RFC 8288 reg-rel-type syntax (matched case-insensitively):
// starts with an ASCII letter followed by letters, digits, '.', or '-'.
func isRegRelType(s string) bool {
	if s == "" || !isASCIIAlpha(s[0]) {
		return false
	}
	for i := 1; i < len(s); i++ {
		c := s[i]
		if !isASCIIAlpha(c) && !isASCIIDigit(c) && c != '.' && c != '-' {
			return false
		}
	}
	return true
}

// isValidRelType accepts either a registered relation type or a syntactically
// valid absolute URI extension relation (scheme required; never followed).
func isValidRelType(s string) bool {
	if isRegRelType(s) {
		return true
	}
	hasScheme, ok := parseValidURIReference(s)
	return ok && hasScheme
}

func parseRelHasNext(val string) (hasNext bool, valid bool) {
	if val == "" || val[0] == ' ' || val[len(val)-1] == ' ' {
		return false, false
	}
	for i := 0; i < len(val); {
		start := i
		for i < len(val) && val[i] != ' ' {
			i++
		}
		token := val[start:i]
		if !isValidRelType(token) {
			return false, false
		}
		if strings.EqualFold(token, "next") {
			hasNext = true
		}
		for i < len(val) && val[i] == ' ' {
			i++
		}
	}
	return hasNext, true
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
// malformed parameter or explicit anchor parameter (case-insensitive, per
// RFC 8288 §3.2) invalidates the entry; valueless extension tokens are
// allowed per RFC 8288 §3, a bare first rel is rejected and cannot be rescued
// by a later rel, while a subsequent bare rel after a valid first rel is
// ignored per RFC 8288 §3.3 as valid valueless parameter syntax.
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
		if strings.EqualFold(key, "anchor") {
			return false
		}
		isRel := strings.EqualFold(key, "rel")
		if !hasEq {
			if isRel && !hasFirstRel {
				return false
			}
		} else {
			val, valid := decodeLinkParamValue(rawVal)
			if !valid {
				return false
			}
			if isRel && !hasFirstRel {
				hasFirstRel = true
				next, validRel := parseRelHasNext(val)
				if !validRel {
					return false
				}
				firstRelIsNext = next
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
		key := contributorDedupKey(name)
		if _, exists := seen[key]; exists {
			continue
		}
		seen[key] = struct{}{}
		names = append(names, name)
	}
	return names
}

// contributorDedupKey normalizes contributor names for cross-language
// deduplication using the pinned Unicode CaseFolding table shared with the
// TypeScript client; unlisted code points stay unchanged without unicode.ToLower.
func contributorDedupKey(name string) string {
	return contracts.FoldCase(name)
}

func contributorName(user giteaUser) (string, bool) {
	switch contracts.FoldCase(strings.TrimSpace(user.Login)) {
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
	switch contracts.FoldCase(candidate) {
	case "", "覃远杰", "qinyuanj", "匿名":
		return "", false
	}
	return candidate, true
}

// cleanContributorName normalizes a live contributor name using the shared
// contracts/contributor-thanks.json limits, edge separators, and preserved
// Unicode join controls (ZWNJ/ZWJ). Unicode White_Space (including U+0085,
// excluding U+FEFF) collapses to a single ASCII space; other Cc/Cf characters
// (including U+FEFF and bidi controls) are removed, and names with no visible
// characters left after normalization or truncation return empty.
func cleanContributorName(raw string) string {
	policy := contracts.ContributorThanks
	var b strings.Builder
	pendingSpace := false
	for _, r := range raw {
		if unicode.Is(unicode.White_Space, r) {
			if b.Len() > 0 {
				pendingSpace = true
			}
			continue
		}
		if (unicode.Is(unicode.Cc, r) || unicode.Is(unicode.Cf, r)) && !strings.ContainsRune(policy.PreservedJoinControls, r) {
			continue
		}
		if pendingSpace {
			b.WriteByte(' ')
			pendingSpace = false
		}
		b.WriteRune(r)
	}
	name := strings.Trim(b.String(), policy.EdgeSeparators)
	runes := []rune(name)
	if len(runes) > policy.MaxRunes {
		runes = runes[:policy.MaxRunes]
	}
	name = strings.Trim(string(runes), policy.EdgeSeparators)
	if !hasVisibleContributorRune(name, policy) {
		return ""
	}
	return name
}

func hasVisibleContributorRune(s string, policy contracts.ContributorThanksPolicy) bool {
	for _, r := range s {
		if !strings.ContainsRune(policy.EdgeSeparators, r) && !strings.ContainsRune(policy.PreservedJoinControls, r) {
			return true
		}
	}
	return false
}
