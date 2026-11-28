package feedbackauth

import (
	"net"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type fakeStore struct {
	mu    sync.Mutex
	token string
}

func (s *fakeStore) Load() (string, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.token, nil
}
func (s *fakeStore) Save(token string) error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.token = token
	return nil
}
func (s *fakeStore) Delete() error {
	s.mu.Lock()
	defer s.mu.Unlock()
	s.token = ""
	return nil
}

func waitAuthorized(t *testing.T, svc *Service) {
	t.Helper()
	deadline := time.Now().Add(3 * time.Second)
	for time.Now().Before(deadline) {
		if svc.Status().Authorized {
			return
		}
		time.Sleep(20 * time.Millisecond)
	}
	t.Fatal("authorization did not complete")
}

func newAuthService(t *testing.T, store tokenStore, tokenServer *httptest.Server, redirect string, listener net.Listener) (*Service, *[]string) {
	t.Helper()
	opened := []string{}
	return New(Config{
		GiteaBase:   tokenServer.URL,
		RedirectURL: redirect,
		ClientID:    "test-client",
		Store:       store,
		Listen:      func(string, string) (net.Listener, error) { return listener, nil },
		OpenBrowser: func(raw string) error { opened = append(opened, raw); return nil },
	}), &opened
}

func TestStartBuildsPKCEAuthorizationURL(t *testing.T) {
	store := &fakeStore{}
	tokenServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
	defer tokenServer.Close()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	redirect := "http://" + listener.Addr().String() + "/callback"
	svc, opened := newAuthService(t, store, tokenServer, redirect, listener)

	start := svc.Start()
	if !start.OK {
		t.Fatalf("Start failed: %+v", start)
	}
	if len(*opened) != 1 || (*opened)[0] != start.URL {
		t.Fatalf("browser was not opened with authorization URL: %+v", opened)
	}
	u, err := url.Parse(start.URL)
	if err != nil {
		t.Fatal(err)
	}
	q := u.Query()
	for key, want := range map[string]string{
		"response_type":         "code",
		"client_id":             "test-client",
		"redirect_uri":          redirect,
		"code_challenge_method": "S256",
	} {
		if got := q.Get(key); got != want {
			t.Fatalf("%s = %q, want %q", key, got, want)
		}
	}
	if q.Get("state") == "" || q.Get("code_challenge") == "" {
		t.Fatal("authorization URL lacks state or PKCE challenge")
	}
	if !strings.Contains(q.Get("scope"), "write:issue") {
		t.Fatalf("scope lacks write:issue: %q", q.Get("scope"))
	}
	svc.Reset()
}

func TestCallbackExchangesCodeAndSavesToken(t *testing.T) {
	store := &fakeStore{}
	var seen url.Values
	tokenServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_ = r.ParseForm()
		seen = r.Form
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte("{\"access_token\":\"oauth-token\",\"token_type\":\"Bearer\"}"))
	}))
	defer tokenServer.Close()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	redirect := "http://" + listener.Addr().String() + "/callback"
	svc, _ := newAuthService(t, store, tokenServer, redirect, listener)

	if status := svc.Status(); status.Authorized || status.Pending {
		t.Fatalf("unexpected initial status: %+v", status)
	}
	start := svc.Start()
	if !start.OK {
		t.Fatalf("Start failed: %+v", start)
	}
	svc.mu.Lock()
	state := svc.pending.state
	verifier := svc.pending.verifier
	svc.mu.Unlock()

	resp, err := http.Get(redirect + "?code=auth-code&state=" + url.QueryEscape(state))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	waitAuthorized(t, svc)

	if got := seen.Get("code"); got != "auth-code" {
		t.Fatalf("code = %q", got)
	}
	if got := seen.Get("code_verifier"); got != verifier {
		t.Fatalf("code_verifier does not match PKCE verifier")
	}
	if got := seen.Get("grant_type"); got != "authorization_code" {
		t.Fatalf("grant_type = %q", got)
	}
	token, err := svc.Token()
	if err != nil || token != "oauth-token" {
		t.Fatalf("Token() = %q, %v", token, err)
	}
	if status := svc.Status(); !status.Authorized {
		t.Fatalf("Status() = %+v", status)
	}
	if err := svc.Reset(); err != nil {
		t.Fatal(err)
	}
	if status := svc.Status(); status.Authorized {
		t.Fatal("Reset left token authorized")
	}
}

