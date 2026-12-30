package feedbackservice

import (
	"crypto/sha256"
	"encoding/binary"
	"encoding/hex"
	"fmt"
	"hash"
	"io"
	"net/http"
	"strings"
	"sync"
	"time"

	"github.com/qinyuanj/kacha/desktop/internal/feedbackauth"
	"github.com/qinyuanj/kacha/desktop/internal/httpclient"
	"github.com/qinyuanj/kacha/desktop/internal/redaction"
)

const (
	DefaultGiteaBase = feedbackauth.DefaultGiteaBase
	DefaultOwnerRepo = "qinyuanj/kacha-feedback"
)

const (
	KindOK           = "ok"
	KindDuplicate    = "duplicate"
	KindUnreachable  = "unreachable"
	KindRejected     = "rejected"
	KindInvalid      = "invalid"
	KindTooLarge     = "too_large"
	KindUnauthorized = "unauthorized"
	KindUnavailable  = "unavailable"
)

// Receipt statuses and labels are mirrored in client/src/core/feedback.ts and
// locked by packaging/tests/test_feedback_contract_sync.py.
const (
	StatusQueued    = "queued"
	StatusNeedsInfo = "needs_info"
	StatusPromoted  = "promoted"
	StatusReleased  = "released"
	StatusWontfix   = "wontfix"
	StatusClosed    = "closed"
)

const (
	StatusLabelQueued    = "排队处理中"
	StatusLabelNeedsInfo = "待补充信息"
	StatusLabelPromoted  = "已转入研发"
	StatusLabelReleased  = "已发布"
	StatusLabelWontfix   = "暂不处理"
	StatusLabelClosed    = "已关闭"
)

const (
	MessageUnavailable  = "反馈暂不可用"
	MessageUnreachable  = "Gitea 不可达，请稍后再试"
	MessageUnauthorized = "Gitea token 无效或权限不足"
	MessageRejected     = "Gitea 提交失败，请稍后再试"
	MessageInvalid      = "反馈内容不合法，请修改后重试"
	MessageTooLarge     = "反馈内容过大，请精简后重试"
	MessageTooMany      = "截图最多 5 张，请删掉多余的再发送"
	MessageFormat       = "截图只支持 PNG/JPG 格式，请转换后重试"
	MessageBigShot      = "单张截图超过 10MB，请压缩后重试"
	MessageBigPack      = "诊断包过大，请重新生成后再发送"
	MessageReadFailed   = "反馈回执暂时无法加载，请稍后重试"
	MessageNotFound     = "反馈不存在或已不可见"
)

var validCategories = map[string]bool{"bug": true, "feature": true, "suggestion": true, "other": true}
var categoryLabel = map[string]string{"bug": "缺陷", "feature": "需求", "suggestion": "建议", "other": "其他"}

type Attachment struct {
	Name        string `json:"name"`
	ContentType string `json:"content_type"`
	Data        []byte `json:"data"`
}

const (
	MaxScreenshots          = 5
	MaxScreenshotBytes      = 10 << 20
	maxDiagnosticsPackBytes = 4 << 20
	dedupWindow             = 2 * time.Minute
)

type Spec struct {
	Title     string `json:"title"`
	Category  string `json:"category"`
	Body      string `json:"body"`
	Version   string `json:"version"`
	Build     string `json:"build"`
	OS        string `json:"os"`
	BoardName string `json:"board_name"`

	Screenshots     []Attachment `json:"screenshots,omitempty"`
	DiagnosticsPack *Attachment  `json:"diagnostics_pack,omitempty"`
}

type Outcome struct {
	OK      bool   `json:"ok"`
	Kind    string `json:"kind"`
	Message string `json:"message"`
	Number  int    `json:"number,omitempty"`
	URL     string `json:"url,omitempty"`
}

type FeedbackAuth interface {
	Token() (string, error)
	Status() feedbackauth.Status
	Start() feedbackauth.Start
	Reset() error
}

type Config struct {
	GiteaBase  string
	OwnerRepo  string
	Auth       FeedbackAuth
	HTTPClient *http.Client
	// RootFunc returns the current data root; receipt state follows migration dynamically.
	RootFunc func() string
	// Secrets optionally supplies process-local exact secrets (model-source keys)
	// for redaction in addition to the generic pattern rules.
	Secrets func() []string
}

type dedupEntry struct {
	number int
	url    string
	at     time.Time
}

type inflightCall struct {
	done    chan struct{}
	outcome Outcome
}

