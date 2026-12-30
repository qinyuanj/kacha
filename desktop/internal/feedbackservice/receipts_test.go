package feedbackservice

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"
	"time"
)

func TestListMineNoIdentityMakesNoRequest(t *testing.T) {
	var requests atomic.Int32
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		w.WriteHeader(http.StatusInternalServerError)
	}))
	defer gitea.Close()

	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: gitea.Client(), RootFunc: func() string { return t.TempDir() }})
	out := svc.ListMine(false)
	if !out.OK || out.Kind != KindNoIdentity || out.IdentityReady || len(out.Items) != 0 {
		t.Fatalf("ListMine without identity = %+v", out)
	}
	if requests.Load() != 0 {
		t.Fatalf("ListMine without identity made %d HTTP requests, want zero", requests.Load())
	}
}

func TestListMineMapsStatusesFiltersPRsAndCaches(t *testing.T) {
	fixedNow := time.Date(2026, 12, 30, 8, 0, 0, 0, time.UTC)
	var issueRequests atomic.Int32
	var lastQuery string
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case testUserPath:
			_, _ = w.Write([]byte(`{"id":7,"login":"artist","full_name":"小画师"}`))
		case testIssuesPath:
			issueRequests.Add(1)
			lastQuery = r.URL.RawQuery
			if r.Header.Get("Authorization") != "token tok-read" {
				w.WriteHeader(http.StatusUnauthorized)
				return
			}
			_, _ = w.Write([]byte(`[
				{"number":1,"title":"待补充","state":"open","comments":2,"updated_at":"2026-12-30T07:50:00Z","labels":[{"name":"feedback/needs-info"}],"html_url":"http://gitea/1"},
				{"number":2,"title":"已发布","state":"closed","comments":1,"updated_at":"2026-12-29T07:50:00Z","labels":[{"name":"feedback/released"}],"html_url":"http://gitea/2"},
				{"number":3,"title":"研发中","state":"open","comments":1,"updated_at":"2026-12-28T07:50:00Z","labels":[{"name":"feedback/promoted"}],"html_url":"http://gitea/3"},
				{"number":4,"title":"暂不处理","state":"open","comments":1,"updated_at":"2026-12-27T07:50:00Z","labels":[{"name":"feedback/wontfix"}],"html_url":"http://gitea/4"},
				{"number":5,"title":"排队","state":"open","comments":0,"updated_at":"2026-12-26T07:50:00Z","labels":[],"html_url":"http://gitea/5"},
				{"number":6,"title":"旧关闭","state":"closed","comments":2,"updated_at":"2026-12-01T07:50:00Z","labels":[],"html_url":"http://gitea/6"},
				{"number":8,"title":"旧已发布","state":"closed","comments":2,"updated_at":"2026-11-01T07:50:00Z","labels":[{"name":"feedback/released"}],"html_url":"http://gitea/8"},
				{"number":7,"title":"PR","state":"open","comments":0,"updated_at":"2026-12-30T07:55:00Z","pull_request":{},"html_url":"http://gitea/7"}
			]`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer gitea.Close()

	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, Auth: &stubAuth{token: "tok-read"}, HTTPClient: gitea.Client(), RootFunc: func() string { return t.TempDir() }})
	svc.now = func() time.Time { return fixedNow }
	out := svc.ListMine(false)
	if !out.OK || !out.IdentityReady || len(out.Items) != 7 {
		t.Fatalf("ListMine = %+v", out)
	}
	if !strings.Contains(lastQuery, "created_by=artist") || !strings.Contains(lastQuery, "sort=recentupdate") || !strings.Contains(lastQuery, "type=issues") {
		t.Fatalf("list query = %q", lastQuery)
	}
	wantStatus := []string{StatusNeedsInfo, StatusReleased, StatusPromoted, StatusWontfix, StatusQueued, StatusClosed, StatusReleased}
	for i, want := range wantStatus {
		if out.Items[i].Status != want {
			t.Fatalf("item %d status = %q, want %q", i, out.Items[i].Status, want)
		}
		if out.Items[i].StatusLabel == "" {
			t.Fatalf("item %d missing Chinese status label", i)
		}
	}
	if out.Items[0].Unread != true || out.Items[1].Unread != true || out.Items[2].Unread != true || out.Items[3].Unread != true || out.Items[4].Unread != false || out.Items[5].Unread != false || out.Items[6].Unread != false {
		t.Fatalf("unread baselines = %+v", out.Items)
	}
	if out.UnreadCount != 4 || out.NeedsInfoCount != 1 {
		t.Fatalf("counts = unread %d needs_info %d", out.UnreadCount, out.NeedsInfoCount)
	}
	before := issueRequests.Load()
	cached := svc.ListMine(false)
	if !cached.FromCache || !cached.OK || issueRequests.Load() != before {
		t.Fatalf("cached ListMine = %+v requests before=%d after=%d", cached, before, issueRequests.Load())
	}
	forced := svc.ListMine(true)
	if forced.FromCache || !forced.OK || issueRequests.Load() != before+1 {
		t.Fatalf("forced ListMine = %+v requests before=%d after=%d", forced, before, issueRequests.Load())
	}
}

