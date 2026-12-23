package feedbackservice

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

	"github.com/qinyuanj/kacha/desktop/internal/feedbackauth"
)

type stubAuth struct{ token string }

func (a *stubAuth) Token() (string, error) { return a.token, nil }
func (a *stubAuth) Status() feedbackauth.Status {
	return feedbackauth.Status{Authorized: a.token != ""}
}
func (a *stubAuth) Start() feedbackauth.Start { return feedbackauth.Start{OK: true} }
func (a *stubAuth) Reset() error              { a.token = ""; return nil }

func TestFeedbackSendAuthRedactionAndDedup(t *testing.T) {
	var authHeader, issueTitle, issueBody string
	attachments := 0
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeader = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/api/v1/user" {
			_, _ = w.Write([]byte(`{"id":7,"login":"artist","full_name":"小画师"}`))
			return
		}
		if strings.HasSuffix(r.URL.Path, "/issues") {
			var payload map[string]any
			_ = json.NewDecoder(r.Body).Decode(&payload)
			issueTitle, _ = payload["title"].(string)
			issueBody, _ = payload["body"].(string)
			w.WriteHeader(201)
			_ = json.NewEncoder(w).Encode(map[string]any{"number": 7, "html_url": "http://gitea/issues/7"})
			return
		}
		if strings.Contains(r.URL.Path, "/assets") {
			attachments++
			w.WriteHeader(201)
			_ = json.NewEncoder(w).Encode(map[string]any{"browser_download_url": "http://gitea/asset/1"})
			return
		}
		w.WriteHeader(200)
		_ = json.NewEncoder(w).Encode(map[string]any{"number": 7, "html_url": "http://gitea/issues/7"})
	}))
	defer gitea.Close()

	auth := &stubAuth{}
	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: "org/repo", Auth: auth})

	// 未授权与无效输入
	if o := svc.Send(Spec{Category: "bug", Body: "hi"}); o.OK || o.Kind != "unauthorized" {
		t.Fatalf("unauth = %+v", o)
	}
	auth.token = "tok-secret"
	if o := svc.Send(Spec{Category: "bad", Body: ""}); o.OK || o.Kind != "invalid" {
		t.Fatalf("invalid = %+v", o)
	}

	// 正常发送（含附件与脱敏）
	spec := Spec{
		Title:       "崩溃",
		Category:    "bug",
		Body:        "Bearer sk-secret-1234567890",
		Version:     "1.8.6",
		Screenshots: []Attachment{{Name: "a.png", ContentType: "image/png", Data: []byte("PNG")}},
	}
	o := svc.Send(spec)
	if !o.OK || o.Number != 7 || !strings.Contains(authHeader, "tok-secret") || issueTitle != "崩溃" || strings.Contains(issueBody, "sk-secret") || attachments != 1 {
		t.Fatalf("Send = %+v, auth=%q title=%q body=%q att=%d", o, authHeader, issueTitle, issueBody, attachments)
	}
	if !strings.Contains(issueBody, "- 提交者：小画师（ID: 7）") || strings.Contains(issueBody, "匿名") {
		t.Fatalf("issue body submitter = %q, want Gitea user id and full name without anonymous", issueBody)
	}
	if st := svc.AuthStatus(); st.UserID != 7 || st.UserName != "小画师" {
		t.Fatalf("AuthStatus = %+v, want Gitea identity", st)
	}
	// 2 分钟内重复提交返回 duplicate
	if dup := svc.Send(spec); dup.Kind != "duplicate" {
		t.Fatalf("dup = %+v", dup)
	}
}

