package feedbackauth

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

type memStore struct{ v string }

func (m *memStore) Load() (string, error)    { return m.v, nil }
func (m *memStore) Save(secret string) error { m.v = secret; return nil }
func (m *memStore) Delete() error            { m.v = ""; return nil }

func TestPKCEAuthFlowStateMismatchAndReset(t *testing.T) {
	var gotCode, gotVerifier string
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		gotCode = r.FormValue("code")
		gotVerifier = r.FormValue("code_verifier")
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "tok-123"})
	}))
	defer gitea.Close()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()

	store := &memStore{}
	svc := New(Config{
		GiteaBase:   gitea.URL,
		RedirectURL: "http://" + addr + "/callback",
		ClientID:    "kacha-client",
		Scopes:      "write:issue",
		Store:       store,
		OpenBrowser: func(string) error { return nil },
		HTTPClient:  gitea.Client(),
	})

	start := svc.Start()
	if !start.OK || !strings.Contains(start.URL, "code_challenge_method=S256") {
		t.Fatalf("Start = %+v", start)
	}
	u, _ := url.Parse(start.URL)
	state := u.Query().Get("state")

	// 错误 state 必须拒绝
	badResp, err := http.Get("http://" + addr + "/callback?code=c1&state=wrong")
	if err != nil || badResp.StatusCode == 200 {
		t.Fatalf("bad state status = %v, err=%v", badResp, err)
	}
	_ = badResp.Body.Close()

	// 正确回调换取 token 并落盘
	okResp, err := http.Get("http://" + addr + "/callback?code=abc&state=" + url.QueryEscape(state))
	if err != nil || okResp.StatusCode != 200 {
		t.Fatalf("callback resp = %v, err=%v", okResp, err)
	}
	_ = okResp.Body.Close()
	if gotCode != "abc" || gotVerifier == "" {
		t.Fatalf("token exchange code=%q verifier=%q", gotCode, gotVerifier)
	}
	if tok, err := svc.Token(); err != nil || tok != "tok-123" || !svc.Status().Authorized {
		t.Fatalf("Token=%q err=%v status=%+v", tok, err, svc.Status())
	}
	if err := svc.Reset(); err != nil || svc.Status().Authorized {
		t.Fatalf("Reset err=%v status=%+v", err, svc.Status())
	}
}

func testJWT(exp int64) string {
	head := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"none","typ":"JWT"}`))
	payload := base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf(`{"exp":%d}`, exp)))
	return head + "." + payload + ".sig"
}

func completeAuth(t *testing.T, svc *Service) {
	t.Helper()
	start := svc.Start()
	if !start.OK || start.URL == "" {
		t.Fatalf("Start = %+v", start)
	}
	u, err := url.Parse(start.URL)
	if err != nil {
		t.Fatal(err)
	}
	callbackURL := svc.cfg.RedirectURL + "?code=abc&state=" + url.QueryEscape(u.Query().Get("state"))
	resp, err := http.Get(callbackURL)
	if err != nil {
		t.Fatal(err)
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("callback status = %d", resp.StatusCode)
	}
}

func newAuthFixture(t *testing.T, giteaURL string, store tokenStore) *Service {
	t.Helper()
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	svc := New(Config{
		GiteaBase:   giteaURL,
		RedirectURL: "http://" + addr + "/callback",
		ClientID:    "kacha-client",
		Store:       store,
		OpenBrowser: func(string) error { return nil },
	})
	t.Cleanup(func() { _ = svc.Reset() })
	return svc
}

func TestTokenRefreshesExpiredAccessToken(t *testing.T) {
	now := time.Now()
	oldAccess := testJWT(now.Add(-2 * time.Hour).Unix())
	newAccess := testJWT(now.Add(time.Hour).Unix())
	refreshCalls := 0
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		w.Header().Set("Content-Type", "application/json")
		switch r.FormValue("grant_type") {
		case "authorization_code":
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": oldAccess, "refresh_token": "rt-1", "expires_in": -7200,
			})
		case "refresh_token":
			refreshCalls++
			if r.FormValue("refresh_token") != "rt-1" || r.FormValue("client_id") != "kacha-client" {
				w.WriteHeader(http.StatusBadRequest)
				_ = json.NewEncoder(w).Encode(map[string]any{"error": "invalid_grant"})
				return
			}
			_ = json.NewEncoder(w).Encode(map[string]any{
				"access_token": newAccess, "refresh_token": "rt-2", "expires_in": 3600,
			})
		default:
			w.WriteHeader(http.StatusBadRequest)
		}
	}))
	defer gitea.Close()

	svc := newAuthFixture(t, gitea.URL, &memStore{})
	completeAuth(t, svc)

	tok, err := svc.Token()
	if err != nil || tok != newAccess {
		t.Fatalf("expired Token() = (%q, %v), want refreshed token", tok, err)
	}
	if tok2, err := svc.Token(); err != nil || tok2 != newAccess || refreshCalls != 1 {
		t.Fatalf("second Token() = (%q, %v), refreshCalls=%d, want single refresh", tok2, err, refreshCalls)
	}
}

func TestExpiredLegacyTokenAllowsReauth(t *testing.T) {
	legacy := testJWT(time.Now().Add(-time.Hour).Unix())
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(map[string]any{"access_token": "fresh-token", "refresh_token": "rt-new", "expires_in": 3600})
	}))
	defer gitea.Close()

	svc := newAuthFixture(t, gitea.URL, &memStore{v: legacy})
	if st := svc.Status(); st.Authorized {
		t.Fatalf("expired legacy token reported Authorized: %+v", st)
	}
	if tok, err := svc.Token(); err == nil && tok != "" {
		t.Fatalf("expired legacy Token() = %q, want no usable token", tok)
	}
	start := svc.Start()
	if !start.OK || !strings.Contains(start.URL, "/login/oauth/authorize") {
		t.Fatalf("Start with expired legacy token = %+v, want new OAuth flow", start)
	}
}

func TestRejectedRefreshClearsStaleAuthorization(t *testing.T) {
	now := time.Now()
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		w.Header().Set("Content-Type", "application/json")
		if r.FormValue("grant_type") == "refresh_token" {
			w.WriteHeader(http.StatusBadRequest)
			_ = json.NewEncoder(w).Encode(map[string]any{"error": "invalid_grant"})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{
			"access_token": testJWT(now.Add(-time.Hour).Unix()), "refresh_token": "rt-dead", "expires_in": -3600,
		})
	}))
	defer gitea.Close()

	svc := newAuthFixture(t, gitea.URL, &memStore{})
	completeAuth(t, svc)
	if tok, err := svc.Token(); err == nil || tok != "" {
		t.Fatalf("Token() after rejected refresh = (%q, %v), want error", tok, err)
	}
	if st := svc.Status(); st.Authorized {
		t.Fatalf("Status after rejected refresh = %+v, want unauthorized", st)
	}
	if start := svc.Start(); !start.OK || start.URL == "" {
		t.Fatalf("Start after rejected refresh = %+v, want re-auth flow", start)
	}
}
