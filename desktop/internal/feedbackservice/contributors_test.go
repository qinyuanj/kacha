package feedbackservice

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"
)

// 测试替身与请求期望共用同一仓库标识；期望路径由它独立拼接，刻意不调用生产的
// issuesPath/apiURL，避免生产路径写错时测试同义反复地跟着通过。
const (
	testOwnerRepo   = "org/repo"
	testRepoAPIPath = "/api/v1/repos/" + testOwnerRepo
	testIssuesPath  = testRepoAPIPath + "/issues"
	testLabelsPath  = testRepoAPIPath + "/labels"
)

type issueFixture struct {
	Number      int            `json:"number"`
	State       string         `json:"state,omitempty"`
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
		// 第二页才出现的别名仍要与第一页的 frank 忽略大小写去重；跨页去重只由本聚合用例负责。
		{Number: 45, State: "open", User: &giteaUser{Login: "second-page-frank", FullName: "FRANK"}},
	}

	var mu sync.Mutex
	var pages, authHeaders, badQueries []string
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != testIssuesPath {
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

	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: gitea.Client()})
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
	again[0] = "缓存命中结果被篡改"
	third := svc.Contributors()
	if strings.Join(third, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("Contributors() after mutating cache-hit result = %#v, want independent copy %#v", third, want)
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
	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: gitea.Client()})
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

func TestContributorsEnforcesResponseLimit(t *testing.T) {
	// 单页响应上限为 4 MiB 是实现选择，这里手写独立期望，不复用生产常量。
	const responseLimit = 4 << 20
	const paddedName = "上限内画师"
	const recoveryName = "恢复正常画师"

	for _, tc := range []struct {
		name         string
		bodySize     int
		wantAccepted bool
	}{
		{name: "exactly-at-limit-is-accepted", bodySize: responseLimit, wantAccepted: true},
		{name: "over-limit-valid-prefix-is-rejected", bodySize: responseLimit + 1, wantAccepted: false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fixture := func(name string) []byte {
				body, err := json.Marshal([]issueFixture{{Number: 1, State: "open", User: &giteaUser{Login: "artist", FullName: name}}})
				if err != nil {
					t.Fatalf("marshal fixture: %v", err)
				}
				return body
			}
			prefix := fixture(paddedName)
			// 正常 JSON 数组后只跟合法尾随空白，超过上限时前 4 MiB 本身仍是可完整解析的有姓名名单。
			padded := append(append([]byte(nil), prefix...), bytes.Repeat([]byte(" "), tc.bodySize-len(prefix))...)
			recovered := fixture(recoveryName)
			var requests atomic.Int32
			client := &http.Client{Transport: feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
				body := recovered
				if requests.Add(1) == 1 {
					body = padded
				}
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(bytes.NewReader(body)),
					Request:    req,
				}, nil
			})}
			svc := New(Config{GiteaBase: "http://gitea.test", OwnerRepo: testOwnerRepo, HTTPClient: client})

			got := svc.Contributors()
			if tc.wantAccepted {
				if len(got) != 1 || got[0] != paddedName {
					t.Fatalf("Contributors() for exactly %d-byte response = %#v, want [%q]", tc.bodySize, got, paddedName)
				}
				if cached := svc.Contributors(); len(cached) != 1 || cached[0] != paddedName {
					t.Fatalf("cached Contributors() for at-limit response = %#v, want [%q]", cached, paddedName)
				}
				if requests.Load() != 1 {
					t.Fatalf("requests for at-limit response across two reads = %d, want 1 (accepted list cached)", requests.Load())
				}
				return
			}
			if got == nil || len(got) != 0 {
				t.Fatalf("Contributors() for %d-byte response with valid JSON prefix = %#v, want non-nil empty fallback", tc.bodySize, got)
			}
			if requests.Load() != 1 {
				t.Fatalf("requests after rejected oversized response = %d, want 1", requests.Load())
			}
			next := svc.Contributors()
			if len(next) != 1 || next[0] != recoveryName {
				t.Fatalf("Contributors() on next normal call = %#v, want [%q]", next, recoveryName)
			}
			if requests.Load() != 2 {
				t.Fatalf("requests after oversized response and normal retry = %d, want 2 (oversized response must not be cached)", requests.Load())
			}
		})
	}
}

