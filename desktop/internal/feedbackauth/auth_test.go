package feedbackauth

import (
	"encoding/json"
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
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
