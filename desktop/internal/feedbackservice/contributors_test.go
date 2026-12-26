package feedbackservice

import (
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

type issueFixture struct {
	Number      int            `json:"number"`
	State       string         `json:"state,omitempty"`
	Labels      []any          `json:"labels,omitempty"`
	PullRequest map[string]any `json:"pull_request,omitempty"`
	User        *giteaUser     `json:"user"`
}

func TestContributorsAggregatesAnonymousAuthorsAndCaches(t *testing.T) {
	pageOne := []issueFixture{
		{Number: 20, State: "open", User: &giteaUser{Login: "alice-art", FullName: "   "}},
		{Number: 22, State: "open", User: &giteaUser{Login: "bob"}},
		{Number: 24, State: "closed", User: &giteaUser{Login: "artist", FullName: "叶潇彬-美术"}},
		{Number: 26, State: "open", User: &giteaUser{Login: "frank", FullName: "   "}},
		{Number: 28, State: "open", User: &giteaUser{Login: "weird", FullName: " \n、 Alice\t \x00  Art、 "}},
		{Number: 30, State: "open", User: &giteaUser{Login: "long", FullName: strings.Repeat("画", 40)}},
		{Number: 32, State: "open", User: &giteaUser{Login: "alias-bob", FullName: "BOB"}},
		{Number: 33, State: "open", User: &giteaUser{Login: "alias-alice", FullName: "ALICE"}},
		{Number: 34, State: "open", User: &giteaUser{Login: "alias-ye", FullName: "叶潇彬"}},
		{Number: 36, State: "open", User: &giteaUser{Login: "qinyuanj", FullName: "作者别名"}},
		{Number: 37, State: "open", User: &giteaUser{Login: "ADMIN", FullName: "管理员"}},
		{Number: 38, State: "open", User: &giteaUser{Login: " root ", FullName: "超级管理员"}},
		{Number: 39, State: "open", User: &giteaUser{Login: "regular", FullName: "覃远杰-美术"}},
		{Number: 40, State: "open", User: &giteaUser{Login: "regular2", FullName: "匿名-访客"}},
		{Number: 41, State: "open", User: &giteaUser{Login: "regular3", FullName: "QinyuanJ-测试"}},
		{Number: 42, State: "open", User: nil},
		{Number: 43, State: "open", PullRequest: map[string]any{"merged": false}, User: &giteaUser{Login: "pr-author", FullName: "合并请求作者"}},
		{Number: 44, State: "closed", User: &giteaUser{Login: "closed-old", FullName: "旧版用户-反馈"}},
	}
	for len(pageOne) < 50 {
		pageOne = append(pageOne, issueFixture{Number: 1000 + len(pageOne), State: "open", User: &giteaUser{Login: "root", FullName: "系统"}})
	}
	for left, right := 0, len(pageOne)-1; left < right; left, right = left+1, right-1 {
		pageOne[left], pageOne[right] = pageOne[right], pageOne[left]
	}
	pageTwo := []issueFixture{
		{Number: 4, State: "closed", User: &giteaUser{Login: "early-login"}},
		{Number: 5, State: "open", User: &giteaUser{Login: "小画师", FullName: "小画师"}},
	}

	var mu sync.Mutex
	var pages, authHeaders, badQueries []string
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != "/api/v1/repos/org/repo/issues" {
			http.NotFound(w, r)
			return
		}
		query := r.URL.Query()
		page, _ := strconv.Atoi(query.Get("page"))
		mu.Lock()
		pages = append(pages, query.Get("page"))
		authHeaders = append(authHeaders, r.Header.Get("Authorization"))
		if query.Get("state") != "all" || query.Get("type") != "issues" || query.Get("limit") != "50" || page < 1 {
			badQueries = append(badQueries, r.URL.RawQuery)
		}
		mu.Unlock()
		w.Header().Set("Content-Type", "application/json")
		switch page {
		case 1:
			_ = json.NewEncoder(w).Encode(pageOne)
		case 2:
			_ = json.NewEncoder(w).Encode(pageTwo)
		default:
			_, _ = w.Write([]byte(`[]`))
		}
	}))
	defer gitea.Close()

	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: "org/repo", HTTPClient: gitea.Client()})
	want := []string{"early", "小画师", "alice", "bob", "叶潇彬", "frank", "Alice Art", strings.Repeat("画", 32), "旧版用户"}
	got := svc.Contributors()
	if got == nil {
		t.Fatal("Contributors() returned nil, want non-nil slice")
	}
	if strings.Join(got, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("Contributors() = %#v, want %#v", got, want)
	}

	got[0] = "被调用方篡改"
	again := svc.Contributors()
	if strings.Join(again, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("cached Contributors() = %#v, want independent copy %#v", again, want)
	}

	mu.Lock()
	defer mu.Unlock()
	if strings.Join(pages, ",") != "1,2" {
		t.Fatalf("requested pages = %v, want [1 2] once each", pages)
	}
	for i, header := range authHeaders {
		if header != "" {
			t.Fatalf("request %d carried Authorization %q, want anonymous", i+1, header)
		}
	}
	if len(badQueries) != 0 {
		t.Fatalf("unexpected query strings: %v", badQueries)
	}
}