func TestContributorsLiteralEmptyArrayIsCachedSuccess(t *testing.T) {
	var requests atomic.Int32
	client := &http.Client{Transport: feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		requests.Add(1)
		return &http.Response{
			StatusCode: http.StatusOK,
			Header:     http.Header{"Content-Type": []string{"application/json"}},
			Body:       io.NopCloser(strings.NewReader("[]")),
			Request:    req,
		}, nil
	})}
	svc := New(Config{GiteaBase: "http://gitea.test", OwnerRepo: testOwnerRepo, HTTPClient: client})

	got := svc.Contributors()
	if got == nil || len(got) != 0 {
		t.Fatalf("Contributors() on literal [] = %#v, want non-nil empty slice", got)
	}
	if requests.Load() != 1 {
		t.Fatalf("requests after first literal [] read = %d, want 1", requests.Load())
	}
	again := svc.Contributors()
	if again == nil || len(again) != 0 {
		t.Fatalf("Contributors() second read of literal [] = %#v, want non-nil empty slice", again)
	}
	if requests.Load() != 1 {
		t.Fatalf("requests after second read of literal [] = %d, want 1 (successful empty list is a cache hit)", requests.Load())
	}
}

func TestContributorsStopsAtTenPages(t *testing.T) {
	var requests atomic.Int32
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		requests.Add(1)
		page, _ := strconv.Atoi(r.URL.Query().Get("page"))
		rows := make([]issueFixture, 50)
		for i := range rows {
			// 每行姓名都不同：本用例只守住页数上限，不依赖去重把重复名单收缩成一条。
			rows[i] = issueFixture{Number: page*1000 + i, State: "open", User: &giteaUser{Login: "artist", FullName: fmt.Sprintf("第%02d页画师%02d", page, i+1)}}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(rows)
	}))
	defer gitea.Close()

	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: gitea.Client()})
	got := svc.Contributors()
	if len(got) != 500 {
		t.Fatalf("Contributors() returned %d names, want all 500 distinct names from pages 1..10", len(got))
	}
	if got[0] != "第01页画师01" || got[len(got)-1] != "第10页画师50" {
		t.Fatalf("Contributors() first = %q, last = %q; want %q .. %q", got[0], got[len(got)-1], "第01页画师01", "第10页画师50")
	}
	if requests.Load() != 10 {
		t.Fatalf("requests = %d, want pagination capped at 10 pages", requests.Load())
	}
}

func TestContributorsSharesTotalDeadlineAcrossPages(t *testing.T) {
	type pageRequest struct {
		page     string
		deadline time.Time
	}
	var mu sync.Mutex
	var requests []pageRequest
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		page, _ := strconv.Atoi(r.URL.Query().Get("page"))
		rows := make([]issueFixture, 1)
		if page == 1 {
			rows = make([]issueFixture, 50)
		}
		for i := range rows {
			// 两页姓名各不相同：本用例只守住两页共享同一绝对期限，不依赖重复名去重。
			rows[i] = issueFixture{Number: page*1000 + i, State: "open", User: &giteaUser{Login: "artist", FullName: fmt.Sprintf("期限第%02d页画师%02d", page, i+1)}}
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
		mu.Lock()
		requests = append(requests, pageRequest{page: req.URL.Query().Get("page"), deadline: deadline})
		mu.Unlock()
		return base.RoundTrip(req)
	})
	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: client})
	started := time.Now()
	got := svc.Contributors()
	if len(got) != 51 {
		t.Fatalf("Contributors() returned %d names, want 50 names from page 1 plus 1 from page 2", len(got))
	}
	if got[0] != "期限第01页画师01" || got[49] != "期限第01页画师50" || got[50] != "期限第02页画师01" {
		t.Fatalf("Contributors() = %#v, want all distinct names from both pages in issue order", got)
	}
	mu.Lock()
	observed := append([]pageRequest(nil), requests...)
	mu.Unlock()
	if len(observed) != 2 {
		t.Fatalf("page requests = %d (%v), want both pages", len(observed), observed)
	}
	if observed[0].page != "1" || observed[1].page != "2" {
		t.Fatalf("requested pages = %q, %q; want %q, %q", observed[0].page, observed[1].page, "1", "2")
	}
	first, second := observed[0].deadline, observed[1].deadline
	if !first.Equal(second) {
		t.Fatalf("page deadlines differ: first %v, second %v; want one shared total timeout", first, second)
	}
	// 5 秒是工单写明的总期限，在这里手写独立期望，不复用生产代码的常量；只留 500ms 调度余量。
	const wantTotalTimeout = 5 * time.Second
	elapsed := first.Sub(started)
	if elapsed < wantTotalTimeout || elapsed > wantTotalTimeout+500*time.Millisecond {
		t.Fatalf("first page deadline is %v after fetch started, want %v total timeout", elapsed, wantTotalTimeout)
	}
}

