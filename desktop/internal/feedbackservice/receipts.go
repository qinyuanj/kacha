package feedbackservice

import (
	"context"
	"crypto/sha256"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path/filepath"
	"sort"
	"strconv"
	"strings"
	"time"
)

const (
	feedbackStateFilename = "feedback-state.json"
	feedbackStateVersion  = 1
	maxSubmittedNumbers   = 100
	mineCacheTTL          = 2 * time.Minute
	readTimeout           = 5 * time.Second
	threadTimeout         = 10 * time.Second
	listMaxBytes          = 2 << 20
	threadMaxBytes        = 4 << 20
	threadTotalBytes      = 16 << 20
	threadPageSize        = 50
	threadMaxPages        = 5
)

const (
	KindNoIdentity = "no_identity"
	KindNotFound   = "not_found"
)

type receiptState struct {
	FormatVersion    int                   `json:"format_version"`
	Login            string                `json:"login,omitempty"`
	DisplayName      string                `json:"display_name,omitempty"`
	UserID           int64                 `json:"user_id,omitempty"`
	SubmittedNumbers []int                 `json:"submitted_numbers,omitempty"`
	ReadState        map[string]readCursor `json:"read_state,omitempty"`
}

type readCursor struct {
	LastSeenCommentID int64  `json:"last_seen_comment_id,omitempty"`
	LastSeenUpdatedAt string `json:"last_seen_updated_at,omitempty"`
	LastSeenStatus    string `json:"last_seen_status,omitempty"`
}

type MarkReadSpec struct {
	Number        int    `json:"number"`
	UpdatedAt     string `json:"updated_at"`
	Status        string `json:"status"`
	LastCommentID int64  `json:"last_comment_id,omitempty"`
}

type FeedbackListItem struct {
	Number      int    `json:"number"`
	Title       string `json:"title"`
	Status      string `json:"status"`
	StatusLabel string `json:"status_label"`
	Comments    int    `json:"comments"`
	UpdatedAt   string `json:"updated_at"`
	CreatedAt   string `json:"created_at"`
	HTMLURL     string `json:"html_url"`
	Unread      bool   `json:"unread"`
}

type MineListOutcome struct {
	OK             bool               `json:"ok"`
	Kind           string             `json:"kind"`
	Message        string             `json:"message"`
	IdentityReady  bool               `json:"identity_ready"`
	FromCache      bool               `json:"from_cache"`
	Degraded       bool               `json:"degraded"`
	Items          []FeedbackListItem `json:"items"`
	UnreadCount    int                `json:"unread_count"`
	NeedsInfoCount int                `json:"needs_info_count"`
}

type FeedbackComment struct {
	ID        int64  `json:"id"`
	Body      string `json:"body"`
	Author    string `json:"author"`
	CreatedAt string `json:"created_at"`
	UpdatedAt string `json:"updated_at"`
}

type ThreadOutcome struct {
	OK          bool              `json:"ok"`
	Kind        string            `json:"kind"`
	Message     string            `json:"message"`
	Number      int               `json:"number"`
	Title       string            `json:"title"`
	Body        string            `json:"body"`
	HTMLURL     string            `json:"html_url"`
	Status      string            `json:"status"`
	StatusLabel string            `json:"status_label"`
	CreatedAt   string            `json:"created_at"`
	UpdatedAt   string            `json:"updated_at"`
	Comments    []FeedbackComment `json:"comments"`
}

type mineCacheEntry struct {
	at       time.Time
	gen      uint64
	identity string
	result   MineListOutcome
}

type mineFlight struct {
	done     chan struct{}
	gen      uint64
	identity string
	result   MineListOutcome
}

func isValidStatus(status string) bool {
	switch status {
	case StatusQueued, StatusNeedsInfo, StatusPromoted, StatusReleased, StatusWontfix, StatusClosed:
		return true
	default:
		return false
	}
}

