package feedbackservice

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/feedbackauth"
)

type stubAuth struct{ token string }

func (a *stubAuth) Token() (string, error)    { return a.token, nil }
func (a *stubAuth) Status() feedbackauth.Status { return feedbackauth.Status{Authorized: a.token != ""} }
func (a *stubAuth) Start() feedbackauth.Start { return feedbackauth.Start{OK: true} }
func (a *stubAuth) Reset() error              { a.token = ""; return nil }

func TestFeedbackSendAuthRedactionAndDedup(t *testing.T) {
	var authHeader, issueTitle, issueBody string
	attachments := 0
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeader = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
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
	// 2 分钟内重复提交返回 duplicate
	if dup := svc.Send(spec); dup.Kind != "duplicate" {
		t.Fatalf("dup = %+v", dup)
	}
}