type Service struct {
	cfg    Config
	auth   FeedbackAuth
	client *http.Client
	now    func() time.Time

	mu       sync.Mutex
	dedup    map[string]dedupEntry
	inflight map[string]*inflightCall
	resetGen uint64
	// resetInProgress counts AuthReset calls whose underlying credential reset
	// has not finished yet; identity reads are refused while it is non-zero so
	// an old credential can never be attributed to the new generation.
	resetInProgress int

	userMu        sync.Mutex
	userTokenHash [32]byte
	cachedUser    giteaUser
	hasCachedUser bool

	stateMu sync.Mutex
	mineMu  sync.Mutex
	// mineCache is the short-lived ListMine cache; mineFlight single-flights refreshes.
	mineCache  *mineCacheEntry
	mineFlight *mineFlight

	contributors contributorCache
}

func New(cfg Config) *Service {
	if strings.TrimSpace(cfg.GiteaBase) == "" {
		cfg.GiteaBase = DefaultGiteaBase
	}
	if strings.TrimSpace(cfg.OwnerRepo) == "" {
		cfg.OwnerRepo = DefaultOwnerRepo
	}
	client := cfg.HTTPClient
	if client == nil {
		client = httpclient.NewClient(30 * time.Second)
	}
	return &Service{
		cfg: cfg, auth: cfg.Auth, client: client,
		now: time.Now, dedup: map[string]dedupEntry{}, inflight: map[string]*inflightCall{},
	}
}

func redact(text string) string {
	return strings.TrimSpace(redaction.Redact(text))
}

func (s *Service) redact(text string) string {
	if s.cfg.Secrets != nil {
		for _, secret := range s.cfg.Secrets() {
			if secret != "" {
				text = strings.ReplaceAll(text, secret, redaction.Marker)
			}
		}
	}
	return redact(text)
}

func writeHashString(h hash.Hash, s string) {
	var lenBuf [8]byte
	binary.BigEndian.PutUint64(lenBuf[:], uint64(len(s)))
	_, _ = h.Write(lenBuf[:])
	_, _ = io.WriteString(h, s)
}

func writeHashBytes(h hash.Hash, b []byte) {
	var lenBuf [8]byte
	binary.BigEndian.PutUint64(lenBuf[:], uint64(len(b)))
	_, _ = h.Write(lenBuf[:])
	_, _ = h.Write(b)
}

func contentFingerprint(token string, spec Spec) string {
	h := sha256.New()
	writeHashString(h, token)
	writeHashString(h, spec.Title)
	writeHashString(h, spec.Category)
	writeHashString(h, spec.Body)
	writeHashString(h, spec.Version)
	writeHashString(h, spec.Build)
	writeHashString(h, spec.OS)
	writeHashString(h, spec.BoardName)

	var countBuf [8]byte
	binary.BigEndian.PutUint64(countBuf[:], uint64(len(spec.Screenshots)))
	_, _ = h.Write(countBuf[:])
	for _, shot := range spec.Screenshots {
		writeHashString(h, shot.Name)
		writeHashString(h, shot.ContentType)
		writeHashBytes(h, shot.Data)
	}
	if spec.DiagnosticsPack == nil {
		_, _ = h.Write([]byte{0})
	} else {
		_, _ = h.Write([]byte{1})
		writeHashString(h, spec.DiagnosticsPack.Name)
		writeHashString(h, spec.DiagnosticsPack.ContentType)
		writeHashBytes(h, spec.DiagnosticsPack.Data)
	}
	return hex.EncodeToString(h.Sum(nil))
}

func (s *Service) AuthStatus() feedbackauth.Status {
	if s.auth == nil {
		return feedbackauth.Status{Message: feedbackauth.MessageUnauthorized}
	}
	gen, resetting := s.beginIdentityRead()
	status := s.auth.Status()
	if resetting || !status.Authorized || status.Pending {
		return status
	}
	token, err := s.auth.Token()
	if err != nil || strings.TrimSpace(token) == "" {
		return status
	}
	if !s.identityGenCurrent(gen) {
		return status
	}
	user, err := s.resolveUserAt(strings.TrimSpace(token), gen)
	if err != nil {
		return status
	}
	if !s.identityGenCurrent(gen) {
		return status
	}
	_ = s.rememberIdentityAt(user, gen)
	status.UserID = user.ID
	status.UserName = user.displayName()
	return status
}

func (s *Service) AuthStart() feedbackauth.Start {
	if s.auth == nil {
		return feedbackauth.Start{Message: feedbackauth.MessageFailed}
	}
	return s.auth.Start()
}