func statusLabel(status string) string {
	switch status {
	case StatusNeedsInfo:
		return StatusLabelNeedsInfo
	case StatusReleased:
		return StatusLabelReleased
	case StatusPromoted:
		return StatusLabelPromoted
	case StatusWontfix:
		return StatusLabelWontfix
	case StatusClosed:
		return StatusLabelClosed
	default:
		return StatusLabelQueued
	}
}

func receiptStatusOf(issue giteaIssue) string {
	has := func(name string) bool {
		for _, label := range issue.Labels {
			if label.Name == name {
				return true
			}
		}
		return false
	}
	open := strings.EqualFold(issue.State, "open")
	if open && has("feedback/needs-info") {
		return StatusNeedsInfo
	}
	if has("feedback/released") {
		return StatusReleased
	}
	if has("feedback/promoted") {
		return StatusPromoted
	}
	if has("feedback/wontfix") {
		return StatusWontfix
	}
	if open {
		return StatusQueued
	}
	return StatusClosed
}

func (s *Service) statePath() string {
	if s.cfg.RootFunc == nil {
		return ""
	}
	root := strings.TrimSpace(s.cfg.RootFunc())
	if root == "" {
		return ""
	}
	return filepath.Join(root, feedbackStateFilename)
}

func normalizeReceiptState(state *receiptState) {
	if state.FormatVersion != feedbackStateVersion {
		state.FormatVersion = feedbackStateVersion
	}
	state.Login = strings.TrimSpace(state.Login)
	state.DisplayName = strings.TrimSpace(state.DisplayName)
	if state.ReadState == nil {
		state.ReadState = map[string]readCursor{}
	}
	seen := map[int]bool{}
	out := make([]int, 0, min(len(state.SubmittedNumbers), maxSubmittedNumbers))
	for _, number := range state.SubmittedNumbers {
		if number <= 0 || seen[number] {
			continue
		}
		seen[number] = true
		out = append(out, number)
		if len(out) >= maxSubmittedNumbers {
			break
		}
	}
	state.SubmittedNumbers = out
}

func (s *Service) loadReceiptState() receiptState {
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	return s.loadReceiptStateUnlocked()
}

func (s *Service) loadReceiptStateUnlocked() receiptState {
	state := receiptState{FormatVersion: feedbackStateVersion, ReadState: map[string]readCursor{}}
	path := s.statePath()
	if path == "" {
		return state
	}
	file, err := os.Open(path)
	if err != nil {
		return state
	}
	defer file.Close()
	raw, err := io.ReadAll(io.LimitReader(file, 1<<20))
	if err != nil {
		return state
	}
	var parsed receiptState
	if json.Unmarshal(raw, &parsed) != nil || (parsed.FormatVersion != 0 && parsed.FormatVersion != feedbackStateVersion) {
		return state
	}
	parsed.FormatVersion = feedbackStateVersion
	normalizeReceiptState(&parsed)
	return parsed
}