func TestCallbackRejectsMismatchedState(t *testing.T) {
	store := &fakeStore{}
	tokenServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		t.Error("token endpoint must not be called for mismatched state")
	}))
	defer tokenServer.Close()
	listener, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	redirect := "http://" + listener.Addr().String() + "/callback"
	svc, _ := newAuthService(t, store, tokenServer, redirect, listener)
	svc.Start()

	resp, err := http.Get(redirect + "?code=auth-code&state=wrong")
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	if resp.StatusCode != http.StatusBadRequest {
		t.Fatalf("status = %d", resp.StatusCode)
	}
	if token, _ := store.Load(); token != "" {
		t.Fatal("mismatched state saved a token")
	}
	svc.Reset()
}

func TestRootFuncSwitchDirectsReadWriteAndResetToNewRoot(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("DPAPI token store only runs on Windows")
	}
	rootA := t.TempDir()
	rootB := t.TempDir()
	var mu sync.Mutex
	currentRoot := rootA

	var issued atomic.Int32
	tokenServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := issued.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if n == 1 {
			_, _ = w.Write([]byte(`{"access_token":"token-root-a","token_type":"Bearer"}`))
			return
		}
		_, _ = w.Write([]byte(`{"access_token":"token-root-b","token_type":"Bearer"}`))
	}))
	defer tokenServer.Close()

	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := probe.Addr().String()
	_ = probe.Close()
	redirect := "http://" + addr + "/callback"

	svc := New(Config{
		GiteaBase:   tokenServer.URL,
		RedirectURL: redirect,
		ClientID:    "test-client",
		RootFunc: func() string {
			mu.Lock()
			defer mu.Unlock()
			return currentRoot
		},
		OpenBrowser: func(string) error { return nil },
	})
	defer svc.Reset()

	// 在 rootA 完成首次授权，凭据文件落入 rootA。
	startA := svc.Start()
	if !startA.OK {
		t.Fatalf("Start in rootA failed: %+v", startA)
	}
	uA, err := url.Parse(startA.URL)
	if err != nil {
		t.Fatal(err)
	}
	resp, err := http.Get(redirect + "?code=code-a&state=" + url.QueryEscape(uA.Query().Get("state")))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	waitAuthorized(t, svc)

	if tok, err := svc.Token(); err != nil || tok != "token-root-a" {
		t.Fatalf("Token() in rootA = %q, %v", tok, err)
	}
	if _, err := os.Stat(filepath.Join(rootA, "feedback-oauth-token.dat")); err != nil {
		t.Fatalf("expected token file in rootA: %v", err)
	}

	// 切换数据根到空的 rootB：不应继续读冻结的 rootA。
	mu.Lock()
	currentRoot = rootB
	mu.Unlock()

	if tok, err := svc.Token(); err != nil || tok != "" {
		t.Fatalf("Token() after switching to empty rootB = %q, %v; want empty", tok, err)
	}

	// 在 rootB 重新授权并随后 Reset：读写与删除都落在 rootB，rootA 旧文件保持不动。
	startB := svc.Start()
	if !startB.OK {
		t.Fatalf("Start in rootB failed: %+v", startB)
	}
	uB, err := url.Parse(startB.URL)
	if err != nil {
		t.Fatal(err)
	}
	resp, err = http.Get(redirect + "?code=code-b&state=" + url.QueryEscape(uB.Query().Get("state")))
	if err != nil {
		t.Fatal(err)
	}
	resp.Body.Close()
	waitAuthorized(t, svc)

	if tok, err := svc.Token(); err != nil || tok != "token-root-b" {
		t.Fatalf("Token() in rootB = %q, %v", tok, err)
	}
	fileB := filepath.Join(rootB, "feedback-oauth-token.dat")
	if _, err := os.Stat(fileB); err != nil {
		t.Fatalf("expected token file in rootB: %v", err)
	}
	if err := svc.Reset(); err != nil {
		t.Fatalf("Reset in rootB: %v", err)
	}
	if _, err := os.Stat(fileB); !os.IsNotExist(err) {
		t.Fatalf("expected rootB token file deleted after Reset, got %v", err)
	}
	if _, err := os.Stat(filepath.Join(rootA, "feedback-oauth-token.dat")); err != nil {
		t.Fatalf("rootA file must remain untouched after Reset in rootB: %v", err)
	}
}

