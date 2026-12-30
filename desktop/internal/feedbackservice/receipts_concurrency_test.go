package feedbackservice

import (
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/qinyuanj/kacha/desktop/internal/feedbackauth"
)

func TestThreadClampsUntrustedCommentCount(t *testing.T) {
	var requests atomic.Int32
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case testIssuesPath + "/7":
			count := -5
			if requests.Add(1) > 1 {
				count = 1000000000
			}
			_, _ = w.Write([]byte("{\"number\":7,\"title\":\"异常计数\",\"state\":\"open\",\"comments\":" + strconv.Itoa(count) + ",\"updated_at\":\"2026-12-30T01:00:00Z\"}"))
		case testIssuesPath + "/7/comments":
			_, _ = w.Write([]byte(`[]`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer gitea.Close()
	root := t.TempDir()
	writeEmptyState(t, root, receiptState{FormatVersion: 1, Login: "artist"})
	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: gitea.Client(), RootFunc: func() string { return root }})
	for _, want := range []string{"negative", "huge"} {
		out := svc.Thread(7)
		if !out.OK || out.Number != 7 {
			t.Fatalf("Thread with %s comment count = %+v", want, out)
		}
	}
}

func TestMarkReadKeepsCacheForOfflineFallback(t *testing.T) {
	root := t.TempDir()
	var fail atomic.Bool
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if fail.Load() {
			w.WriteHeader(http.StatusInternalServerError)
			return
		}
		switch r.URL.Path {
		case testUserPath:
			_, _ = w.Write([]byte(`{"id":9,"login":"artist","full_name":"画师"}`))
		case testIssuesPath:
			_, _ = w.Write([]byte(`[{"number":5,"title":"反馈","state":"open","comments":1,"updated_at":"2026-12-30T07:50:00Z","labels":[{"name":"feedback/promoted"}],"html_url":"http://gitea/5"}]`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer gitea.Close()
	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, Auth: &stubAuth{token: "tok"}, HTTPClient: gitea.Client(), RootFunc: func() string { return root }})
	if out := svc.ListMine(false); !out.OK || out.UnreadCount != 1 {
		t.Fatalf("initial ListMine = %+v", out)
	}
	if err := svc.MarkRead(MarkReadSpec{Number: 5, UpdatedAt: "2026-12-30T07:50:00Z", Status: StatusPromoted, LastCommentID: 77}); err != nil {
		t.Fatal(err)
	}
	fail.Store(true)
	degraded := svc.ListMine(true)
	if !degraded.Degraded || len(degraded.Items) != 1 || degraded.Items[0].Unread || degraded.UnreadCount != 0 {
		t.Fatalf("offline list after MarkRead = %+v", degraded)
	}
}

type switchAuth struct {
	mu    sync.Mutex
	token string
}

func (a *switchAuth) Token() (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.token, nil
}

func (a *switchAuth) Status() feedbackauth.Status {
	a.mu.Lock()
	defer a.mu.Unlock()
	return feedbackauth.Status{Authorized: a.token != ""}
}

func (a *switchAuth) Start() feedbackauth.Start { return feedbackauth.Start{OK: true} }

func (a *switchAuth) Reset() error {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.token = ""
	return nil
}

func (a *switchAuth) set(token string) {
	a.mu.Lock()
	defer a.mu.Unlock()
	a.token = token
}

func TestAuthResetDiscardsInFlightIdentityAndListAcrossAccounts(t *testing.T) {
	root := t.TempDir()
	aliceListStarted := make(chan struct{}, 1)
	releaseAliceList := make(chan struct{}, 1)
	userCStarted := make(chan struct{}, 1)
	releaseUserC := make(chan struct{}, 1)
	release := func(ch chan struct{}) {
		select {
		case ch <- struct{}{}:
		default:
		}
	}
	defer release(releaseAliceList)
	defer release(releaseUserC)
	var aliceOnce, userCOnce sync.Once
	writeJSON := func(w http.ResponseWriter, body string) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(body))
	}
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeader := r.Header.Get("Authorization")
		switch r.URL.Path {
		case testUserPath:
			switch authHeader {
			case "token tok-a":
				writeJSON(w, `{"id":1,"login":"alice","full_name":"爱丽丝"}`)
			case "token tok-b":
				writeJSON(w, `{"id":2,"login":"bob","full_name":"鲍勃"}`)
			case "token tok-c":
				userCOnce.Do(func() { userCStarted <- struct{}{} })
				<-releaseUserC
				writeJSON(w, `{"id":3,"login":"carol","full_name":"卡罗尔"}`)
			case "token tok-d":
				writeJSON(w, `{"id":4,"login":"dave","full_name":"戴夫"}`)
			default:
				w.WriteHeader(http.StatusUnauthorized)
			}
		case testIssuesPath:
			switch r.URL.Query().Get("created_by") {
			case "alice":
				aliceOnce.Do(func() { aliceListStarted <- struct{}{} })
				<-releaseAliceList
				writeJSON(w, `[{"number":101,"title":"alice反馈","state":"open","comments":1,"updated_at":"2026-12-30T07:50:00Z","labels":[{"name":"feedback/promoted"}]}]`)
			case "bob":
				writeJSON(w, `[{"number":202,"title":"bob反馈","state":"open","comments":1,"updated_at":"2026-12-30T07:50:00Z","labels":[{"name":"feedback/promoted"}]}]`)
			case "carol":
				writeJSON(w, `[{"number":303,"title":"carol反馈","state":"open","comments":1,"updated_at":"2026-12-30T07:50:00Z","labels":[{"name":"feedback/promoted"}]}]`)
			case "dave":
				writeJSON(w, `[{"number":304,"title":"dave反馈","state":"open","comments":1,"updated_at":"2026-12-30T07:50:00Z","labels":[{"name":"feedback/promoted"}]}]`)
			default:
				writeJSON(w, `[]`)
			}
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer gitea.Close()

	auth := &switchAuth{token: "tok-a"}
	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, Auth: auth, HTTPClient: gitea.Client(), RootFunc: func() string { return root }})
	waitReset := func() {
		t.Helper()
		done := make(chan error, 1)
		go func() { done <- svc.AuthReset() }()
		select {
		case err := <-done:
			if err != nil {
				t.Fatalf("AuthReset: %v", err)
			}
		case <-time.After(2 * time.Second):
			t.Fatal("AuthReset blocked on in-flight request")
		}
	}
	waitOutcome := func(ch <-chan MineListOutcome, label string) MineListOutcome {
		t.Helper()
		select {
		case out := <-ch:
			return out
		case <-time.After(3 * time.Second):
			t.Fatalf("%s ListMine did not finish", label)
			return MineListOutcome{}
		}
	}

	// Phase 1: account A is already fetching its issue list when AuthReset happens.
	aliceOut := make(chan MineListOutcome, 1)
	go func() { aliceOut <- svc.ListMine(true) }()
	select {
	case <-aliceListStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("alice list request never started")
	}
	waitReset()
	auth.set("tok-b")
	bobOut := svc.ListMine(true)
	if !bobOut.OK || len(bobOut.Items) != 1 || bobOut.Items[0].Number != 202 {
		t.Fatalf("bob ListMine = %+v", bobOut)
	}
	release(releaseAliceList)
	staleAlice := waitOutcome(aliceOut, "alice")
	for _, item := range staleAlice.Items {
		if item.Number == 101 {
			t.Fatalf("stale alice list leaked after reset: %+v", staleAlice)
		}
	}
	cachedBob := svc.ListMine(false)
	if !cachedBob.OK || len(cachedBob.Items) != 1 || cachedBob.Items[0].Number != 202 {
		t.Fatalf("bob cache after stale alice completed = %+v", cachedBob)
	}
	raw, err := os.ReadFile(filepath.Join(root, feedbackStateFilename))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "bob") || strings.Contains(string(raw), "alice") {
		t.Fatalf("state file identity = %s", raw)
	}

	// Phase 2: account C blocks while resolving /user; AuthReset must not wait for it.
	waitReset()
	auth.set("tok-c")
	carolOut := make(chan MineListOutcome, 1)
	go func() { carolOut <- svc.ListMine(true) }()
	select {
	case <-userCStarted:
	case <-time.After(3 * time.Second):
		t.Fatal("carol user request never started")
	}
	waitReset()
	auth.set("tok-d")
	daveOut := svc.ListMine(true)
	if !daveOut.OK || len(daveOut.Items) != 1 || daveOut.Items[0].Number != 304 {
		t.Fatalf("dave ListMine = %+v", daveOut)
	}
	release(releaseUserC)
	staleCarol := waitOutcome(carolOut, "carol")
	for _, item := range staleCarol.Items {
		if item.Number == 303 {
			t.Fatalf("stale carol list leaked after reset: %+v", staleCarol)
		}
	}
	raw, err = os.ReadFile(filepath.Join(root, feedbackStateFilename))
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(raw), "dave") || strings.Contains(string(raw), "carol") {
		t.Fatalf("state file identity after phase 2 = %s", raw)
	}
}