func (s *Service) saveReceiptStateUnlocked(state receiptState) error {
	path := s.statePath()
	if path == "" {
		return nil
	}
	normalizeReceiptState(&state)
	raw, err := json.MarshalIndent(state, "", "  ")
	if err != nil {
		return err
	}
	root := filepath.Dir(path)
	if err := os.MkdirAll(root, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(root, ".feedback-state-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	cleanup := func() {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
	}
	if _, err := tmp.Write(raw); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Sync(); err != nil {
		cleanup()
		return err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	if err := os.Rename(tmpName, path); err != nil {
		_ = os.Remove(tmpName)
		return err
	}
	return nil
}

func (s *Service) updateReceiptState(update func(*receiptState) bool) error {
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	state := s.loadReceiptStateUnlocked()
	if !update(&state) {
		return nil
	}
	return s.saveReceiptStateUnlocked(state)
}

func (s *Service) clearReceiptState() error {
	s.stateMu.Lock()
	defer s.stateMu.Unlock()
	path := s.statePath()
	if path == "" {
		return nil
	}
	err := os.Remove(path)
	if errors.Is(err, os.ErrNotExist) {
		return nil
	}
	return err
}

func (s *Service) rememberIdentity(user giteaUser) error {
	return s.rememberIdentityAt(user, s.resetGenSnapshot())
}

func (s *Service) rememberIdentityAt(user giteaUser, gen uint64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.resetGen != gen {
		return nil
	}
	previous := s.loadReceiptState()
	changedIdentity := previous.Login != "" && (previous.Login != user.Login || previous.UserID != user.ID)
	err := s.updateReceiptState(func(state *receiptState) bool {
		if state.Login == user.Login && state.DisplayName == user.displayName() && state.UserID == user.ID {
			return false
		}
		state.Login = user.Login
		state.DisplayName = user.displayName()
		state.UserID = user.ID
		return true
	})
	if changedIdentity {
		s.invalidateMineCache()
	}
	return err
}

func (s *Service) recordSubmittedIssue(user giteaUser, number int, gen uint64) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.resetGen != gen {
		return nil
	}
	err := s.updateReceiptState(func(state *receiptState) bool {
		state.Login = user.Login
		state.DisplayName = user.displayName()
		state.UserID = user.ID
		numbers := []int{number}
		for _, existing := range state.SubmittedNumbers {
			if existing != number {
				numbers = append(numbers, existing)
			}
		}
		if len(numbers) > maxSubmittedNumbers {
			numbers = numbers[:maxSubmittedNumbers]
		}
		state.SubmittedNumbers = numbers
		state.ReadState[strconv.Itoa(number)] = readCursor{LastSeenStatus: StatusQueued}
		return true
	})
	s.invalidateMineCache()
	return err
}

func (s *Service) activeAuthToken() string {
	if s.auth == nil {
		return ""
	}
	token, err := s.auth.Token()
	if err != nil {
		return ""
	}
	return strings.TrimSpace(token)
}

func (s *Service) resolveIdentity() (string, receiptState) {
	gen, resetting := s.beginIdentityRead()
	if resetting {
		return "", emptyReceiptState()
	}
	token, state, stale := s.resolveIdentityAt(gen)
	if stale {
		return "", emptyReceiptState()
	}
	return token, state
}

func emptyReceiptState() receiptState {
	return receiptState{FormatVersion: feedbackStateVersion, ReadState: map[string]readCursor{}}
}

func (s *Service) resolveIdentityAt(gen uint64) (string, receiptState, bool) {
	state := s.loadReceiptState()
	if !s.identityGenCurrent(gen) {
		return "", state, true
	}
	token := s.activeAuthToken()
	if !s.identityGenCurrent(gen) {
		return "", state, true
	}
	if token != "" {
		user, err := s.resolveUserAt(token, gen)
		if !s.identityGenCurrent(gen) {
			return "", state, true
		}
		if err == nil {
			_ = s.rememberIdentityAt(user, gen)
			state.Login = user.Login
			state.DisplayName = user.displayName()
			state.UserID = user.ID
		}
	}
	if !s.identityGenCurrent(gen) {
		return "", state, true
	}
	return token, state, false
}

func cloneMine(out MineListOutcome) MineListOutcome {
	out.Items = append([]FeedbackListItem(nil), out.Items...)
	return out
}

func (s *Service) invalidateMineCache() {
	s.mineMu.Lock()
	s.mineCache = nil
	s.mineMu.Unlock()
}

func (s *Service) ListMine(force bool) MineListOutcome {
	gen, resetting := s.beginIdentityRead()
	if resetting {
		return MineListOutcome{OK: true, Kind: KindNoIdentity, Message: "", Items: []FeedbackListItem{}}
	}
	token, state, staleGen := s.resolveIdentityAt(gen)
	if staleGen {
		return MineListOutcome{OK: true, Kind: KindNoIdentity, Message: "", Items: []FeedbackListItem{}}
	}
	login := strings.TrimSpace(state.Login)
	submitted := append([]int(nil), state.SubmittedNumbers...)
	if login == "" && len(submitted) == 0 {
		return MineListOutcome{OK: true, Kind: KindNoIdentity, Message: "", Items: []FeedbackListItem{}}
	}
	identity := mineIdentityKey(token, login, submitted)

	now := s.now()
	s.mineMu.Lock()
	var stale *MineListOutcome
	if s.mineCache != nil && s.mineCache.gen == gen && s.mineCache.identity == identity {
		copy := cloneMine(s.mineCache.result)
		stale = &copy
		if !force && now.Before(s.mineCache.at.Add(mineCacheTTL)) {
			copy.FromCache = true
			s.mineMu.Unlock()
			return copy
		}
	}
	if flight := s.mineFlight; flight != nil && flight.gen == gen && flight.identity == identity {
		s.mineMu.Unlock()
		<-flight.done
		if !s.identityGenCurrent(gen) {
			return MineListOutcome{OK: true, Kind: KindNoIdentity, Message: "", Items: []FeedbackListItem{}}
		}
		return cloneMine(flight.result)
	}
	flight := &mineFlight{done: make(chan struct{}), gen: gen, identity: identity}
	s.mineFlight = flight
	s.mineMu.Unlock()

	result := s.fetchMine(token, login, submitted)
	if !s.identityGenCurrent(gen) {
		result = MineListOutcome{OK: true, Kind: KindNoIdentity, Message: "", Items: []FeedbackListItem{}}
	} else if result.OK {
		s.mineMu.Lock()
		s.mineCache = &mineCacheEntry{at: s.now(), gen: gen, identity: identity, result: cloneMine(result)}
		s.mineMu.Unlock()
	} else if stale != nil {
		result.Items = stale.Items
		result.UnreadCount = stale.UnreadCount
		result.NeedsInfoCount = stale.NeedsInfoCount
		result.FromCache = true
		result.Degraded = true
	}

	s.mineMu.Lock()
	if s.mineFlight == flight {
		s.mineFlight = nil
	}
	flight.result = cloneMine(result)
	close(flight.done)
	s.mineMu.Unlock()
	return result
}

func mineIdentityKey(token, login string, submitted []int) string {
	if login != "" {
		return "login:" + strings.ToLower(login)
	}
	sum := sha256.Sum256([]byte(token))
	return fmt.Sprintf("token:%x:%v", sum, submitted)
}

type giteaIssue struct {
	Number      int          `json:"number"`
	Title       string       `json:"title"`
	Body        string       `json:"body"`
	State       string       `json:"state"`
	Comments    int          `json:"comments"`
	CreatedAt   string       `json:"created_at"`
	UpdatedAt   string       `json:"updated_at"`
	HTMLURL     string       `json:"html_url"`
	Labels      []giteaLabel `json:"labels"`
	PullRequest *struct{}    `json:"pull_request"`
	User        *giteaUser   `json:"user"`
}

type giteaLabel struct {
	Name string `json:"name"`
}

type giteaComment struct {
	ID        int64      `json:"id"`
	Body      string     `json:"body"`
	CreatedAt string     `json:"created_at"`
	UpdatedAt string     `json:"updated_at"`
	User      *giteaUser `json:"user"`
}

func (s *Service) readHTTPClient() *http.Client {
	client := *s.client
	client.Jar = nil
	client.CheckRedirect = func(*http.Request, []*http.Request) error {
		return http.ErrUseLastResponse
	}
	return &client
}

func (s *Service) getReadBytes(ctx context.Context, path, token string, limit int64) (int, []byte, error) {
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, s.apiURL(path), nil)
	if err != nil {
		return 0, nil, err
	}
	req.URL.User = nil
	req.Header.Set("Accept", "application/json")
	if token != "" {
		req.Header.Set("Authorization", "token "+token)
	}
	resp, err := s.readHTTPClient().Do(req)
	if err != nil {
		return 0, nil, err
	}
	defer resp.Body.Close()
	raw, err := io.ReadAll(io.LimitReader(resp.Body, limit+1))
	if err != nil {
		return resp.StatusCode, nil, err
	}
	if int64(len(raw)) > limit {
		return resp.StatusCode, nil, errors.New("Gitea 响应超过上限")
	}
	return resp.StatusCode, raw, nil
}

