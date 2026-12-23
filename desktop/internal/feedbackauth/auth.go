package feedbackauth

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/url"
	"os/exec"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/qinyuanj/kacha/desktop/internal/httpclient"
)

const (
	DefaultGiteaBase    = "http://lzxsvn:3000"
	DefaultRedirectURL  = "http://127.0.0.1:53682/callback"
	DefaultClientID     = "adfb6d0e-6651-4b06-af76-987c2eea9e69"
	DefaultScopes       = "read:user read:repository write:issue"
	MessageAuthorized   = "已完成 Gitea 授权"
	MessagePending      = "正在浏览器里完成 Gitea 授权"
	MessageUnauthorized = "尚未完成 Gitea 授权"
	MessageExpired      = "Gitea 授权已过期或已失效，请重新授权"
	MessageBusy         = "授权窗口已经打开，请在浏览器里完成"
	MessageFailed       = "Gitea 授权失败，请重试"
)

const tokenExpirySkew = 30 * time.Second

var (
	ErrUnsupported  = errors.New("当前平台不支持本机凭据保护")
	errTokenExpired = errors.New("Gitea token 已过期")
)

type oauthCredential struct {
	AccessToken  string `json:"access_token"`
	RefreshToken string `json:"refresh_token,omitempty"`
	ExpiresAt    int64  `json:"expires_at,omitempty"`
}

type tokenEndpointError struct{ status int }

func (e *tokenEndpointError) Error() string {
	return fmt.Sprintf("token endpoint returned HTTP %d", e.status)
}

func jwtExpiry(token string) int64 {
	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return 0
	}
	raw, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return 0
	}
	var claims struct {
		Exp int64 `json:"exp"`
	}
	if json.Unmarshal(raw, &claims) != nil {
		return 0
	}
	return claims.Exp
}

func parseCredential(raw string) oauthCredential {
	trimmed := strings.TrimSpace(raw)
	if trimmed == "" {
		return oauthCredential{}
	}
	var cred oauthCredential
	if strings.HasPrefix(trimmed, "{") && json.Unmarshal([]byte(trimmed), &cred) == nil && cred.AccessToken != "" {
		if cred.ExpiresAt == 0 {
			cred.ExpiresAt = jwtExpiry(cred.AccessToken)
		}
		return cred
	}
	return oauthCredential{AccessToken: trimmed, ExpiresAt: jwtExpiry(trimmed)}
}

func encodeCredential(cred oauthCredential) (string, error) {
	raw, err := json.Marshal(cred)
	return string(raw), err
}

func accessUsable(cred oauthCredential, now time.Time) bool {
	if strings.TrimSpace(cred.AccessToken) == "" {
		return false
	}
	return cred.ExpiresAt == 0 || now.Add(tokenExpirySkew).Unix() < cred.ExpiresAt
}

func refreshUsable(cred oauthCredential, now time.Time) bool {
	if cred.RefreshToken == "" {
		return false
	}
	exp := jwtExpiry(cred.RefreshToken)
	return exp == 0 || now.Add(tokenExpirySkew).Unix() < exp
}

type Status struct {
	Authorized bool   `json:"authorized"`
	Pending    bool   `json:"pending"`
	Message    string `json:"message"`
	UserID     int64  `json:"user_id,omitempty"`
	UserName   string `json:"user_name,omitempty"`
}

type Start struct {
	OK      bool   `json:"ok"`
	URL     string `json:"url"`
	Message string `json:"message"`
}

type Config struct {
	GiteaBase   string
	RedirectURL string
	ClientID    string
	Scopes      string
	RootFunc    func() string
	Store       tokenStore
	Listen      func(network, address string) (net.Listener, error)
	OpenBrowser func(string) error
	HTTPClient  *http.Client
}

type pendingAuth struct {
	state    string
	verifier string
	authURL  string
	done     chan error
	closed   chan struct{}
	consumed bool
	finished bool
	err      error
}

type Service struct {
	cfg     Config
	store   tokenStore
	mu      sync.Mutex
	tokenMu sync.Mutex
	pending *pendingAuth
}