func TestContributorsCacheExpiresAfterFiveMinutes(t *testing.T) {
	var requests atomic.Int32
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode([]issueFixture{{Number: 1, State: "open", User: &giteaUser{Login: "artist", FullName: "老用户"}}})
	}))
	defer gitea.Close()

	now := time.Date(2026, 12, 26, 10, 0, 0, 0, time.UTC)
	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: "org/repo", HTTPClient: gitea.Client()})
	svc.now = func() time.Time { return now }
	if got := svc.Contributors(); len(got) != 1 || got[0] != "老用户" || requests.Load() != 1 {
		t.Fatalf("initial Contributors() = %#v, requests = %d", got, requests.Load())
	}
	now = now.Add(4*time.Minute + 59*time.Second)
	_ = svc.Contributors()
	if requests.Load() != 1 {
		t.Fatalf("cache expired early, requests = %d", requests.Load())
	}
	now = now.Add(time.Second)
	_ = svc.Contributors()
	if requests.Load() != 2 {
		t.Fatalf("cache did not expire at five minutes, requests = %d", requests.Load())
	}
}

func TestContributorsStopsAtTenPages(t *testing.T) {
	var requests atomic.Int32
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		rows := make([]issueFixture, 50)
		for i := range rows {
			rows[i] = issueFixture{Number: 1000 + i, State: "open", User: &giteaUser{Login: "artist", FullName: "重复的名字"}}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(rows)
	}))
	defer gitea.Close()

	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: "org/repo", HTTPClient: gitea.Client()})
	got := svc.Contributors()
	if len(got) != 1 || got[0] != "重复的名字" {
		t.Fatalf("Contributors() = %#v, want one deduplicated name", got)
	}
	if requests.Load() != 10 {
		t.Fatalf("requests = %d, want pagination capped at 10 pages", requests.Load())
	}
}

func TestContributorsSharesTotalDeadlineAcrossPages(t *testing.T) {
	deadlines := make(chan time.Time, 2)
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		rows := make([]issueFixture, 1)
		if r.URL.Query().Get("page") == "1" {
			rows = make([]issueFixture, 50)
		}
		for i := range rows {
			rows[i] = issueFixture{Number: 1000 + i, State: "open", User: &giteaUser{Login: "artist", FullName: "分页用户"}}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(rows)
	}))
	defer gitea.Close()

	client := gitea.Client()
	base := client.Transport
	client.Transport = feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		deadline, ok := req.Context().Deadline()
		if !ok {
			return nil, fmt.Errorf("contributor page request has no context deadline")
		}
		deadlines <- deadline
		return base.RoundTrip(req)
	})
	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: "org/repo", HTTPClient: client})
	got := svc.Contributors()
	if len(got) != 1 || got[0] != "分页用户" {
		t.Fatalf("Contributors() = %#v, want one name across both pages", got)
	}
	first, second := <-deadlines, <-deadlines
	if !first.Equal(second) {
		t.Fatalf("page deadlines differ: first %v, second %v; want one shared total timeout", first, second)
	}
	if remaining := time.Until(first); remaining <= 0 || remaining > contributorsFetchTimeout {
		t.Fatalf("remaining shared deadline = %v, want within (0, %v]", remaining, contributorsFetchTimeout)
	}
}