type refreshGateAuth struct {
	tokenMu sync.Mutex
	once    sync.Once
	tokenIn chan struct{}
	release chan struct{}
	mu      sync.Mutex
	token   string
}

func (a *refreshGateAuth) Token() (string, error) {
	a.tokenMu.Lock()
	defer a.tokenMu.Unlock()
	a.once.Do(func() { close(a.tokenIn) })
	<-a.release
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.token, nil
}

func (a *refreshGateAuth) Status() feedbackauth.Status {
	a.mu.Lock()
	defer a.mu.Unlock()
	return feedbackauth.Status{Authorized: a.token != ""}
}

func (a *refreshGateAuth) Start() feedbackauth.Start { return feedbackauth.Start{OK: true} }

func (a *refreshGateAuth) Reset() error {
	a.tokenMu.Lock()
	defer a.tokenMu.Unlock()
	a.mu.Lock()
	a.token = ""
	a.mu.Unlock()
	return nil
}

func TestAuthStatusResetDuringCredentialRefreshDoesNotRestoreIdentity(t *testing.T) {
	root := t.TempDir()
	var issueRequests atomic.Int32
	releaseUser := make(chan struct{})
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case testUserPath:
			<-releaseUser
			_, _ = w.Write([]byte(`{"id":1,"login":"alice","full_name":"爱丽丝"}`))
		case testIssuesPath:
			issueRequests.Add(1)
			_, _ = w.Write([]byte(`[{"number":101,"title":"alice反馈","state":"open","comments":1,"updated_at":"2026-12-30T07:50:00Z","labels":[{"name":"feedback/promoted"}],"html_url":"http://gitea/101"}]`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer gitea.Close()

	auth := &refreshGateAuth{token: "tok-a", tokenIn: make(chan struct{}), release: make(chan struct{})}
	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, Auth: auth, HTTPClient: gitea.Client(), RootFunc: func() string { return root }})

	statusCh := make(chan feedbackauth.Status, 1)
	go func() { statusCh <- svc.AuthStatus() }()
	select {
	case <-auth.tokenIn:
	case <-time.After(3 * time.Second):
		t.Fatal("AuthStatus never started reading the credential")
	}

	resetCh := make(chan error, 1)
	go func() { resetCh <- svc.AuthReset() }()
	deadline := time.Now().Add(3 * time.Second)
	for svc.resetGenSnapshot() == 0 {
		if time.Now().After(deadline) {
			t.Fatal("AuthReset never advanced the reset generation")
		}
		time.Sleep(time.Millisecond)
	}
	close(auth.release)
	select {
	case err := <-resetCh:
		if err != nil {
			t.Fatalf("AuthReset: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("AuthReset blocked on an in-flight credential refresh")
	}
	close(releaseUser)
	select {
	case st := <-statusCh:
		if st.UserID != 0 || st.UserName != "" {
			t.Fatalf("stale AuthStatus restored old identity after reset: %+v", st)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("AuthStatus did not finish")
	}
	if raw, err := os.ReadFile(filepath.Join(root, feedbackStateFilename)); err == nil && strings.Contains(string(raw), "alice") {
		t.Fatalf("state file restored old login after reset: %s", raw)
	}
	out := svc.ListMine(false)
	if out.Kind != KindNoIdentity || len(out.Items) != 0 || out.UnreadCount != 0 {
		t.Fatalf("ListMine after reset restored old receipts: %+v", out)
	}
	if issueRequests.Load() != 0 {
		t.Fatalf("ListMine after reset fetched old account issues: %d", issueRequests.Load())
	}
}

type resetBlockAuth struct {
	mu      sync.Mutex
	token   string
	entered chan struct{}
	release chan struct{}
	once    sync.Once
}

func (a *resetBlockAuth) Token() (string, error) {
	a.mu.Lock()
	defer a.mu.Unlock()
	return a.token, nil
}

func (a *resetBlockAuth) Status() feedbackauth.Status {
	a.mu.Lock()
	defer a.mu.Unlock()
	return feedbackauth.Status{Authorized: a.token != ""}
}

func (a *resetBlockAuth) Start() feedbackauth.Start { return feedbackauth.Start{OK: true} }

func (a *resetBlockAuth) Reset() error {
	a.once.Do(func() { close(a.entered) })
	<-a.release
	a.mu.Lock()
	a.token = ""
	a.mu.Unlock()
	return nil
}

func TestListMineDuringAuthResetDoesNotReadOldCredential(t *testing.T) {
	root := t.TempDir()
	var requests atomic.Int32
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case testUserPath:
			_, _ = w.Write([]byte(`{"id":1,"login":"alice","full_name":"爱丽丝"}`))
		case testIssuesPath:
			_, _ = w.Write([]byte(`[{"number":101,"title":"alice反馈","state":"open","comments":1,"updated_at":"2026-12-30T07:50:00Z","labels":[{"name":"feedback/promoted"}]}]`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer gitea.Close()
	auth := &resetBlockAuth{token: "tok-a", entered: make(chan struct{}), release: make(chan struct{})}
	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, Auth: auth, HTTPClient: gitea.Client(), RootFunc: func() string { return root }})

	resetCh := make(chan error, 1)
	go func() { resetCh <- svc.AuthReset() }()
	select {
	case <-auth.entered:
	case <-time.After(3 * time.Second):
		t.Fatal("AuthReset never reached the credential store")
	}
	during := svc.ListMine(false)
	if during.Kind != KindNoIdentity || len(during.Items) != 0 || requests.Load() != 0 {
		t.Fatalf("ListMine during AuthReset read old credential: %+v requests=%d", during, requests.Load())
	}
	close(auth.release)
	select {
	case err := <-resetCh:
		if err != nil {
			t.Fatalf("AuthReset: %v", err)
		}
	case <-time.After(3 * time.Second):
		t.Fatal("AuthReset did not finish")
	}
	if raw, err := os.ReadFile(filepath.Join(root, feedbackStateFilename)); err == nil && strings.Contains(string(raw), "alice") {
		t.Fatalf("state file restored old login after reset: %s", raw)
	}
	after := svc.ListMine(false)
	if after.Kind != KindNoIdentity || len(after.Items) != 0 || requests.Load() != 0 {
		t.Fatalf("ListMine after reset restored old receipts: %+v requests=%d", after, requests.Load())
	}
}