func New(cfg Config) *Service {
	if cfg.GiteaBase == "" {
		cfg.GiteaBase = DefaultGiteaBase
	}
	if cfg.RedirectURL == "" {
		cfg.RedirectURL = DefaultRedirectURL
	}
	if cfg.ClientID == "" {
		cfg.ClientID = DefaultClientID
	}
	if cfg.Scopes == "" {
		cfg.Scopes = DefaultScopes
	}
	if cfg.Listen == nil {
		cfg.Listen = net.Listen
	}
	if cfg.OpenBrowser == nil {
		cfg.OpenBrowser = openBrowser
	}
	if cfg.HTTPClient == nil {
		cfg.HTTPClient = httpclient.NewClient(20 * time.Second)
	}
	return &Service{cfg: cfg, store: cfg.Store}
}

func (s *Service) currentStore() tokenStore {
	if s.store != nil {
		return s.store
	}
	root := ""
	if s.cfg.RootFunc != nil {
		root = s.cfg.RootFunc()
	}
	return newTokenStore(root)
}

func (s *Service) Token() (string, error) {
	s.tokenMu.Lock()
	defer s.tokenMu.Unlock()

	cred, err := s.loadCredential()
	if err != nil {
		return "", err
	}
	now := time.Now()
	if accessUsable(cred, now) {
		return cred.AccessToken, nil
	}
	if !refreshUsable(cred, now) {
		return "", errTokenExpired
	}
	updated, err := s.requestToken(s.refreshForm(cred.RefreshToken))
	if err != nil {
		var endpointErr *tokenEndpointError
		if errors.As(err, &endpointErr) && endpointErr.status >= 400 && endpointErr.status < 500 {
			_ = s.currentStore().Delete()
		}
		return "", err
	}
	if updated.RefreshToken == "" {
		updated.RefreshToken = cred.RefreshToken
	}
	if err := s.saveCredential(updated); err != nil {
		return "", err
	}
	return updated.AccessToken, nil
}

func (s *Service) loadCredential() (oauthCredential, error) {
	raw, err := s.currentStore().Load()
	if err != nil {
		return oauthCredential{}, err
	}
	return parseCredential(raw), nil
}

func (s *Service) saveCredential(cred oauthCredential) error {
	raw, err := encodeCredential(cred)
	if err != nil {
		return err
	}
	return s.currentStore().Save(raw)
}

func (s *Service) localAuthorized() bool {
	cred, err := s.loadCredential()
	if err != nil {
		return false
	}
	now := time.Now()
	return accessUsable(cred, now) || refreshUsable(cred, now)
}

func (s *Service) StoredSecrets() []string {
	cred, err := s.loadCredential()
	if err != nil {
		return nil
	}
	var secrets []string
	if cred.AccessToken != "" {
		secrets = append(secrets, cred.AccessToken)
	}
	if cred.RefreshToken != "" {
		secrets = append(secrets, cred.RefreshToken)
	}
	return secrets
}