func TestResetReleasesCallbackPortImmediately(t *testing.T) {
	store := &fakeStore{}
	tokenServer := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	defer tokenServer.Close()

	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := probe.Addr().String()
	_ = probe.Close()

	svc := New(Config{
		GiteaBase:   tokenServer.URL,
		RedirectURL: "http://" + addr + "/callback",
		ClientID:    "test-client",
		Store:       store,
		OpenBrowser: func(string) error { return nil },
	})
	defer svc.Reset()

	first := svc.Start()
	if !first.OK || first.Message != MessagePending {
		t.Fatalf("first Start() = %+v", first)
	}
	if err := svc.Reset(); err != nil {
		t.Fatalf("Reset(): %v", err)
	}
	second := svc.Start()
	if !second.OK || second.Message != MessagePending {
		t.Fatalf("second Start() on same port after Reset() failed: %+v", second)
	}
}

func TestConcurrentStartAndCallbackExchangeOnce(t *testing.T) {
	store := &fakeStore{}
	var exchangeCalls atomic.Int32
	tokenServer := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := exchangeCalls.Add(1)
		time.Sleep(25 * time.Millisecond)
		if n > 1 {
			w.WriteHeader(http.StatusBadRequest)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"access_token":"single-exchange-token","token_type":"Bearer"}`))
	}))
	defer tokenServer.Close()

	probe, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		t.Fatal(err)
	}
	addr := probe.Addr().String()
	_ = probe.Close()
	redirect := "http://" + addr + "/callback"

	var listenCalls atomic.Int32
	svc := New(Config{
		GiteaBase:   tokenServer.URL,
		RedirectURL: redirect,
		ClientID:    "test-client",
		Store:       store,
		Listen: func(network, address string) (net.Listener, error) {
			listenCalls.Add(1)
			return net.Listen(network, address)
		},
		OpenBrowser: func(string) error { return nil },
	})
	defer svc.Reset()

	const callers = 8
	starts := make([]Start, callers)
	var startWG sync.WaitGroup
	startGate := make(chan struct{})
	for i := 0; i < callers; i++ {
		startWG.Add(1)
		go func(idx int) {
			defer startWG.Done()
			<-startGate
			starts[idx] = svc.Start()
		}(i)
	}
	close(startGate)
	startWG.Wait()

	if got := listenCalls.Load(); got != 1 {
		t.Fatalf("Listen called %d times, want 1", got)
	}
	var authURL string
	for i, st := range starts {
		if !st.OK || st.URL == "" {
			t.Fatalf("Start[%d] failed under concurrency: %+v", i, st)
		}
		if authURL == "" {
			authURL = st.URL
		} else if st.URL != authURL {
			t.Fatalf("Start[%d] URL = %q, want %q", i, st.URL, authURL)
		}
	}

	parsed, err := url.Parse(authURL)
	if err != nil {
		t.Fatal(err)
	}
	state := parsed.Query().Get("state")

	var cbWG sync.WaitGroup
	cbGate := make(chan struct{})
	statuses := make([]int, callers)
	for i := 0; i < callers; i++ {
		cbWG.Add(1)
		go func(idx int) {
			defer cbWG.Done()
			<-cbGate
			resp, reqErr := http.Get(redirect + "?code=once-code&state=" + url.QueryEscape(state))
			if reqErr == nil {
				statuses[idx] = resp.StatusCode
				resp.Body.Close()
			}
		}(i)
	}
	close(cbGate)
	cbWG.Wait()

	if got := exchangeCalls.Load(); got != 1 {
		t.Fatalf("token exchange called %d times, want 1", got)
	}
	okCount := 0
	for _, code := range statuses {
		if code == http.StatusOK {
			okCount++
		}
	}
	if okCount != 1 {
		t.Fatalf("HTTP 200 callbacks = %d, want 1 (statuses=%v)", okCount, statuses)
	}
	if tok, err := svc.Token(); err != nil || tok != "single-exchange-token" {
		t.Fatalf("Token() = %q, %v", tok, err)
	}
	if st := svc.Status(); !st.Authorized {
		t.Fatalf("Status() = %+v, want Authorized", st)
	}
}