func (s *Service) AuthReset() error {
	s.mu.Lock()
	s.dedup = map[string]dedupEntry{}
	s.resetGen++
	s.resetInProgress++
	stateErr := s.clearReceiptState()
	s.userMu.Lock()
	s.hasCachedUser = false
	s.cachedUser = giteaUser{}
	s.userMu.Unlock()
	s.mu.Unlock()
	defer func() {
		s.mu.Lock()
		s.resetInProgress--
		s.mu.Unlock()
	}()
	s.mineMu.Lock()
	s.mineCache = nil
	s.mineFlight = nil
	s.mineMu.Unlock()
	if s.auth == nil {
		return stateErr
	}
	authErr := s.auth.Reset()
	if stateErr != nil {
		return stateErr
	}
	return authErr
}

func (s *Service) resetGenSnapshot() uint64 {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.resetGen
}

// beginIdentityRead snapshots the reset generation before any credential is
// read. A reset that is already in progress rejects the read outright.
func (s *Service) beginIdentityRead() (uint64, bool) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.resetGen, s.resetInProgress > 0
}

// identityGenCurrent reports whether the generation bound before a credential
// read is still the active one and no reset is in flight.
func (s *Service) identityGenCurrent(gen uint64) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.resetGen == gen && s.resetInProgress == 0
}

func (s *Service) resolveUser(token string) (giteaUser, error) {
	return s.resolveUserAt(token, s.resetGenSnapshot())
}