func TestSendPersistsSubmittedIssueAsReadAndInvalidatesListCache(t *testing.T) {
	root := t.TempDir()
	var listRequests atomic.Int32
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.URL.Path == testUserPath:
			_, _ = w.Write([]byte(`{"id":9,"login":"artist","full_name":"画师"}`))
		case r.URL.Path == testLabelsPath:
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodPost && r.URL.Path == testIssuesPath:
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"number":42,"html_url":"http://gitea/issues/42"}`))
		case r.URL.Path == testIssuesPath:
			listRequests.Add(1)
			_, _ = w.Write([]byte(`[{"number":42,"title":"刚提交","state":"open","comments":0,"updated_at":"2026-12-30T07:55:00Z","labels":[],"html_url":"http://gitea/issues/42"}]`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer gitea.Close()

	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, Auth: &stubAuth{token: "tok-send"}, HTTPClient: gitea.Client(), RootFunc: func() string { return root }})
	if out := svc.Send(Spec{Category: "bug", Body: "刚提交的问题"}); !out.OK {
		t.Fatalf("Send = %+v", out)
	}
	raw, err := os.ReadFile(filepath.Join(root, feedbackStateFilename))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "tok-send") {
		t.Fatalf("state file leaked token: %s", raw)
	}
	var state receiptState
	if err := json.Unmarshal(raw, &state); err != nil {
		t.Fatal(err)
	}
	if state.Login != "artist" || len(state.SubmittedNumbers) != 1 || state.SubmittedNumbers[0] != 42 {
		t.Fatalf("persisted state = %+v", state)
	}
	if cursor, ok := state.ReadState["42"]; !ok || cursor.LastSeenStatus != StatusQueued {
		t.Fatalf("persisted cursor = %+v", state.ReadState)
	}
	if _, ok := state.ReadState["42"]; !ok {
		t.Fatal("new issue cursor missing")
	}
	list := svc.ListMine(false)
	if !list.OK || len(list.Items) != 1 || list.Items[0].Unread || list.UnreadCount != 0 {
		t.Fatalf("ListMine after send = %+v", list)
	}
	if listRequests.Load() != 1 {
		t.Fatalf("list request count = %d, want 1", listRequests.Load())
	}
}

func TestListMineUsesSavedLoginAnonymouslyAndFallsBackToSubmittedNumbers(t *testing.T) {
	var authHeaders []string
	var paths []string
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		authHeaders = append(authHeaders, r.Header.Get("Authorization"))
		paths = append(paths, r.URL.Path)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case testIssuesPath:
			_, _ = w.Write([]byte(`[{"number":8,"title":"历史反馈","state":"open","comments":1,"updated_at":"2026-12-30T07:50:00Z","labels":[{"name":"feedback/promoted"}],"html_url":"http://gitea/8"}]`))
		case testIssuesPath + "/7":
			_, _ = w.Write([]byte(`{"number":7,"title":"本机提交","state":"open","comments":0,"updated_at":"2026-12-30T07:40:00Z","labels":[],"html_url":"http://gitea/7"}`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer gitea.Close()

	root1 := t.TempDir()
	root2 := t.TempDir()
	writeEmptyState(t, root1, receiptState{FormatVersion: 1, Login: "artist"})
	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, Auth: &stubAuth{}, HTTPClient: gitea.Client(), RootFunc: func() string { return root1 }})
	out := svc.ListMine(false)
	if !out.OK || len(out.Items) != 1 || out.Items[0].Number != 8 {
		t.Fatalf("saved login ListMine = %+v", out)
	}
	if len(authHeaders) == 0 || authHeaders[0] != "" {
		t.Fatalf("anonymous read auth headers = %#v", authHeaders)
	}

	svc2 := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, Auth: &stubAuth{}, HTTPClient: gitea.Client(), RootFunc: func() string { return root2 }})
	writeEmptyState(t, root2, receiptState{FormatVersion: 1, SubmittedNumbers: []int{7, 999}})
	paths = nil
	out2 := svc2.ListMine(false)
	if !out2.OK || len(out2.Items) != 1 || out2.Items[0].Number != 7 {
		t.Fatalf("submitted fallback ListMine = %+v paths=%v", out2, paths)
	}
	for _, p := range paths {
		if p != testIssuesPath+"/7" && p != testIssuesPath+"/999" {
			t.Fatalf("unexpected fallback path %q", p)
		}
	}
}

func TestMarkReadPersistsAndAuthResetClearsStateAndCache(t *testing.T) {
	root := t.TempDir()
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Path == testUserPath {
			_, _ = w.Write([]byte(`{"id":9,"login":"artist","full_name":"画师"}`))
			return
		}
		if r.URL.Path == testIssuesPath {
			_, _ = w.Write([]byte(`[{"number":5,"title":"反馈","state":"open","comments":1,"updated_at":"2026-12-30T07:50:00Z","labels":[{"name":"feedback/promoted"}],"html_url":"http://gitea/5"}]`))
			return
		}
		w.WriteHeader(http.StatusNotFound)
	}))
	defer gitea.Close()
	auth := &stubAuth{token: "tok"}
	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, Auth: auth, HTTPClient: gitea.Client(), RootFunc: func() string { return root }})
	if out := svc.ListMine(false); !out.OK || out.UnreadCount != 1 {
		t.Fatalf("initial ListMine = %+v", out)
	}
	if err := svc.MarkRead(MarkReadSpec{Number: 5, UpdatedAt: "2026-12-30T07:50:00Z", Status: StatusPromoted, LastCommentID: 77}); err != nil {
		t.Fatal(err)
	}
	after := svc.ListMine(false)
	if !after.OK || after.UnreadCount != 0 || after.Items[0].Unread {
		t.Fatalf("ListMine after MarkRead = %+v", after)
	}
	raw, _ := os.ReadFile(filepath.Join(root, feedbackStateFilename))
	if !strings.Contains(string(raw), "77") || !strings.Contains(string(raw), "promoted") {
		t.Fatalf("persisted read cursor = %s", raw)
	}
	if err := svc.AuthReset(); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root, feedbackStateFilename)); !os.IsNotExist(err) {
		t.Fatalf("AuthReset kept state file: %v", err)
	}
	if out := svc.ListMine(false); out.Kind != KindNoIdentity || out.UnreadCount != 0 {
		t.Fatalf("ListMine after AuthReset = %+v", out)
	}
}

func TestCorruptStateRecoversAndFollowsDynamicRoot(t *testing.T) {
	root1 := t.TempDir()
	root2 := t.TempDir()
	if err := os.WriteFile(filepath.Join(root1, feedbackStateFilename), []byte("{broken"), 0o600); err != nil {
		t.Fatal(err)
	}
	current := root1
	svc := New(Config{GiteaBase: "http://127.0.0.1:1", OwnerRepo: testOwnerRepo, HTTPClient: &http.Client{Timeout: time.Second}, RootFunc: func() string { return current }})
	if out := svc.ListMine(false); !out.OK || out.Kind != KindNoIdentity {
		t.Fatalf("corrupt state ListMine = %+v", out)
	}
	current = root2
	if err := svc.MarkRead(MarkReadSpec{Number: 3, UpdatedAt: "2026-12-30T07:00:00Z", Status: StatusReleased}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(root2, feedbackStateFilename)); err != nil {
		t.Fatalf("state not written under new root: %v", err)
	}
	if _, err := os.Stat(filepath.Join(root1, feedbackStateFilename)); err != nil {
		t.Fatalf("old root state disappeared: %v", err)
	}
}

func TestThreadReturnsCommentsAndStructuredFailure(t *testing.T) {
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Path {
		case testIssuesPath + "/7":
			_, _ = w.Write([]byte(`{"number":7,"title":"崩溃","body":"原始正文","state":"open","comments":2,"created_at":"2026-12-29T01:00:00Z","updated_at":"2026-12-30T01:00:00Z","labels":[{"name":"feedback/promoted"}],"html_url":"http://gitea/7"}`))
		case testIssuesPath + "/7/comments":
			_, _ = w.Write([]byte(`[{"id":101,"body":"第一条","created_at":"2026-12-29T02:00:00Z","user":{"login":"maintainer","full_name":"维护者"}},{"id":102,"body":"第二条","created_at":"2026-12-30T02:00:00Z","user":{"login":"maintainer"}}]`))
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer gitea.Close()
	root := t.TempDir()
	writeEmptyState(t, root, receiptState{FormatVersion: 1, Login: "artist"})
	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: gitea.Client(), RootFunc: func() string { return root }})
	out := svc.Thread(7)
	if !out.OK || out.Number != 7 || out.Status != StatusPromoted || len(out.Comments) != 2 || out.Comments[0].ID != 101 || out.Comments[0].Author != "维护者" {
		t.Fatalf("Thread = %+v", out)
	}
	missing := svc.Thread(404)
	if missing.OK || missing.Kind != KindNotFound {
		t.Fatalf("missing Thread = %+v", missing)
	}
}

func writeEmptyState(t *testing.T, root string, state receiptState) {
	t.Helper()
	if state.FormatVersion == 0 {
		state.FormatVersion = 1
	}
	raw, err := json.Marshal(state)
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, feedbackStateFilename), raw, 0o600); err != nil {
		t.Fatal(err)
	}
}