func (s *Service) getReadJSON(ctx context.Context, path, token string, limit int64, out any, allowNotFound bool) (int, error) {
	status, raw, err := s.getReadBytes(ctx, path, token, limit)
	if err != nil && status == 0 {
		return 0, err
	}
	if (status == http.StatusUnauthorized || status == http.StatusForbidden) && token != "" {
		status, raw, err = s.getReadBytes(ctx, path, "", limit)
		if err != nil && status == 0 {
			return 0, err
		}
	}
	if err != nil {
		return status, err
	}
	if status == http.StatusNotFound {
		if allowNotFound {
			return status, nil
		}
		return status, &giteaStatusError{status: status}
	}
	if status < 200 || status >= 300 {
		return status, &giteaStatusError{status: status}
	}
	if out != nil {
		if err := json.Unmarshal(raw, out); err != nil {
			return status, fmt.Errorf("解析 Gitea 响应失败：%w", err)
		}
	}
	return status, nil
}

func readFailureKind(err error) string {
	var urlErr *url.Error
	if errors.As(err, &urlErr) || errors.Is(err, context.DeadlineExceeded) || errors.Is(err, context.Canceled) {
		return KindUnreachable
	}
	return KindUnavailable
}

func (s *Service) fetchMine(token, login string, submitted []int) MineListOutcome {
	ctx, cancel := context.WithTimeout(context.Background(), readTimeout)
	defer cancel()

	var issues []giteaIssue
	if login != "" {
		query := url.Values{}
		query.Set("state", "all")
		query.Set("type", "issues")
		query.Set("created_by", login)
		query.Set("sort", "recentupdate")
		query.Set("limit", "20")
		query.Set("page", "1")
		path := s.issuesPath() + "?" + query.Encode()
		if _, err := s.getReadJSON(ctx, path, token, listMaxBytes, &issues, false); err != nil {
			kind := readFailureKind(err)
			return MineListOutcome{OK: false, Kind: kind, Message: MessageReadFailed, IdentityReady: true, Degraded: true, Items: []FeedbackListItem{}}
		}
	} else {
		if len(submitted) > 20 {
			submitted = submitted[:20]
		}
		for _, number := range submitted {
			var issue giteaIssue
			status, err := s.getReadJSON(ctx, fmt.Sprintf("%s/%d", s.issuesPath(), number), token, listMaxBytes, &issue, true)
			if err != nil {
				kind := readFailureKind(err)
				return MineListOutcome{OK: false, Kind: kind, Message: MessageReadFailed, IdentityReady: true, Degraded: true, Items: []FeedbackListItem{}}
			}
			if status == http.StatusNotFound || issue.PullRequest != nil {
				continue
			}
			issues = append(issues, issue)
		}
	}

	filtered := make([]giteaIssue, 0, len(issues))
	for _, issue := range issues {
		if issue.PullRequest != nil {
			continue
		}
		filtered = append(filtered, issue)
	}
	sort.SliceStable(filtered, func(i, j int) bool {
		return timeAfter(filtered[i].UpdatedAt, filtered[j].UpdatedAt)
	})
	if len(filtered) > 20 {
		filtered = filtered[:20]
	}

	state := s.loadReceiptState()
	now := s.now()
	items := make([]FeedbackListItem, 0, len(filtered))
	unreadCount := 0
	needsInfoCount := 0
	for _, issue := range filtered {
		status := receiptStatusOf(issue)
		item := FeedbackListItem{
			Number: issue.Number, Title: issue.Title, Status: status, StatusLabel: statusLabel(status),
			Comments: issue.Comments, UpdatedAt: issue.UpdatedAt, CreatedAt: issue.CreatedAt,
			HTMLURL: issue.HTMLURL,
		}
		item.Unread = receiptUnread(item, strings.EqualFold(issue.State, "closed"), state, now)
		if item.Unread {
			unreadCount++
			if item.Status == StatusNeedsInfo {
				needsInfoCount++
			}
		}
		items = append(items, item)
	}
	return MineListOutcome{
		OK: true, Kind: KindOK, Message: "", IdentityReady: true,
		Items: items, UnreadCount: unreadCount, NeedsInfoCount: needsInfoCount,
	}
}