func (s *Service) Status() Status {
	if s.localAuthorized() {
		return Status{Authorized: true, Message: MessageAuthorized}
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if p := s.pending; p != nil {
		if !p.finished {
			return Status{Pending: true, Message: MessagePending}
		}
		if p.err != nil {
			return Status{Message: MessageFailed}
		}
	}
	if cred, err := s.loadCredential(); err == nil && cred.AccessToken != "" {
		return Status{Message: MessageExpired}
	}
	return Status{Message: MessageUnauthorized}
}

func (s *Service) Reset() error {
	s.mu.Lock()
	p := s.pending
	s.pending = nil
	if p != nil {
		p.consumed = true
		p.finished = true
	}
	s.mu.Unlock()
	if p != nil {
		select {
		case p.done <- errors.New("authorization reset"):
		default:
		}
		<-p.closed
	}
	s.tokenMu.Lock()
	defer s.tokenMu.Unlock()
	return s.currentStore().Delete()
}

func (s *Service) Start() Start {
	if s.localAuthorized() {
		return Start{OK: true, Message: MessageAuthorized}
	}
	s.mu.Lock()
	if prev := s.pending; prev != nil && prev.finished {
		closed := prev.closed
		s.mu.Unlock()
		<-closed
		s.mu.Lock()
	}
	if s.localAuthorized() {
		s.mu.Unlock()
		return Start{OK: true, Message: MessageAuthorized}
	}
	if p := s.pending; p != nil && !p.finished {
		authURL := p.authURL
		s.mu.Unlock()
		return Start{OK: true, URL: authURL, Message: MessageBusy}
	}

	state, err := randomString()
	if err != nil {
		s.mu.Unlock()
		return Start{Message: MessageFailed}
	}
	verifier, err := randomString()
	if err != nil {
		s.mu.Unlock()
		return Start{Message: MessageFailed}
	}
	sum := sha256.Sum256([]byte(verifier))
	challenge := base64.RawURLEncoding.EncodeToString(sum[:])
	authURL, err := s.authorizeURL(state, challenge)
	if err != nil {
		s.mu.Unlock()
		return Start{Message: MessageFailed}
	}
	address, err := callbackAddress(s.cfg.RedirectURL)
	if err != nil {
		s.mu.Unlock()
		return Start{Message: MessageFailed}
	}
	listener, err := s.cfg.Listen("tcp", address)
	if err != nil {
		s.mu.Unlock()
		return Start{Message: "授权回调端口不可用，请稍后重试"}
	}
	p := &pendingAuth{
		state:    state,
		verifier: verifier,
		authURL:  authURL,
		done:     make(chan error, 1),
		closed:   make(chan struct{}),
	}
	s.pending = p
	s.mu.Unlock()
	go s.serveOnce(listener, p)
	_ = s.cfg.OpenBrowser(authURL)
	return Start{OK: true, URL: authURL, Message: MessagePending}
}

func (s *Service) authorizeURL(state, challenge string) (string, error) {
	u, err := url.Parse(strings.TrimRight(s.cfg.GiteaBase, "/") + "/login/oauth/authorize")
	if err != nil {
		return "", err
	}
	q := u.Query()
	q.Set("response_type", "code")
	q.Set("client_id", s.cfg.ClientID)
	q.Set("redirect_uri", s.cfg.RedirectURL)
	q.Set("scope", s.cfg.Scopes)
	q.Set("state", state)
	q.Set("code_challenge", challenge)
	q.Set("code_challenge_method", "S256")
	u.RawQuery = q.Encode()
	return u.String(), nil
}

func callbackAddress(raw string) (string, error) {
	u, err := url.Parse(raw)
	if err != nil || u.Host == "" {
		return "", errors.New("invalid redirect URL")
	}
	return u.Host, nil
}

func (s *Service) serveOnce(listener net.Listener, p *pendingAuth) {
	defer close(p.closed)
	mux := http.NewServeMux()
	path := "/callback"
	if u, err := url.Parse(s.cfg.RedirectURL); err == nil && u.Path != "" {
		path = u.Path
	}
	mux.HandleFunc(path, func(w http.ResponseWriter, r *http.Request) { s.callback(w, r, p) })
	server := &http.Server{Handler: mux, ReadHeaderTimeout: 10 * time.Second}
	serveDone := make(chan struct{})
	go func() {
		defer close(serveDone)
		_ = server.Serve(listener)
	}()
	timer := time.NewTimer(5 * time.Minute)
	defer timer.Stop()
	select {
	case <-p.done:
	case <-timer.C:
		s.finish(p, errors.New("authorization timeout"))
	}
	ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
	defer cancel()
	_ = server.Shutdown(ctx)
	_ = listener.Close()
	<-serveDone
}

func (s *Service) callback(w http.ResponseWriter, r *http.Request, p *pendingAuth) {
	state := r.URL.Query().Get("state")
	code := r.URL.Query().Get("code")
	if errText := r.URL.Query().Get("error"); errText != "" || code == "" {
		s.mu.Lock()
		canReject := s.pending == p && !p.consumed && !p.finished && (state == "" || state == p.state)
		if canReject {
			p.consumed = true
		}
		s.mu.Unlock()
		if canReject {
			s.finish(p, errors.New("authorization rejected"))
		}
		http.Error(w, "授权未完成，请关闭窗口后重试", http.StatusBadRequest)
		return
	}
	s.mu.Lock()
	if s.pending != p || state != p.state || p.consumed || p.finished {
		s.mu.Unlock()
		http.Error(w, "授权状态不匹配", http.StatusBadRequest)
		return
	}
	p.consumed = true
	verifier := p.verifier
	s.mu.Unlock()

	cred, err := s.requestToken(s.codeForm(code, verifier))
	if err != nil {
		s.finish(p, err)
		http.Error(w, "换取授权失败，请关闭窗口后重试", http.StatusBadGateway)
		return
	}
	s.mu.Lock()
	canceled := s.pending != p
	s.mu.Unlock()
	if canceled {
		http.Error(w, "授权状态不匹配", http.StatusBadRequest)
		return
	}
	if err := s.saveCredential(cred); err != nil {
		s.finish(p, err)
		http.Error(w, "保存本机授权失败", http.StatusInternalServerError)
		return
	}
	s.finish(p, nil)
	w.Header().Set("Content-Type", "text/html; charset=utf-8")
	_, _ = io.WriteString(w, "<!doctype html><meta charset='utf-8'><title>Kacha 授权完成</title><p>Kacha 已完成 Gitea 授权，可以关闭这个窗口。</p>")
}

func (s *Service) exchange(code, verifier string) (string, error) {
	cred, err := s.requestToken(s.codeForm(code, verifier))
	if err != nil {
		return "", err
	}
	return cred.AccessToken, nil
}

func (s *Service) codeForm(code, verifier string) url.Values {
	form := url.Values{}
	form.Set("grant_type", "authorization_code")
	form.Set("code", code)
	form.Set("client_id", s.cfg.ClientID)
	form.Set("redirect_uri", s.cfg.RedirectURL)
	form.Set("code_verifier", verifier)
	return form
}

func (s *Service) refreshForm(refreshToken string) url.Values {
	form := url.Values{}
	form.Set("grant_type", "refresh_token")
	form.Set("refresh_token", refreshToken)
	form.Set("client_id", s.cfg.ClientID)
	return form
}

func (s *Service) requestToken(form url.Values) (oauthCredential, error) {
	endpoint := strings.TrimRight(s.cfg.GiteaBase, "/") + "/login/oauth/access_token"
	req, err := http.NewRequest(http.MethodPost, endpoint, strings.NewReader(form.Encode()))
	if err != nil {
		return oauthCredential{}, err
	}
	req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
	req.Header.Set("Accept", "application/json")
	resp, err := s.cfg.HTTPClient.Do(req)
	if err != nil {
		return oauthCredential{}, err
	}
	defer resp.Body.Close()
	data, _ := io.ReadAll(io.LimitReader(resp.Body, 1<<20))
	if resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return oauthCredential{}, &tokenEndpointError{status: resp.StatusCode}
	}
	return parseTokenResponse(data)
}