func TestFeedbackSendSecondPassKeepsClientRedactedURLs(t *testing.T) {
	var postedBody string
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == "/api/v1/user" {
			_, _ = w.Write([]byte(`{"id":7,"login":"artist"}`))
			return
		}
		if strings.HasSuffix(r.URL.Path, "/issues") {
			var payload map[string]any
			_ = json.NewDecoder(r.Body).Decode(&payload)
			postedBody, _ = payload["body"].(string)
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"number":9,"html_url":"http://gitea/issues/9"}`))
			return
		}
		w.WriteHeader(http.StatusOK)
		_, _ = w.Write([]byte(`{}`))
	}))
	defer gitea.Close()

	// 前两段是前端 redactFeedbackText 的真实输出形态（含 <已隐藏> 标记），
	// 第三段是仍需 Go 在 Send 内兜底隐藏的明文 URL 凭据：撤掉 Send 的 redact 调用时 RawSendSecret99 会出现在 postedBody。
	body := "https://<已隐藏>@example.com/a?x=1 与 https://example.com/cb?token=<已隐藏>&next=D:/Users/pub/file 与 https://example.com/raw?token=RawSendSecret99"
	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: "org/repo", Auth: &stubAuth{token: "tok-user"}, HTTPClient: gitea.Client()})
	if out := svc.Send(Spec{Category: "bug", Title: "链接反馈", Body: body}); !out.OK {
		t.Fatalf("Send = %+v, want ok", out)
	}
	for _, kept := range []string{
		"https://<已隐藏>@example.com/a?x=1",
		"https://example.com/cb?token=<已隐藏>&next=D:/Users/pub/file",
		"https://example.com/raw?token=[REDACTED]",
	} {
		if !strings.Contains(postedBody, kept) {
			t.Fatalf("Send 二次脱敏后丢失 %q：%q", kept, postedBody)
		}
	}
	if strings.Contains(postedBody, "RawSendSecret99") {
		t.Fatalf("Send 泄漏凭据：%q", postedBody)
	}
}

func TestFeedbackSubmitterFallsBackToLoginAndNeverSubmitsWithoutUser(t *testing.T) {
	userStatus := http.StatusOK
	fullName := ""
	issuePosts := 0
	lastBody := ""
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case "/api/v1/user":
			if r.Header.Get("Authorization") != "token tok-user" {
				w.WriteHeader(http.StatusUnauthorized)
				_, _ = w.Write([]byte(`{"message":"unauthorized"}`))
				return
			}
			w.WriteHeader(userStatus)
			_ = json.NewEncoder(w).Encode(map[string]any{"id": 11, "login": "artist", "full_name": fullName})
		case "/api/v1/repos/org/repo/issues":
			issuePosts++
			var payload map[string]any
			_ = json.NewDecoder(r.Body).Decode(&payload)
			lastBody, _ = payload["body"].(string)
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"number":1,"html_url":"http://gitea/issues/1"}`))
		default:
			_, _ = w.Write([]byte(`[]`))
		}
	}))
	defer gitea.Close()

	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: "org/repo", Auth: &stubAuth{token: "tok-user"}, HTTPClient: gitea.Client()})
	if out := svc.Send(Spec{Category: "bug", Body: "回退到 login"}); !out.OK {
		t.Fatalf("Send with empty full_name = %+v", out)
	}
	if !strings.Contains(lastBody, "- 提交者：artist（ID: 11）") {
		t.Fatalf("fallback submitter body = %q, want login fallback", lastBody)
	}

	issuePosts = 0
	svc2 := New(Config{GiteaBase: gitea.URL, OwnerRepo: "org/repo", Auth: &stubAuth{token: "tok-user"}, HTTPClient: gitea.Client()})
	userStatus = http.StatusForbidden
	out := svc2.Send(Spec{Category: "bug", Body: "缺少 read:user 权限"})
	if out.OK || out.Kind != KindUnauthorized || issuePosts != 0 {
		t.Fatalf("Send without user scope = %+v, issuePosts=%d, want unauthorized and no anonymous issue", out, issuePosts)
	}
}

type oauthMemStore struct{ v string }

func (s *oauthMemStore) Load() (string, error) { return s.v, nil }
func (s *oauthMemStore) Save(v string) error   { s.v = v; return nil }
func (s *oauthMemStore) Delete() error         { s.v = ""; return nil }

func testAccessJWT(exp int64) string {
	payload := base64.RawURLEncoding.EncodeToString([]byte(fmt.Sprintf(`{"exp":%d}`, exp)))
	return "eyJhbGciOiJub25lIn0." + payload + ".sig"
}

func TestSendWithExpiredOAuthTokenRefreshesInsteadOfUnauthorized(t *testing.T) {
	now := time.Now()
	expiredToken := testAccessJWT(now.Add(-time.Hour).Unix())
	freshToken := testAccessJWT(now.Add(time.Hour).Unix())
	var authedIssues int

	mux := http.NewServeMux()
	gitea := httptest.NewServer(mux)
	defer gitea.Close()
	mux.HandleFunc("/login/oauth/access_token", func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		w.Header().Set("Content-Type", "application/json")
		if r.FormValue("grant_type") == "refresh_token" {
			_ = json.NewEncoder(w).Encode(map[string]any{"access_token": freshToken, "refresh_token": "rt-2", "expires_in": 3600})
			return
		}
		_ = json.NewEncoder(w).Encode(map[string]any{"access_token": expiredToken, "refresh_token": "rt-1", "expires_in": -3600})
	})
	mux.HandleFunc("/api/v1/repos/org/repo/labels", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`[]`))
	})
	mux.HandleFunc("/api/v1/user", func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"id":3,"login":"refreshed","full_name":"续期用户"}`))
	})
	mux.HandleFunc("/api/v1/repos/org/repo/issues", func(w http.ResponseWriter, r *http.Request) {
		if r.Header.Get("Authorization") != "token "+freshToken {
			w.WriteHeader(http.StatusUnauthorized)
			_ = json.NewEncoder(w).Encode(map[string]string{"message": "invalid username, password or token"})
			return
		}
		authedIssues++
		w.Header().Set("Content-Type", "application/json")
		w.WriteHeader(http.StatusCreated)
		_ = json.NewEncoder(w).Encode(map[string]any{"number": 42, "html_url": "http://gitea/issues/42"})
	})

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := ln.Addr().String()
	_ = ln.Close()
	authSvc := feedbackauth.New(feedbackauth.Config{
		GiteaBase: gitea.URL, RedirectURL: "http://" + addr + "/callback",
		ClientID: "kacha-client", Store: &oauthMemStore{},
		OpenBrowser: func(string) error { return nil }, HTTPClient: gitea.Client(),
	})
	t.Cleanup(func() { _ = authSvc.Reset() })

	start := authSvc.Start()
	u, _ := url.Parse(start.URL)
	resp, err := gitea.Client().Get("http://" + addr + "/callback?code=abc&state=" + url.QueryEscape(u.Query().Get("state")))
	if err != nil {
		t.Fatal(err)
	}
	_ = resp.Body.Close()

	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: "org/repo", Auth: authSvc, HTTPClient: gitea.Client()})
	out := svc.Send(Spec{Category: "bug", Body: "崩溃反馈"})
	if !out.OK || out.Number != 42 || authedIssues != 1 {
		t.Fatalf("Send with expired OAuth token = %+v, authedIssues=%d, want success #42 without token error", out, authedIssues)
	}
}