func TestContributorsCoalesceConcurrentCalls(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		var requests atomic.Int32
		started := make(chan struct{})
		var startedOnce sync.Once
		release := make(chan struct{})
		rawBody, err := json.Marshal([]issueFixture{{Number: 1, State: "open", User: &giteaUser{Login: "artist", FullName: "并发用户"}}})
		if err != nil {
			t.Fatalf("marshal fixture: %v", err)
		}
		client := &http.Client{Transport: feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			requests.Add(1)
			startedOnce.Do(func() { close(started) })
			<-release
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(strings.NewReader(string(rawBody))),
				Request:    req,
			}, nil
		})}

		svc := New(Config{GiteaBase: "http://gitea.test", OwnerRepo: testOwnerRepo, HTTPClient: client})
		results := make(chan []string, 8)
		go func() { results <- svc.Contributors() }()
		<-started
		for i := 1; i < 8; i++ {
			go func() { results <- svc.Contributors() }()
		}
		synctest.Wait()
		close(release)
		for i := 0; i < 8; i++ {
			got := <-results
			if len(got) != 1 || got[0] != "并发用户" {
				t.Fatalf("concurrent Contributors() #%d = %#v", i, got)
			}
			got[0] = "并发调用方篡改"
		}
		if cached := svc.Contributors(); len(cached) != 1 || cached[0] != "并发用户" {
			t.Fatalf("Contributors() after mutating concurrent results = %#v, want independent cached copy", cached)
		}
		if requests.Load() != 1 {
			t.Fatalf("concurrent requests = %d, want one in-flight fetch", requests.Load())
		}
	})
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
		case r.Method == http.MethodGet && r.URL.Path == testIssuesPath:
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
		case r.Method == http.MethodGet && r.URL.Path == testLabelsPath:
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodPost && r.URL.Path == testIssuesPath:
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
		GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo,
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