func TestContributorsCoalesceConcurrentCalls(t *testing.T) {
	var requests atomic.Int32
	started := make(chan struct{})
	release := make(chan struct{})
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		close(started)
		<-release
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode([]issueFixture{{Number: 1, State: "open", User: &giteaUser{Login: "artist", FullName: "并发用户"}}})
	}))
	defer gitea.Close()

	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: "org/repo", HTTPClient: gitea.Client()})
	results := make(chan []string, 8)
	go func() { results <- svc.Contributors() }()
	<-started
	for i := 1; i < 8; i++ {
		go func() { results <- svc.Contributors() }()
	}
	time.Sleep(30 * time.Millisecond)
	close(release)
	for i := 0; i < 8; i++ {
		got := <-results
		if len(got) != 1 || got[0] != "并发用户" {
			t.Fatalf("concurrent Contributors() = %#v", got)
		}
	}
	if requests.Load() != 1 {
		t.Fatalf("concurrent requests = %d, want one in-flight fetch", requests.Load())
	}
}

func TestSendSuccessInvalidatesCachedContributors(t *testing.T) {
	var mu sync.Mutex
	created := false
	listRequests := 0
	var listAuth []string
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/user":
			_, _ = w.Write([]byte(`{"id":7,"login":"artist","full_name":"美术"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/repos/org/repo/issues":
			mu.Lock()
			listRequests++
			listAuth = append(listAuth, r.Header.Get("Authorization"))
			hasNewIssue := created
			mu.Unlock()
			if !hasNewIssue {
				_, _ = w.Write([]byte(`[]`))
				return
			}
			_ = json.NewEncoder(w).Encode([]issueFixture{{Number: 9, State: "open", User: &giteaUser{Login: "new-artist", FullName: "新用户-美术"}}})
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/labels"):
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/repos/org/repo/issues":
			mu.Lock()
			created = true
			mu.Unlock()
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"number":9,"html_url":"http://gitea/issues/9"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer gitea.Close()

	svc := New(Config{
		GiteaBase: gitea.URL, OwnerRepo: "org/repo",
		Auth: &stubAuth{token: "tok-secret"}, HTTPClient: gitea.Client(),
	})
	if got := svc.Contributors(); got == nil || len(got) != 0 {
		t.Fatalf("initial Contributors() = %#v, want cached empty slice", got)
	}
	if out := svc.Send(Spec{Category: "bug", Body: "新反馈"}); !out.OK {
		t.Fatalf("Send() = %+v, want success", out)
	}
	got := svc.Contributors()
	if len(got) != 1 || got[0] != "新用户" {
		t.Fatalf("Contributors() after Send = %#v, want new contributor immediately visible", got)
	}
	_ = svc.Contributors()

	mu.Lock()
	defer mu.Unlock()
	if listRequests != 2 {
		t.Fatalf("list requests = %d, want initial fetch plus one post-invalidation fetch", listRequests)
	}
	for i, header := range listAuth {
		if header != "" {
			t.Fatalf("contributor list request %d carried Authorization %q", i+1, header)
		}
	}
}

func TestSendSuccessDuringContributorsFetchInvalidatesInFlightRead(t *testing.T) {
	var mu sync.Mutex
	created := false
	listRequests := 0
	firstListStarted := make(chan struct{})
	releaseFirstList := make(chan struct{})
	var releaseOnce sync.Once
	releaseFirst := func() { releaseOnce.Do(func() { close(releaseFirstList) }) }
	defer releaseFirst()

	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/user":
			_, _ = w.Write([]byte(`{"id":7,"login":"artist","full_name":"美术"}`))
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/repos/org/repo/issues":
			mu.Lock()
			listRequests++
			requestNo := listRequests
			hasNewIssue := created
			mu.Unlock()
			if requestNo == 1 {
				close(firstListStarted)
				<-releaseFirstList
				_, _ = w.Write([]byte(`[]`))
				return
			}
			if !hasNewIssue {
				_, _ = w.Write([]byte(`[]`))
				return
			}
			_ = json.NewEncoder(w).Encode([]issueFixture{{Number: 9, State: "open", User: &giteaUser{Login: "new-artist", FullName: "新用户-美术"}}})
		case r.Method == http.MethodGet && strings.HasSuffix(r.URL.Path, "/labels"):
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodPost && r.URL.Path == "/api/v1/repos/org/repo/issues":
			mu.Lock()
			created = true
			mu.Unlock()
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"number":9,"html_url":"http://gitea/issues/9"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer gitea.Close()

	svc := New(Config{
		GiteaBase: gitea.URL, OwnerRepo: "org/repo",
		Auth: &stubAuth{token: "tok-secret"}, HTTPClient: gitea.Client(),
	})
	oldResult := make(chan []string, 1)
	go func() { oldResult <- svc.Contributors() }()
	select {
	case <-firstListStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("initial contributors request did not start")
	}
	if out := svc.Send(Spec{Category: "bug", Body: "新反馈"}); !out.OK {
		t.Fatalf("Send() = %+v, want success", out)
	}

	newResult := make(chan []string, 1)
	go func() { newResult <- svc.Contributors() }()
	releaseFirst()

	select {
	case got := <-oldResult:
		if len(got) != 0 {
			t.Fatalf("pre-Send Contributors() = %#v, want old empty snapshot", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("initial contributors request did not finish")
	}
	select {
	case got := <-newResult:
		if len(got) != 1 || got[0] != "新用户" {
			t.Fatalf("post-Send Contributors() = %#v, want fresh contributor immediately visible", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("post-Send contributors request did not finish")
	}

	mu.Lock()
	defer mu.Unlock()
	if listRequests != 2 {
		t.Fatalf("list requests = %d, want old in-flight fetch plus one fresh post-Send fetch", listRequests)
	}
}

func TestContributorsFailuresReturnNonNilEmptySlice(t *testing.T) {
	t.Run("non-200", func(t *testing.T) {
		gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.WriteHeader(http.StatusServiceUnavailable)
		}))
		defer gitea.Close()
		svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: "org/repo", HTTPClient: gitea.Client()})
		got := svc.Contributors()
		if got == nil || len(got) != 0 {
			t.Fatalf("Contributors() on non-200 = %#v, want non-nil empty slice", got)
		}
	})

	t.Run("malformed-json", func(t *testing.T) {
		gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			_, _ = w.Write([]byte(`{broken`))
		}))
		defer gitea.Close()
		svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: "org/repo", HTTPClient: gitea.Client()})
		got := svc.Contributors()
		if got == nil || len(got) != 0 {
			t.Fatalf("Contributors() on malformed JSON = %#v, want non-nil empty slice", got)
		}
	})

	t.Run("timeout", func(t *testing.T) {
		gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			<-r.Context().Done()
		}))
		defer gitea.Close()
		client := gitea.Client()
		client.Timeout = 20 * time.Millisecond
		svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: "org/repo", HTTPClient: client})
		got := svc.Contributors()
		if got == nil || len(got) != 0 {
			t.Fatalf("Contributors() on timeout = %#v, want non-nil empty slice", got)
		}
	})

	t.Run("disconnected", func(t *testing.T) {
		gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
		base := gitea.URL
		gitea.Close()
		svc := New(Config{GiteaBase: base, OwnerRepo: "org/repo"})
		got := svc.Contributors()
		if got == nil || len(got) != 0 {
			t.Fatalf("Contributors() when disconnected = %#v, want non-nil empty slice", got)
		}
	})
}