func parseTimestamp(value string) (time.Time, bool) {
	value = strings.TrimSpace(value)
	if value == "" {
		return time.Time{}, false
	}
	for _, layout := range []string{time.RFC3339Nano, time.RFC3339, "2006-01-02 15:04:05"} {
		if parsed, err := time.Parse(layout, value); err == nil {
			return parsed, true
		}
	}
	return time.Time{}, false
}

func timeAfter(a, b string) bool {
	ta, oka := parseTimestamp(a)
	tb, okb := parseTimestamp(b)
	if oka && okb {
		return ta.After(tb)
	}
	if a == "" {
		return false
	}
	if b == "" {
		return true
	}
	return a > b
}

func submittedContains(numbers []int, number int) bool {
	for _, item := range numbers {
		if item == number {
			return true
		}
	}
	return false
}

func receiptUnread(item FeedbackListItem, closed bool, state receiptState, now time.Time) bool {
	cursor, seen := state.ReadState[strconv.Itoa(item.Number)]
	if seen {
		if cursor.LastSeenStatus != "" && cursor.LastSeenStatus != item.Status {
			return true
		}
		if cursor.LastSeenUpdatedAt == "" {
			return item.Comments > 0
		}
		if item.UpdatedAt != "" && timeAfter(item.UpdatedAt, cursor.LastSeenUpdatedAt) {
			return true
		}
		return false
	}
	if submittedContains(state.SubmittedNumbers, item.Number) && item.Comments == 0 && item.Status == StatusQueued {
		return false
	}
	if closed {
		if updated, ok := parseTimestamp(item.UpdatedAt); ok && now.Sub(updated) > 7*24*time.Hour {
			return false
		}
	}
	if item.Comments > 0 {
		return true
	}
	if item.Status == StatusQueued {
		return false
	}
	return true
}

