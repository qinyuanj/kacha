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
	contributorsMaxPages      = 10
	contributorsTTL           = 5 * time.Minute
	contributorsFetchTimeout  = 5 * time.Second
	contributorsMaxRunes      = 32
	contributorsResponseLimit = 4 << 20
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
	for page := 1; page <= contributorsMaxPages; page++ {
		rows, ok := s.fetchContributorPage(ctx, page)
		if !ok {
			return []string{}, false
		}
		issues = append(issues, rows...)
		if len(rows) < contributorsPageSize {
			break
		}
	}
	return contributorsFromIssues(issues), true
}

func (s *Service) fetchContributorPage(ctx context.Context, page int) ([]contributorIssue, bool) {
	query := url.Values{}
	query.Set("state", "all")
	query.Set("type", "issues")
	query.Set("limit", strconv.Itoa(contributorsPageSize))
	query.Set("page", strconv.Itoa(page))
	endpoint := s.apiURL("/repos/"+s.cfg.OwnerRepo+"/issues") + "?" + query.Encode()

	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, nil)
	if err != nil {
		return nil, false
	}
	req.Header.Set("Accept", "application/json")
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, false
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, false
	}
	// 多读一个字节以区分「恰好达到上限」和「响应被截断」：截断后的合法 JSON 前缀不能被当作完整名单接纳。
	data, err := io.ReadAll(io.LimitReader(resp.Body, contributorsResponseLimit+1))
	if err != nil {
		return nil, false
	}
	if len(data) > contributorsResponseLimit {
		return nil, false
	}
	var rows []contributorIssue
	if err := json.Unmarshal(data, &rows); err != nil {
		return nil, false
	}
	if rows == nil {
		return nil, false
	}
	return rows, true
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