func parseTokenResponse(data []byte) (oauthCredential, error) {
	var jsonResponse struct {
		AccessToken  string `json:"access_token"`
		RefreshToken string `json:"refresh_token"`
		ExpiresIn    int64  `json:"expires_in"`
	}
	if json.Unmarshal(data, &jsonResponse) == nil && jsonResponse.AccessToken != "" {
		return buildCredential(jsonResponse.AccessToken, jsonResponse.RefreshToken, jsonResponse.ExpiresIn), nil
	}
	formResponse, err := url.ParseQuery(string(data))
	if err == nil && formResponse.Get("access_token") != "" {
		expiresIn, _ := strconv.ParseInt(formResponse.Get("expires_in"), 10, 64)
		return buildCredential(formResponse.Get("access_token"), formResponse.Get("refresh_token"), expiresIn), nil
	}
	return oauthCredential{}, errors.New("token endpoint returned no access token")
}

func buildCredential(accessToken, refreshToken string, expiresIn int64) oauthCredential {
	cred := oauthCredential{AccessToken: accessToken, RefreshToken: refreshToken}
	if expiresIn != 0 {
		cred.ExpiresAt = time.Now().Add(time.Duration(expiresIn) * time.Second).Unix()
	} else {
		cred.ExpiresAt = jwtExpiry(accessToken)
	}
	return cred
}

func (s *Service) finish(p *pendingAuth, err error) {
	s.mu.Lock()
	if s.pending == p {
		p.finished = true
		p.err = err
	}
	s.mu.Unlock()
	select {
	case p.done <- err:
	default:
	}
}

func randomString() (string, error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", err
	}
	return base64.RawURLEncoding.EncodeToString(buf), nil
}

func openBrowser(raw string) error {
	switch runtime.GOOS {
	case "windows":
		return exec.Command("rundll32", "url.dll,FileProtocolHandler", raw).Start()
	case "darwin":
		return exec.Command("open", raw).Start()
	default:
		return exec.Command("xdg-open", raw).Start()
	}
}