func (s *Service) MarkRead(spec MarkReadSpec) error {
	if spec.Number <= 0 {
		return errors.New("反馈编号无效")
	}
	if !isValidStatus(spec.Status) {
		return errors.New("反馈状态无效")
	}
	err := s.updateReceiptState(func(state *receiptState) bool {
		state.ReadState[strconv.Itoa(spec.Number)] = readCursor{
			LastSeenCommentID: spec.LastCommentID,
			LastSeenUpdatedAt: strings.TrimSpace(spec.UpdatedAt),
			LastSeenStatus:    spec.Status,
		}
		return true
	})
	if err == nil {
		s.markMineCacheRead(spec)
	}
	return err
}

func (s *Service) markMineCacheRead(spec MarkReadSpec) {
	s.mineMu.Lock()
	defer s.mineMu.Unlock()
	if s.mineCache == nil {
		return
	}
	entry := cloneMine(s.mineCache.result)
	for i := range entry.Items {
		if entry.Items[i].Number != spec.Number {
			continue
		}
		entry.Items[i].Unread = false
		if strings.TrimSpace(spec.UpdatedAt) != "" {
			entry.Items[i].UpdatedAt = strings.TrimSpace(spec.UpdatedAt)
		}
		if spec.Status != "" {
			entry.Items[i].Status = spec.Status
			entry.Items[i].StatusLabel = statusLabel(spec.Status)
		}
	}
	entry.UnreadCount = 0
	entry.NeedsInfoCount = 0
	for _, item := range entry.Items {
		if !item.Unread {
			continue
		}
		entry.UnreadCount++
		if item.Status == StatusNeedsInfo {
			entry.NeedsInfoCount++
		}
	}
	s.mineCache.result = entry
}