func TestCreateIssueInvalidatesContributorsBeforeAttachmentFailure(t *testing.T) {
	for _, tc := range []struct {
		name         string
		uploadStatus int
		patchStatus  int
		wantUploads  int
		wantPatches  int
	}{
		{name: "upload-fails", uploadStatus: http.StatusServiceUnavailable, patchStatus: http.StatusOK, wantUploads: 1},
		{name: "link-patch-fails", uploadStatus: http.StatusCreated, patchStatus: http.StatusServiceUnavailable, wantUploads: 1, wantPatches: 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var mu sync.Mutex
			created := false
			listRequests, uploads, patches := 0, 0, 0
			uploadStarted := make(chan struct{})
			releaseUploadCh := make(chan struct{})
			var uploadStartedOnce, releaseOnce sync.Once
			releaseUpload := func() { releaseOnce.Do(func() { close(releaseUploadCh) }) }
			gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				w.Header().Set("Content-Type", "application/json")
				switch {
				case r.Method == http.MethodGet && r.URL.Path == "/api/v1/user":
					_, _ = w.Write([]byte(`{"id":7,"login":"artist","full_name":"美术"}`))
				case r.Method == http.MethodGet && r.URL.Path == testLabelsPath:
					_, _ = w.Write([]byte(`[]`))
				case r.Method == http.MethodGet && r.URL.Path == testIssuesPath:
					mu.Lock()
					listRequests++
					hasNewIssue := created
					mu.Unlock()
					if !hasNewIssue {
						_, _ = w.Write([]byte(`[]`))
						return
					}
					_ = json.NewEncoder(w).Encode([]issueFixture{{Number: 9, State: "open", User: &giteaUser{Login: "new-artist", FullName: "新用户-美术"}}})
				case r.Method == http.MethodPost && r.URL.Path == testIssuesPath:
					mu.Lock()
					created = true
					mu.Unlock()
					w.WriteHeader(http.StatusCreated)
					_, _ = w.Write([]byte(`{"number":9,"html_url":"http://gitea/issues/9"}`))
				case r.Method == http.MethodPost && r.URL.Path == testIssuesPath+"/9/assets":
					mu.Lock()
					uploads++
					mu.Unlock()
					uploadStartedOnce.Do(func() { close(uploadStarted) })
					// 模拟慢附件上传：通知测试已进入上传，再阻塞到测试方确认贡献者缓存已失效。
					<-releaseUploadCh
					w.WriteHeader(tc.uploadStatus)
					if tc.uploadStatus < 300 {
						_, _ = w.Write([]byte(`{"browser_download_url":"http://gitea/asset/1"}`))
					}
				case r.Method == http.MethodPatch && r.URL.Path == testIssuesPath+"/9":
					mu.Lock()
					patches++
					mu.Unlock()
					w.WriteHeader(tc.patchStatus)
				default:
					http.NotFound(w, r)
				}
			}))
			// 失败清理必须先放行阻塞的上传 handler，再关闭 server，否则 Close 会等待永不返回的 handler。
			defer func() {
				releaseUpload()
				gitea.Close()
			}()

			svc := New(Config{
				GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo,
				Auth: &stubAuth{token: "tok-secret"}, HTTPClient: gitea.Client(),
			})
			// 先预热旧缓存：建单前名单为空且仍在 TTL 内，后续只有真正失效才会重新拉取。
			if got := svc.Contributors(); got == nil || len(got) != 0 {
				t.Fatalf("initial Contributors() = %#v, want prewarmed cached empty slice", got)
			}

			sendResult := make(chan Outcome, 1)
			go func() {
				sendResult <- svc.Send(Spec{
					Category: "bug", Body: "带附件的反馈",
					Screenshots: []Attachment{{Name: "a.png", ContentType: "image/png", Data: []byte("PNG")}},
				})
			}()
			select {
			case <-uploadStarted:
			case out := <-sendResult:
				t.Fatalf("Send() = %+v before attachment upload started, want upload in flight", out)
			case <-time.After(2 * time.Second):
				t.Fatal("attachment upload did not start")
			}

			// 附件 handler 仍阻塞时读取贡献者：建单成功必须已失效旧缓存，不能等 Send 返回才失效。
			contributorsResult := make(chan []string, 1)
			go func() { contributorsResult <- svc.Contributors() }()
			var duringUpload []string
			select {
			case duringUpload = <-contributorsResult:
			case <-time.After(2 * time.Second):
				t.Fatal("Contributors() during in-flight attachment upload did not finish")
			}
			if len(duringUpload) != 1 || duringUpload[0] != "新用户" {
				t.Fatalf("Contributors() while attachment upload is still in flight = %#v, want new contributor immediately visible", duringUpload)
			}

			releaseUpload()
			var out Outcome
			select {
			case out = <-sendResult:
			case <-time.After(2 * time.Second):
				t.Fatal("Send() did not finish after attachment upload was released")
			}
			if out.OK || out.Kind != KindRejected {
				t.Fatalf("Send() = %+v, want existing rejection result after issue creation", out)
			}
			if got := svc.Contributors(); len(got) != 1 || got[0] != "新用户" {
				t.Fatalf("Contributors() after failed attachment = %#v, want fresh cached contributor preserved", got)
			}

			mu.Lock()
			defer mu.Unlock()
			if listRequests != 2 {
				t.Fatalf("list requests = %d, want initial fetch plus one post-creation fetch during upload", listRequests)
			}
			if uploads != tc.wantUploads || patches != tc.wantPatches {
				t.Fatalf("uploads = %d, patches = %d; want uploads %d, patches %d", uploads, patches, tc.wantUploads, tc.wantPatches)
			}
		})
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

	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		switch {
		case r.Method == http.MethodGet && r.URL.Path == "/api/v1/user":
			_, _ = w.Write([]byte(`{"id":7,"login":"artist","full_name":"美术"}`))
		case r.Method == http.MethodGet && r.URL.Path == testIssuesPath:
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
		case r.Method == http.MethodGet && r.URL.Path == testLabelsPath:
			_, _ = w.Write([]byte(`[]`))
		case r.Method == http.MethodPost && r.URL.Path == testIssuesPath:
			mu.Lock()
			created = true
			mu.Unlock()
			w.WriteHeader(http.StatusCreated)
			_, _ = w.Write([]byte(`{"number":9,"html_url":"http://gitea/issues/9"}`))
		default:
			http.NotFound(w, r)
		}
	}))
	defer func() {
		releaseFirst()
		gitea.Close()
	}()

	svc := New(Config{
		GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo,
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

	select {
	case got := <-newResult:
		if len(got) != 1 || got[0] != "新用户" {
			t.Fatalf("post-Send Contributors() = %#v, want fresh contributor immediately visible", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("post-Send contributors request did not finish before the old response was released")
	}

	// 先让建单后的新读取返回新名单，再释放旧响应，确保旧响应无法抢先结束而漏检等待保护。
	releaseFirst()

	select {
	case got := <-oldResult:
		if len(got) != 0 {
			t.Fatalf("pre-Send Contributors() = %#v, want old empty snapshot", got)
		}
	case <-time.After(2 * time.Second):
		t.Fatal("initial contributors request did not finish")
	}
	if cached := svc.Contributors(); len(cached) != 1 || cached[0] != "新用户" {
		t.Fatalf("Contributors() after old response = %#v, want fresh cached contributor preserved", cached)
	}

	mu.Lock()
	defer mu.Unlock()
	if listRequests != 2 {
		t.Fatalf("list requests = %d, want old in-flight fetch plus one fresh post-Send fetch", listRequests)
	}
}

func TestSendSuccessDuringContributorsFetchOldFinishesWhileNewReadInFlight(t *testing.T) {
	synctest.Test(t, func(t *testing.T) {
		oldStarted := make(chan struct{})
		releaseOld := make(chan struct{})
		newStarted := make(chan struct{})
		releaseNew := make(chan struct{})
		var releaseOldOnce, releaseNewOnce sync.Once
		releaseOldRead := func() { releaseOldOnce.Do(func() { close(releaseOld) }) }
		releaseNewRead := func() { releaseNewOnce.Do(func() { close(releaseNew) }) }
		// 失败路径先放行两个阻塞的传输层回调，避免 synctest 因残留阻塞 goroutine 再报 deadlock。
		defer releaseOldRead()
		defer releaseNewRead()
		var requests atomic.Int32

		oldBody, err := json.Marshal([]issueFixture{})
		if err != nil {
			t.Fatalf("marshal old fixture: %v", err)
		}
		newBody, err := json.Marshal([]issueFixture{{Number: 9, State: "open", User: &giteaUser{Login: "new-artist", FullName: "新用户-美术"}}})
		if err != nil {
			t.Fatalf("marshal new fixture: %v", err)
		}
		respond := func(req *http.Request, status int, body []byte) *http.Response {
			return &http.Response{
				StatusCode: status,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(bytes.NewReader(body)),
				Request:    req,
			}
		}
		client := &http.Client{Transport: feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			switch {
			case req.Method == http.MethodGet && req.URL.Path == "/api/v1/user":
				return respond(req, http.StatusOK, []byte(`{"id":7,"login":"artist","full_name":"美术"}`)), nil
			case req.Method == http.MethodGet && req.URL.Path == testLabelsPath:
				return respond(req, http.StatusOK, []byte(`[]`)), nil
			case req.Method == http.MethodPost && req.URL.Path == testIssuesPath:
				return respond(req, http.StatusCreated, []byte(`{"number":9,"html_url":"http://gitea/issues/9"}`)), nil
			case req.Method == http.MethodGet && req.URL.Path == testIssuesPath:
				switch requests.Add(1) {
				case 1:
					close(oldStarted)
					<-releaseOld
					return respond(req, http.StatusOK, oldBody), nil
				case 2:
					close(newStarted)
					<-releaseNew
					return respond(req, http.StatusOK, newBody), nil
				default:
					// 旧读取若错误地清掉新请求的 loading，第三个调用会走到这里另发请求；立即返回让断言失败而不是挂起。
					return respond(req, http.StatusOK, []byte(`[]`)), nil
				}
			default:
				return respond(req, http.StatusNotFound, []byte(`{"message":"not found"}`)), nil
			}
		})}

		svc := New(Config{
			GiteaBase: "http://gitea.test", OwnerRepo: testOwnerRepo,
			Auth: &stubAuth{token: "tok-secret"}, HTTPClient: client,
		})

		oldResult := make(chan []string, 1)
		go func() { oldResult <- svc.Contributors() }()
		<-oldStarted

		if out := svc.Send(Spec{Category: "bug", Body: "新反馈"}); !out.OK {
			t.Fatalf("Send() = %+v, want success", out)
		}

		newResult := make(chan []string, 1)
		go func() { newResult <- svc.Contributors() }()
		<-newStarted

		// 先让建单前的旧请求结束；新请求仍被阻塞在传输层，旧读取不能清掉它的 loading。
		releaseOldRead()
		if got := <-oldResult; got == nil || len(got) != 0 {
			t.Fatalf("pre-Send Contributors() = %#v, want old empty snapshot", got)
		}
		synctest.Wait()
		if got := requests.Load(); got != 2 {
			t.Fatalf("list requests after old read finished = %d, want 2 (old read must not clear the new in-flight read)", got)
		}

		// 旧请求已经结束，第三个调用这时才发起，必须加入仍在途的新读取而不是另发请求。
		thirdResult := make(chan []string, 1)
		go func() { thirdResult <- svc.Contributors() }()
		synctest.Wait()
		if got := requests.Load(); got != 2 {
			t.Fatalf("list requests after third call while post-Send read in flight = %d, want 2 (third call must join the new in-flight read)", got)
		}
		select {
		case got := <-thirdResult:
			t.Fatalf("third Contributors() = %#v before the post-Send read completed; want it to keep waiting on the new read", got)
		default:
		}

		releaseNewRead()
		if got := <-newResult; len(got) != 1 || got[0] != "新用户" {
			t.Fatalf("post-Send Contributors() = %#v, want [\"新用户\"]", got)
		}
		if got := <-thirdResult; len(got) != 1 || got[0] != "新用户" {
			t.Fatalf("third Contributors() joined post-Send read = %#v, want [\"新用户\"]", got)
		}
		if cached := svc.Contributors(); len(cached) != 1 || cached[0] != "新用户" {
			t.Fatalf("Contributors() after both reads = %#v, want fresh cached contributor", cached)
		}
		if got := requests.Load(); got != 2 {
			t.Fatalf("list requests = %d, want old in-flight fetch plus one fresh post-Send fetch", got)
		}
	})
}

func TestContributorsFailuresReturnNonNilEmptySlice(t *testing.T) {
	t.Run("non-200", func(t *testing.T) {
		gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			// 响应体本身是合法且有姓名的名单：若删掉状态码守卫，这里会把 503 的内容当成贡献者返回。
			w.Header().Set("Content-Type", "application/json")
			w.WriteHeader(http.StatusServiceUnavailable)
			_, _ = w.Write([]byte(`[{"number":1,"state":"open","user":{"login":"leaked-artist","full_name":"不应显示"}}]`))
		}))
		defer gitea.Close()
		svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: gitea.Client()})
		got := svc.Contributors()
		if got == nil || len(got) != 0 {
			t.Fatalf("Contributors() on non-200 with named body = %#v, want non-nil empty slice", got)
		}
	})

	t.Run("malformed-json", func(t *testing.T) {
		var requests atomic.Int32
		gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if requests.Add(1) == 1 {
				// 数组里的姓名可被解码，但 number 字段类型不兼容会令 Unmarshal 返回错误并留下部分结果；
				// 只保留 rows == nil 守卫而漏掉错误守卫时，这里会把「不应部分显示」当作有效名单。
				_, _ = w.Write([]byte(`[{"number":"not-a-number","state":"open","user":{"login":"partial-artist","full_name":"不应部分显示"}}]`))
				return
			}
			// 解析失败后的下一次请求立刻返回合法人员：若坏 JSON 被当成空名单缓存，恢复读取会命中旧缓存。
			_ = json.NewEncoder(w).Encode([]issueFixture{{Number: 2, State: "open", User: &giteaUser{Login: "recovered-artist", FullName: "恢复用户"}}})
		}))
		defer gitea.Close()
		svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: gitea.Client()})
		got := svc.Contributors()
		if got == nil || len(got) != 0 {
			t.Fatalf("Contributors() on malformed JSON = %#v, want non-nil empty slice", got)
		}
		recovered := svc.Contributors()
		if len(recovered) != 1 || recovered[0] != "恢复用户" {
			t.Fatalf("Contributors() after malformed JSON = %#v, want retry to return valid contributor", recovered)
		}
		if requests.Load() != 2 {
			t.Fatalf("requests after malformed JSON = %d, want failed parse not cached and a second request", requests.Load())
		}
	})

	t.Run("timeout", func(t *testing.T) {
		gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			<-r.Context().Done()
		}))
		defer gitea.Close()
		client := gitea.Client()
		client.Timeout = 20 * time.Millisecond
		svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: client})
		got := svc.Contributors()
		if got == nil || len(got) != 0 {
			t.Fatalf("Contributors() on timeout = %#v, want non-nil empty slice", got)
		}
	})

	t.Run("null-first-page", func(t *testing.T) {
		var requests atomic.Int32
		gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if requests.Add(1) == 1 {
				_, _ = w.Write([]byte(`null`))
				return
			}
			_ = json.NewEncoder(w).Encode([]issueFixture{{Number: 2, State: "open", User: &giteaUser{Login: "recovered-artist", FullName: "恢复用户"}}})
		}))
		defer gitea.Close()
		svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: gitea.Client()})
		got := svc.Contributors()
		if got == nil || len(got) != 0 {
			t.Fatalf("Contributors() on 200 null first page = %#v, want non-nil empty slice", got)
		}
		recovered := svc.Contributors()
		if len(recovered) != 1 || recovered[0] != "恢复用户" {
			t.Fatalf("Contributors() after 200 null first page = %#v, want uncached retry to return [\"恢复用户\"]", recovered)
		}
		if requests.Load() != 2 {
			t.Fatalf("requests after 200 null first page = %d, want 2", requests.Load())
		}
	})

	t.Run("null-second-page", func(t *testing.T) {
		pageOne := make([]issueFixture, 50)
		for i := range pageOne {
			pageOne[i] = issueFixture{Number: 100 + i, State: "open", User: &giteaUser{Login: "first-page-artist", FullName: "第一页画师"}}
		}
		pageTwo := []issueFixture{{Number: 200, State: "open", User: &giteaUser{Login: "second-page-artist", FullName: "第二页画师"}}}
		var healthy atomic.Bool
		var requests atomic.Int32
		gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			requests.Add(1)
			w.Header().Set("Content-Type", "application/json")
			switch r.URL.Query().Get("page") {
			case "1":
				_ = json.NewEncoder(w).Encode(pageOne)
			case "2":
				if !healthy.Load() {
					_, _ = w.Write([]byte(`null`))
					return
				}
				_ = json.NewEncoder(w).Encode(pageTwo)
			default:
				_, _ = w.Write([]byte(`[]`))
			}
		}))
		defer gitea.Close()
		svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: gitea.Client()})
		got := svc.Contributors()
		if got == nil || len(got) != 0 {
			t.Fatalf("Contributors() when page 2 returns 200 null = %#v, want non-nil empty slice without leaking page 1", got)
		}
		healthy.Store(true)
		recovered := svc.Contributors()
		want := []string{"第一页画师", "第二页画师"}
		if strings.Join(recovered, "\x00") != strings.Join(want, "\x00") {
			t.Fatalf("Contributors() after page 2 recovers = %#v, want %#v", recovered, want)
		}
		if requests.Load() != 4 {
			t.Fatalf("requests across failed 2-page fetch and recovered 2-page retry = %d, want 4", requests.Load())
		}
	})

	t.Run("disconnected", func(t *testing.T) {
		gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {}))
		base := gitea.URL
		gitea.Close()
		svc := New(Config{GiteaBase: base, OwnerRepo: testOwnerRepo})
		got := svc.Contributors()
		if got == nil || len(got) != 0 {
			t.Fatalf("Contributors() when disconnected = %#v, want non-nil empty slice", got)
		}
	})
}