func (s *Service) resolveUserAt(token string, gen uint64) (giteaUser, error) {
	tokenHash := sha256.Sum256([]byte(token))
	s.userMu.Lock()
	if s.hasCachedUser && s.userTokenHash == tokenHash {
		user := s.cachedUser
		s.userMu.Unlock()
		return user, nil
	}
	s.userMu.Unlock()
	user, err := s.fetchUser(token)
	if err != nil {
		return giteaUser{}, err
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.resetGen != gen {
		return user, nil
	}
	s.userMu.Lock()
	s.userTokenHash = tokenHash
	s.cachedUser = user
	s.hasCachedUser = true
	s.userMu.Unlock()
	return user, nil
}

func (s *Service) Send(spec Spec) Outcome {
	category := strings.TrimSpace(spec.Category)
	if category == "" {
		category = "other"
	}
	if !validCategories[category] || strings.TrimSpace(spec.Body) == "" {
		return Outcome{Kind: KindInvalid, Message: MessageInvalid}
	}
	if oc := validateAttachments(spec); oc != nil {
		return *oc
	}
	if s.auth == nil {
		return Outcome{Kind: KindUnauthorized, Message: MessageUnauthorized}
	}
	gen, resetting := s.beginIdentityRead()
	if resetting {
		return Outcome{Kind: KindUnauthorized, Message: MessageUnauthorized}
	}
	token, err := s.auth.Token()
	if err != nil || strings.TrimSpace(token) == "" {
		return Outcome{Kind: KindUnauthorized, Message: MessageUnauthorized}
	}
	if !s.identityGenCurrent(gen) {
		return Outcome{Kind: KindUnauthorized, Message: MessageUnauthorized}
	}
	token = strings.TrimSpace(token)

	user, err := s.resolveUserAt(token, gen)
	if err != nil {
		return outcomeForError(err)
	}
	if !s.identityGenCurrent(gen) {
		return Outcome{Kind: KindUnauthorized, Message: MessageUnauthorized}
	}

	safe := spec
	safe.Category = category
	safe.Title = s.redact(spec.Title)
	safe.Body = s.redact(spec.Body)
	safe.BoardName = s.redact(spec.BoardName)
	fingerprint := contentFingerprint(token, safe)
	call, startGen, existing, reused := s.beginSend(fingerprint)
	if reused {
		return existing
	}
	var created *createdIssue
	var outcome Outcome
	defer func() {
		s.finishSend(fingerprint, call, startGen, created, outcome)
	}()

	title := strings.TrimSpace(safe.Title)
	if title == "" {
		title = "[" + categoryLabel[category] + "] " + firstRunes(safe.Body, 40)
	}
	issueBody := composeBody(safe.Body, metadata{
		version: strings.TrimSpace(safe.Version), build: strings.TrimSpace(safe.Build),
		os: strings.TrimSpace(safe.OS), boardName: safe.BoardName,
		submitter: user.submitterLabel(),
	})
	issue, err := s.createIssue(title, issueBody, category, token)
	if err != nil {
		outcome = outcomeForError(err)
		return outcome
	}
	// The issue already exists; remember it immediately and treat the user's own
	// fresh submission as read so the new item does not raise an unread badge.
	_ = s.recordSubmittedIssue(user, issue.Number, startGen)
	// 建单已经成功，贡献者名单应立即失效；后续附件或回填失败不改变这次发送的结局。
	s.invalidateContributors()

	uploads := make([]Attachment, 0, len(spec.Screenshots)+1)
	uploads = append(uploads, spec.Screenshots...)
	if spec.DiagnosticsPack != nil {
		uploads = append(uploads, *spec.DiagnosticsPack)
	}
	var links []string
	for _, attachment := range uploads {
		assetURL, uploadErr := s.uploadAsset(issue.Number, attachment, token)
		if uploadErr != nil {
			outcome = outcomeForError(uploadErr)
			return outcome
		}
		if strings.HasPrefix(attachment.ContentType, "image/") {
			links = append(links, fmt.Sprintf("![%s](%s)", attachment.Name, assetURL))
		} else {
			links = append(links, fmt.Sprintf("[%s](%s)", attachment.Name, assetURL))
		}
	}
	if len(links) > 0 {
		if err := s.patchIssue(issue.Number, issueBody+"\n\n---\n\n"+strings.Join(links, "\n\n"), token); err != nil {
			outcome = outcomeForError(err)
			return outcome
		}
	}

	created = &issue
	outcome = Outcome{OK: true, Kind: KindOK, Message: fmt.Sprintf("已提交 #%d", issue.Number), Number: issue.Number, URL: issue.HTMLURL}
	return outcome
}

func validateAttachments(spec Spec) *Outcome {
	if len(spec.Screenshots) > MaxScreenshots {
		return &Outcome{Kind: KindInvalid, Message: MessageTooMany}
	}
	for _, shot := range spec.Screenshots {
		if !strings.EqualFold(shot.ContentType, "image/png") && !strings.EqualFold(shot.ContentType, "image/jpeg") {
			return &Outcome{Kind: KindInvalid, Message: MessageFormat}
		}
		if len(shot.Data) > MaxScreenshotBytes {
			return &Outcome{Kind: KindTooLarge, Message: MessageBigShot}
		}
	}
	if spec.DiagnosticsPack != nil && len(spec.DiagnosticsPack.Data) > maxDiagnosticsPackBytes {
		return &Outcome{Kind: KindTooLarge, Message: MessageBigPack}
	}
	return nil
}

func duplicateOutcome(number int, url string) Outcome {
	return Outcome{
		OK:      true,
		Kind:    KindDuplicate,
		Message: fmt.Sprintf("刚刚已提交过 #%d", number),
		Number:  number,
		URL:     url,
	}
}

func (s *Service) beginSend(fingerprint string) (*inflightCall, uint64, Outcome, bool) {
	s.mu.Lock()
	if entry, ok := s.dedup[fingerprint]; ok {
		if s.now().Sub(entry.at) <= dedupWindow {
			s.mu.Unlock()
			return nil, 0, duplicateOutcome(entry.number, entry.url), true
		}
		delete(s.dedup, fingerprint)
	}
	if waitCall, busy := s.inflight[fingerprint]; busy {
		s.mu.Unlock()
		<-waitCall.done
		return nil, 0, waitCall.outcome, true
	}
	call := &inflightCall{done: make(chan struct{})}
	s.inflight[fingerprint] = call
	gen := s.resetGen
	s.mu.Unlock()
	return call, gen, Outcome{}, false
}

func (s *Service) finishSend(fingerprint string, call *inflightCall, startGen uint64, created *createdIssue, outcome Outcome) {
	now := s.now()
	s.mu.Lock()
	if created != nil {
		call.outcome = duplicateOutcome(created.Number, created.HTMLURL)
		if s.resetGen == startGen {
			for key, entry := range s.dedup {
				if now.Sub(entry.at) > dedupWindow {
					delete(s.dedup, key)
				}
			}
			s.dedup[fingerprint] = dedupEntry{number: created.Number, url: created.HTMLURL, at: now}
		}
	} else {
		call.outcome = outcome
	}
	if s.inflight[fingerprint] == call {
		delete(s.inflight, fingerprint)
	}
	close(call.done)
	s.mu.Unlock()
}

func firstRunes(text string, limit int) string {
	text = strings.TrimSpace(strings.SplitN(text, "\n", 2)[0])
	runes := []rune(text)
	if len(runes) > limit {
		runes = runes[:limit]
	}
	if len(runes) == 0 {
		return "反馈"
	}
	return string(runes)
}