func (s *Service) Thread(number int) ThreadOutcome {
	if number <= 0 {
		return ThreadOutcome{OK: false, Kind: KindNotFound, Message: MessageNotFound, Comments: []FeedbackComment{}}
	}
	token, state := s.resolveIdentity()
	if token == "" && strings.TrimSpace(state.Login) == "" && len(state.SubmittedNumbers) == 0 {
		return ThreadOutcome{OK: true, Kind: KindNoIdentity, Message: "", Comments: []FeedbackComment{}}
	}
	ctx, cancel := context.WithTimeout(context.Background(), threadTimeout)
	defer cancel()

	var issue giteaIssue
	status, err := s.getReadJSON(ctx, fmt.Sprintf("%s/%d", s.issuesPath(), number), token, threadMaxBytes, &issue, true)
	if err != nil {
		return ThreadOutcome{OK: false, Kind: readFailureKind(err), Message: MessageReadFailed, Comments: []FeedbackComment{}}
	}
	if status == http.StatusNotFound {
		return ThreadOutcome{OK: false, Kind: KindNotFound, Message: MessageNotFound, Comments: []FeedbackComment{}}
	}
	if issue.PullRequest != nil {
		return ThreadOutcome{OK: false, Kind: KindNotFound, Message: MessageNotFound, Comments: []FeedbackComment{}}
	}

	capacity := issue.Comments
	if capacity < 0 {
		capacity = 0
	}
	if maxCapacity := threadPageSize * threadMaxPages; capacity > maxCapacity {
		capacity = maxCapacity
	}
	comments := make([]FeedbackComment, 0, capacity)
	remainingBytes := int64(threadTotalBytes)
	for page := 1; page <= threadMaxPages; page++ {
		query := url.Values{}
		query.Set("limit", strconv.Itoa(threadPageSize))
		query.Set("page", strconv.Itoa(page))
		path := fmt.Sprintf("%s/%d/comments?%s", s.issuesPath(), number, query.Encode())
		limit := min(int64(threadMaxBytes), remainingBytes)
		var rows []giteaComment
		status, err := s.getReadJSON(ctx, path, token, limit, &rows, false)
		if err != nil {
			return ThreadOutcome{OK: false, Kind: readFailureKind(err), Message: MessageReadFailed, Comments: []FeedbackComment{}}
		}
		if status == http.StatusNotFound {
			break
		}
		estimated := 0
		for _, row := range rows {
			author := ""
			if row.User != nil {
				author = row.User.displayName()
			}
			comments = append(comments, FeedbackComment{
				ID: row.ID, Body: row.Body, Author: author, CreatedAt: row.CreatedAt, UpdatedAt: row.UpdatedAt,
			})
			estimated += len(row.Body) + 128
		}
		remainingBytes -= int64(estimated)
		if len(rows) < threadPageSize || remainingBytes <= 0 {
			break
		}
	}
	sort.SliceStable(comments, func(i, j int) bool {
		if comments[i].CreatedAt != comments[j].CreatedAt {
			return comments[i].CreatedAt < comments[j].CreatedAt
		}
		return comments[i].ID < comments[j].ID
	})
	statusCode := receiptStatusOf(issue)
	return ThreadOutcome{
		OK: true, Kind: KindOK, Message: "", Number: issue.Number, Title: issue.Title, Body: issue.Body,
		HTMLURL: issue.HTMLURL, Status: statusCode, StatusLabel: statusLabel(statusCode),
		CreatedAt: issue.CreatedAt, UpdatedAt: issue.UpdatedAt, Comments: comments,
	}
}
