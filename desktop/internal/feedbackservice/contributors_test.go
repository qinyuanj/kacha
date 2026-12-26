package feedbackservice

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/cookiejar"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"testing/synctest"
	"time"

	"github.com/qinyuanj/kacha/contracts"
)

// 测试替身与请求期望共用同一仓库标识；期望路径由它独立拼接，刻意不调用生产的
// issuesPath/apiURL，避免生产路径写错时测试同义反复地跟着通过。
const (
	testOwnerRepo   = "org/repo"
	testRepoAPIPath = "/api/v1/repos/" + testOwnerRepo
	testIssuesPath  = testRepoAPIPath + "/issues"
	testLabelsPath  = testRepoAPIPath + "/labels"
	testUserPath    = "/api/v1/user"
)

type issueFixture struct {
	Number      int            `json:"number"`
	State       string         `json:"state,omitempty"`
	PullRequest map[string]any `json:"pull_request,omitempty"`
	User        *giteaUser     `json:"user"`
}

// repeatedByteReader 以 O(1) 内存产出重复字节，供大响应流式用例构造正文与尾随空白。
type repeatedByteReader struct {
	value     byte
	remaining int64
}

func (r *repeatedByteReader) Read(p []byte) (int, error) {
	if r.remaining <= 0 {
		return 0, io.EOF
	}
	n := len(p)
	if int64(n) > r.remaining {
		n = int(r.remaining)
	}
	for i := 0; i < n; i++ {
		p[i] = r.value
	}
	r.remaining -= int64(n)
	return n, nil
}

// paddedJSON 把合法 JSON 前缀流式补空格到 total 字节，不分配整页大小的切片。
func paddedJSON(prefix []byte, total int64) io.Reader {
	return io.MultiReader(bytes.NewReader(prefix), &repeatedByteReader{value: ' ', remaining: total - int64(len(prefix))})
}

func TestContributorsAggregatesAnonymousAuthorsAndCaches(t *testing.T) {
	pageOne := []issueFixture{
		{Number: 20, State: "open", User: &giteaUser{Login: "alice-art", FullName: "   "}},
		{Number: 22, State: "open", User: &giteaUser{Login: "bob"}},
		{Number: 24, State: "closed", User: &giteaUser{Login: "artist", FullName: "叶潇彬-美术"}},
		{Number: 26, State: "open", User: &giteaUser{Login: "frank", FullName: "   "}},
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
	want := []string{"early", "小画师", "alice", "bob", "叶潇彬", "frank", "旧版用户"}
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
	// 单页响应上限为 32 MiB、跨页总读上限为 64 MiB 是实现选择，这里手写独立期望，不复用生产常量。
	const responseLimit = 32 << 20
	const totalLimit = 64 << 20
	const paddedName = "上限内画师"
	const recoveryName = "恢复正常画师"

	for _, tc := range []struct {
		name         string
		bodySize     int64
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
			recovered := fixture(recoveryName)
			var requests atomic.Int32
			client := &http.Client{Transport: feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
				var body io.Reader
				if requests.Add(1) == 1 {
					// 正常 JSON 数组后只跟合法尾随空白，流式补到目标字节数；不分配 32 MiB 整页切片。
					body = paddedJSON(prefix, tc.bodySize)
				} else {
					body = bytes.NewReader(recovered)
				}
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(body),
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

	t.Run("across-pages-over-total-limit-is-rejected", func(t *testing.T) {
		const rowsPerPage = 50
		budgetPage := func(page int) []byte {
			rows := make([]issueFixture, rowsPerPage)
			for i := range rows {
				rows[i] = issueFixture{Number: page*1000 + i, State: "open", User: &giteaUser{Login: fmt.Sprintf("budget-artist-%02d-%02d", page, i+1), FullName: fmt.Sprintf("预算第%02d页画师%02d", page, i+1)}}
			}
			body, err := json.Marshal(rows)
			if err != nil {
				t.Fatalf("marshal budget page %d: %v", page, err)
			}
			return body
		}
		thirdPage, err := json.Marshal([]issueFixture{{Number: 9001, State: "open", User: &giteaUser{Login: "third-page-artist", FullName: "第三页不应泄露"}}})
		if err != nil {
			t.Fatalf("marshal third page: %v", err)
		}
		recovered, err := json.Marshal([]issueFixture{{Number: 2, State: "open", User: &giteaUser{Login: "recovered-budget-artist", FullName: recoveryName}}})
		if err != nil {
			t.Fatalf("marshal recovery page: %v", err)
		}
		// 前两页各消耗约 32 MiB（各留 1 MiB 余量），第三页只剩 2 MiB 总预算可用。
		const pageBudgetUsed = responseLimit - 1<<20
		const remainingAfterFirstTwo = totalLimit - 2*pageBudgetUsed
		firstTwoPages := [][]byte{budgetPage(1), budgetPage(2)}
		var requests atomic.Int32
		client := &http.Client{Transport: feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			var body io.Reader
			requestNo := requests.Add(1)
			switch requestNo {
			case 1, 2:
				body = paddedJSON(firstTwoPages[requestNo-1], pageBudgetUsed)
			case 3:
				// 第三页合法 JSON 前缀本身很小，但尾随空白让实际读取达到剩余总预算 +1 字节。
				body = paddedJSON(thirdPage, remainingAfterFirstTwo+1)
			default:
				body = bytes.NewReader(recovered)
			}
			return &http.Response{
				StatusCode: http.StatusOK,
				Header:     http.Header{"Content-Type": []string{"application/json"}},
				Body:       io.NopCloser(body),
				Request:    req,
			}, nil
		})}
		svc := New(Config{GiteaBase: "http://gitea.test", OwnerRepo: testOwnerRepo, HTTPClient: client})

		got := svc.Contributors()
		if got == nil || len(got) != 0 {
			t.Fatalf("Contributors() when page 3 exceeds total %d-byte budget = %#v, want non-nil empty fallback without leaking earlier pages", totalLimit, got)
		}
		if requests.Load() != 3 {
			t.Fatalf("requests before total-budget rejection = %d, want 3 (two full pages plus rejected third page)", requests.Load())
		}
		next := svc.Contributors()
		if len(next) != 1 || next[0] != recoveryName {
			t.Fatalf("Contributors() after total-budget rejection = %#v, want [%q]", next, recoveryName)
		}
		if requests.Load() != 4 {
			t.Fatalf("requests after total-budget rejection and normal retry = %d, want 4 (rejected batch must not be cached)", requests.Load())
		}
	})
}

func TestContributorsAcceptsValidPageOverFourMiB(t *testing.T) {
	const (
		pageIssues = 50
		bodyBytes  = 104 << 10 // 每条约 100 KiB 合法正文，整页约 5.1 MiB，超过旧的 4 MiB 上限。
	)
	readers := make([]io.Reader, 0, pageIssues*3+1)
	readers = append(readers, strings.NewReader("["))
	want := make([]string, 0, pageIssues)
	for i := 1; i <= pageIssues; i++ {
		if i > 1 {
			readers = append(readers, strings.NewReader(","))
		}
		name := fmt.Sprintf("大页画师%02d", i)
		want = append(want, name)
		user, err := json.Marshal(&giteaUser{Login: fmt.Sprintf("big-page-artist-%02d", i), FullName: name})
		if err != nil {
			t.Fatalf("marshal large-page author %d: %v", i, err)
		}
		readers = append(readers,
			strings.NewReader(fmt.Sprintf(`{"number":%d,"state":"open","body":"`, i)),
			&repeatedByteReader{value: 'x', remaining: bodyBytes},
			strings.NewReader(`","user":`+string(user)+`}`),
		)
	}
	readers = append(readers, strings.NewReader("]"))
	page := io.MultiReader(readers...)

	var requests atomic.Int32
	var servedBytes atomic.Int64
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != testIssuesPath {
			http.NotFound(w, r)
			return
		}
		requests.Add(1)
		w.Header().Set("Content-Type", "application/json")
		if r.URL.Query().Get("page") != "1" {
			// 满页后客户端会自然探测下一页；空数组结束翻页，让请求数断言只观察缓存是否命中。
			_, _ = w.Write([]byte("[]"))
			return
		}
		written, _ := io.Copy(w, page)
		servedBytes.Store(written)
	}))
	defer gitea.Close()

	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: gitea.Client()})
	got := svc.Contributors()
	if strings.Join(got, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("Contributors() from valid large page = %#v, want all %d distinct authors %#v", got, pageIssues, want)
	}
	if servedBytes.Load() <= 4<<20 {
		t.Fatalf("large-page fixture served %d bytes, want a valid page over the old 4 MiB limit", servedBytes.Load())
	}
	if requests.Load() != 2 {
		t.Fatalf("requests for valid large page = %d, want page 1 plus terminating empty page 2", requests.Load())
	}
	again := svc.Contributors()
	if strings.Join(again, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("cached Contributors() from valid large page = %#v, want all %d authors", again, pageIssues)
	}
	if requests.Load() != 2 {
		t.Fatalf("requests after rereading cached valid large page = %d, want 2 (cache hit must not request again)", requests.Load())
	}
}

func TestContributorsFollowsLinkNextHintWithoutTrustingLinkURL(t *testing.T) {
	pageOne := make([]issueFixture, 20)
	for i := range pageOne {
		pageOne[i] = issueFixture{Number: i + 1, State: "open", User: &giteaUser{Login: fmt.Sprintf("linked-page1-%02d", i+1), FullName: fmt.Sprintf("短页第一页画师%02d", i+1)}}
	}
	pageTwo := make([]issueFixture, 5)
	for i := range pageTwo {
		pageTwo[i] = issueFixture{Number: 100 + i, State: "open", User: &giteaUser{Login: fmt.Sprintf("linked-page2-%02d", i+1), FullName: fmt.Sprintf("短页第二页画师%02d", i+1)}}
	}
	want := make([]string, 0, len(pageOne)+len(pageTwo))
	for _, row := range append(append([]issueFixture(nil), pageOne...), pageTwo...) {
		want = append(want, row.User.FullName)
	}

	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != testIssuesPath {
			http.NotFound(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Query().Get("page") {
		case "1":
			w.Header().Set("Link", `<http://user%40org@[::1]:3000/hijack%5B1%5D?a=1,2&k=%5Bv%5D#frag%5B2%5D>; rel="next", <http://evil.invalid/last>; rel="last"`)
			_ = json.NewEncoder(w).Encode(pageOne)
		case "2":
			w.Header().Set("Link", `<http://evil.invalid/trap?rel="next">; rel="prev", <http://evil.invalid/first>; rel="first"`)
			_ = json.NewEncoder(w).Encode(pageTwo)
		default:
			w.Header().Set("Link", `<http://evil.invalid/unexpected>; rel="next"`)
			_ = json.NewEncoder(w).Encode([]issueFixture{{Number: 999, State: "open", User: &giteaUser{Login: "unexpected-third-page", FullName: "不应请求的第三页画师"}}})
		}
	}))
	defer gitea.Close()

	type requestTarget struct {
		scheme string
		host   string
		path   string
		page   string
	}
	var mu sync.Mutex
	var requested []requestTarget
	client := gitea.Client()
	base := client.Transport
	client.Transport = feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		mu.Lock()
		requested = append(requested, requestTarget{scheme: req.URL.Scheme, host: req.URL.Host, path: req.URL.Path, page: req.URL.Query().Get("page")})
		mu.Unlock()
		return base.RoundTrip(req)
	})
	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: client})

	got := svc.Contributors()
	if len(got) != len(want) || strings.Join(got, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("Contributors() with Link next hints = %#v, want all %d authors %#v", got, len(want), want)
	}
	mu.Lock()
	observed := append([]requestTarget(nil), requested...)
	mu.Unlock()
	again := svc.Contributors()
	if len(again) != len(want) || strings.Join(again, "\x00") != strings.Join(want, "\x00") {
		t.Fatalf("cached Contributors() after Link next pagination = %#v, want %#v", again, want)
	}
	mu.Lock()
	observed = append([]requestTarget(nil), requested...)
	mu.Unlock()
	if len(observed) != 2 {
		t.Fatalf("requests with Link next hints + cache hit = %d (%+v), want exactly 2 pages", len(observed), observed)
	}
	wantHost := strings.TrimPrefix(gitea.URL, "http://")
	for i, req := range observed {
		if req.scheme != "http" || req.host != wantHost || req.path != testIssuesPath {
			t.Fatalf("request %d went to %s://%s%s, want fixed test host http://%s%s", i+1, req.scheme, req.host, req.path, wantHost, testIssuesPath)
		}
		if req.page != strconv.Itoa(i+1) {
			t.Fatalf("request %d asked page %q, want %q", i+1, req.page, strconv.Itoa(i+1))
		}
	}
}

func TestContributorsRejectsRedirectWithoutFollowingTarget(t *testing.T) {
	var issuesHits, redirectHits atomic.Int32
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case testIssuesPath:
			if issuesHits.Add(1) == 1 {
				w.Header().Set("Location", "/redirect-target")
				w.WriteHeader(http.StatusFound)
				return
			}
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode([]issueFixture{{Number: 2, State: "open", User: &giteaUser{Login: "direct-artist", FullName: "直连恢复画师"}}})
		case "/redirect-target":
			redirectHits.Add(1)
			w.Header().Set("Content-Type", "application/json")
			// 若误跟随 302，这里返回的合法名单会直接通过解码并泄露。
			_ = json.NewEncoder(w).Encode([]issueFixture{{Number: 1, State: "open", User: &giteaUser{Login: "redirect-artist", FullName: "重定向泄露画师"}}})
		default:
			http.NotFound(w, r)
		}
	}))
	defer gitea.Close()

	client := gitea.Client()
	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: client})

	got := svc.Contributors()
	if got == nil || len(got) != 0 {
		t.Fatalf("Contributors() on 302 redirect = %#v, want non-nil empty fallback", got)
	}
	if redirectHits.Load() != 0 {
		t.Fatalf("redirect target hits = %d, want 0 (anonymous pagination must not follow 3xx)", redirectHits.Load())
	}
	if client.CheckRedirect != nil {
		t.Fatal("shared HTTPClient.CheckRedirect was mutated; want value copy without altering caller client")
	}
	if issuesHits.Load() != 1 {
		t.Fatalf("issues requests after 302 = %d, want 1", issuesHits.Load())
	}

	recovered := svc.Contributors()
	if len(recovered) != 1 || recovered[0] != "直连恢复画师" {
		t.Fatalf("Contributors() after 302 recovery = %#v, want [%q]", recovered, "直连恢复画师")
	}
	if issuesHits.Load() != 2 || redirectHits.Load() != 0 {
		t.Fatalf("requests after recovery: issues=%d redirect=%d, want 2 and 0 (3xx must not be cached)", issuesHits.Load(), redirectHits.Load())
	}
}

func TestContributorsFullPageWithUnrelatedLinkStillProbesNextPage(t *testing.T) {
	pageOne := make([]issueFixture, 50)
	for i := range pageOne {
		pageOne[i] = issueFixture{Number: i + 1, State: "open", User: &giteaUser{Login: fmt.Sprintf("full-link-p1-%02d", i+1), FullName: fmt.Sprintf("满页无关头第一页%02d", i+1)}}
	}
	pageTwo := []issueFixture{
		{Number: 101, State: "open", User: &giteaUser{Login: "full-link-p2-01", FullName: "满页无关头第二页01"}},
		{Number: 102, State: "open", User: &giteaUser{Login: "full-link-p2-02", FullName: "满页无关头第二页02"}},
	}
	var requests atomic.Int32
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != testIssuesPath {
			http.NotFound(w, r)
			return
		}
		requests.Add(1)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Query().Get("page") {
		case "1":
			w.Header().Set("Link", `<http://evil.invalid/canonical>; rel="canonical", <http://evil.invalid/first>; rel="first"`)
			_ = json.NewEncoder(w).Encode(pageOne)
		case "2":
			_ = json.NewEncoder(w).Encode(pageTwo)
		default:
			_, _ = w.Write([]byte(`[]`))
		}
	}))
	defer gitea.Close()

	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: gitea.Client()})
	got := svc.Contributors()
	if len(got) != 52 {
		t.Fatalf("Contributors() for full page with unrelated Link = %d names, want 52 across both pages", len(got))
	}
	if got[0] != "满页无关头第一页01" || got[51] != "满页无关头第二页02" {
		t.Fatalf("Contributors() first=%q last=%q, want page 1..2 complete", got[0], got[51])
	}
	if requests.Load() != 2 {
		t.Fatalf("requests = %d, want 2 (unrelated Link on full page must still probe next page)", requests.Load())
	}
}

func TestParseLinkHasNext(t *testing.T) {
	cases := []struct {
		name   string
		values []string
		want   bool
	}{
		{name: "standard-next", values: []string{`<http://evil.invalid/p?a=1,2>; rel="next", <http://evil.invalid/last>; rel="last"`}, want: true},
		{name: "case-insensitive-multi-token-sp", values: []string{`<http://evil.invalid/p>; REL="start NEXT"`}, want: true},
		{name: "multi-sp-rel-allowed", values: []string{`<http://evil.invalid/p>; rel="start   next"`}, want: true},
		{name: "tab-in-rel-rejected", values: []string{`<http://evil.invalid/p>; REL="start	NEXT"`}, want: false},
		{name: "leading-space-in-rel-rejected", values: []string{`<http://evil.invalid/p>; rel=" next"`}, want: false},
		{name: "trailing-space-in-rel-rejected", values: []string{`<http://evil.invalid/p>; rel="next "`}, want: false},
		{name: "unquoted-next", values: []string{`<http://evil.invalid/p>; Rel=Next`}, want: true},
		{name: "quoted-pair-unescape", values: []string{`<http://evil.invalid/p>; rel="ne\xt"`}, want: true},
		{name: "quoted-pair-multi-token", values: []string{`<http://evil.invalid/p>; rel="prev \n\e\x\t"`}, want: true},
		{name: "escaped-quotes-and-delims-before-next", values: []string{`<http://evil.invalid/p>; title="a,b;\"c\"\\"; rel="next"`}, want: true},
		{name: "fake-rel-inside-quoted-title", values: []string{`<http://evil.invalid/p>; title="a\"b; rel=next"; rel="prev"`}, want: false},
		{name: "duplicate-rel-first-prev-wins", values: []string{`<http://evil.invalid/p>; rel="prev"; rel="next"`}, want: false},
		{name: "duplicate-rel-first-empty-wins", values: []string{`<http://evil.invalid/p>; rel=""; rel="next"`}, want: false},
		{name: "duplicate-rel-first-next-wins", values: []string{`<http://evil.invalid/p>; rel="next"; rel="prev"`}, want: true},
		{name: "fake-next-inside-url", values: []string{`<http://evil.invalid/trap?rel="next">; rel="prev"`}, want: false},
		{name: "canonical-only", values: []string{`<http://evil.invalid/canonical>; rel="canonical"`}, want: false},
		{name: "nested-angle-brackets-linear-no-next", values: []string{strings.Repeat("<", 10000) + `>; rel="next"`}, want: false},
		{name: "malformed-header-does-not-block-next-header", values: []string{`<<http://bad>; rel="next"`, `<http://unclosed; rel="next"`, `<http://bad>; title="unclosed`, `<http://ok>; rel="next"`}, want: true},
		{name: "malformed-trailing-after-angle", values: []string{`<http://evil.invalid/p> garbage; rel="next"`}, want: false},
		{name: "malformed-unquoted-multi-token", values: []string{`<http://evil.invalid/p>; rel=prev next`}, want: false},
		{name: "malformed-split-quotes", values: []string{`<http://evil.invalid/p>; rel="prev" "next"`}, want: false},
		{name: "valueless-extension-param-allowed", values: []string{`<http://evil.invalid/p>; crossorigin; rel="next"`}, want: true},
		{name: "bare-rel-invalid", values: []string{`<http://evil.invalid/p>; rel`}, want: false},
		{name: "bare-rel-before-valid-next-invalid", values: []string{`<http://evil.invalid/p>; rel; rel="next"`}, want: false},
		{name: "bare-rel-after-valid-next-allowed", values: []string{`<http://evil.invalid/p>; rel="next"; rel`}, want: true},
		{name: "bare-rel-after-unquoted-next-allowed", values: []string{`<http://evil.invalid/p>; rel=next; rel`}, want: true},
		{name: "bare-rel-after-valid-prev-keeps-prev", values: []string{`<http://evil.invalid/p>; rel="prev"; rel`}, want: false},
		{name: "empty-rel-value-before-next-invalid", values: []string{`<http://evil.invalid/p>; rel=; rel="next"`}, want: false},
		{name: "empty-rel-value-after-next-invalid", values: []string{`<http://evil.invalid/p>; rel="next"; rel=`}, want: false},
		{name: "quoted-trailing-junk-before-next-invalid", values: []string{`<http://evil.invalid/p>; title="a"junk; rel="next"`}, want: false},
		{name: "quoted-trailing-junk-after-next-invalid", values: []string{`<http://evil.invalid/p>; rel="next"; title="a"junk`}, want: false},
		{name: "duplicate-rel-second-malformed-invalid", values: []string{`<http://evil.invalid/p>; rel="next"; rel="bad"junk`}, want: false},
		{name: "illegal-token-param-name", values: []string{`<http://evil.invalid/p>; bad name=1; rel="next"`}, want: false},
		{name: "illegal-token-param-value", values: []string{`<http://evil.invalid/p>; title=a/b; rel="next"`}, want: false},
		{name: "illegal-token-rel-value", values: []string{`<http://evil.invalid/p>; rel=next/extra`}, want: false},
		{name: "empty-param-between-semicolons", values: []string{`<http://evil.invalid/p>; ; rel="next"`}, want: false},
		{name: "dangling-semicolon-after-next", values: []string{`<http://evil.invalid/p>; rel="next";`}, want: false},
		{name: "control-char-in-quoted-string", values: []string{"<http://evil.invalid/p>; title=\"a\nb\"; rel=\"next\""}, want: false},
		{name: "bad-next-entry-with-good-prev-entry-same-header", values: []string{`<http://evil.invalid/bad>; rel="next"; title="a"junk, <http://evil.invalid/other>; rel="prev"`}, want: false},
		{name: "bad-entry-followed-by-good-next-same-header", values: []string{`<http://evil.invalid/bad>; title="a"junk, <http://evil.invalid/ok>; rel="next"`}, want: true},
		{name: "bare-rel-bad-entry-followed-by-good-next-same-header", values: []string{`<http://evil.invalid/bad>; rel; rel="next", <http://evil.invalid/ok>; rel="next"`}, want: true},
		{name: "bad-next-entry-followed-by-good-next-separate-header", values: []string{`<http://evil.invalid/bad>; rel="next"; title="a"junk`, `<http://evil.invalid/ok>; rel="next"`}, want: true},
		{name: "invalid-uri-with-spaces", values: []string{`<not a URI>; rel=next`}, want: false},
		{name: "empty-uri-target-allowed-with-valid-rel", values: []string{`<>; rel=next`}, want: true},
		{name: "empty-uri-target-with-prev-rel", values: []string{`<>; rel="prev"`}, want: false},
		{name: "empty-uri-target-with-empty-rel", values: []string{`<>; rel=""`}, want: false},
		{name: "invalid-percent-encoding-in-uri", values: []string{`<http://evil.invalid/%zz>; rel="next"`}, want: false},
		{name: "truncated-percent-encoding-in-uri", values: []string{`<http://evil.invalid/%2>; rel="next"`}, want: false},
		{name: "invalid-ipv6-host-in-uri", values: []string{`<http://[::1/p>; rel="next"`}, want: false},
		{name: "invalid-ipv6-literal-content-rejected", values: []string{`<http://[not-ip]/p>; rel="next"`}, want: false},
		{name: "ipv4-inside-brackets-rejected", values: []string{`<http://[127.0.0.1]/p>; rel="next"`}, want: false},
		{name: "invalid-brackets-in-uri-path", values: []string{`<http://evil.invalid/a[b]>; rel="next"`}, want: false},
		{name: "invalid-brackets-in-uri-query", values: []string{`<http://evil.invalid/?a[0]=1>; rel="next"`}, want: false},
		{name: "invalid-brackets-in-uri-fragment", values: []string{`<http://evil.invalid/#sec[1]>; rel="next"`}, want: false},
		{name: "invalid-brackets-in-opaque-uri", values: []string{`<urn:foo:bar[1]>; rel="next"`}, want: false},
		{name: "invalid-brackets-in-userinfo", values: []string{`<http://user[1]@evil.invalid/p>; rel="next"`}, want: false},
		{name: "extra-raw-at-in-authority-rejected", values: []string{`<http://a@b@evil.invalid/p>; rel="next"`}, want: false},
		{name: "valid-percent-encoded-brackets-path-query-fragment", values: []string{`</api/a%5Bb%5D?k=%5B1%5D#sec%5B2%5D>; rel="next"`}, want: true},
		{name: "valid-percent-encoded-at-in-userinfo", values: []string{`<http://user%40domain@evil.invalid/p>; rel="next"`}, want: true},
		{name: "valid-percent-encoded-at-with-ipv6", values: []string{`<http://user%40domain@[::1]:3000/a%5Bb%5D#sec%5B1%5D>; rel="next"`}, want: true},
		{name: "valid-relative-uri-gitea", values: []string{`</api/v1/repos/org/repo/issues?page=2&limit=50>; rel="next"`}, want: true},
		{name: "valid-query-relative-uri", values: []string{`<?page=2>; rel=next`}, want: true},
		{name: "valid-ipv6-uri", values: []string{`<http://[::1]:3000/api/v1/repos/org/repo/issues?page=2>; rel="next"`}, want: true},
		{name: "valid-ipv6-embedded-ipv4", values: []string{`<http://[2001:db8::192.0.2.1]:443/p>; rel="next"`}, want: true},
		{name: "ipv6-zone-id-rejected-by-rfc3986", values: []string{`<http://[fe80::1%25eth0]/p>; rel="next"`}, want: false},
		{name: "ipv6-non-digit-port-rejected", values: []string{`<http://[::1]:abc/p>; rel="next"`}, want: false},
		{name: "ipv6-trailing-junk-after-bracket-rejected", values: []string{`<http://[::1]extra/p>; rel="next"`}, want: false},
		{name: "valid-percent-encoded-reg-name", values: []string{`<http://%65xample.invalid/p>; rel="next"`}, want: true},
		{name: "valid-percent-encoded-reg-name-relative-ref", values: []string{`<//%65xample.invalid:8080/p>; rel="next"`}, want: true},
		{name: "valid-percent-encoded-reg-name-with-userinfo", values: []string{`<http://user%40org@%65xample.invalid:3000/a%5Bb%5D?k=1#f>; rel="next"`}, want: true},
		{name: "percent-encoded-reg-name-bad-port-rejected", values: []string{`<http://%65xample.invalid:bad/p>; rel="next"`}, want: false},
		{name: "valid-percent-encoded-reg-name-in-extension-rel", values: []string{`<http://example.invalid/p>; rel="http://%65xample.invalid/rel next"`}, want: true},
		{name: "valid-ipvfuture-lowercase-v", values: []string{`<http://[v1.foo]/p>; rel="next"`}, want: true},
		{name: "valid-ipvfuture-uppercase-v-with-subdelims-colon", values: []string{`<http://[V1aF.foo:bar_1~!$&=+;,]/p>; rel="next"`}, want: true},
		{name: "valid-ipvfuture-with-userinfo-and-port", values: []string{`<http://user%40org@[v1.foo]:8080/p?a=1#b>; rel="next"`}, want: true},
		{name: "valid-ipvfuture-in-extension-rel", values: []string{`<http://example.invalid/p>; rel="http://[v1.foo]/rel next"`}, want: true},
		{name: "ipvfuture-missing-hex-rejected", values: []string{`<http://[v.foo]/p>; rel="next"`}, want: false},
		{name: "ipvfuture-non-hex-version-rejected", values: []string{`<http://[vG.foo]/p>; rel="next"`}, want: false},
		{name: "ipvfuture-missing-suffix-rejected", values: []string{`<http://[v1.]/p>; rel="next"`}, want: false},
		{name: "ipvfuture-percent-encoding-rejected", values: []string{`<http://[v1.foo%20]/p>; rel="next"`}, want: false},
		{name: "ipvfuture-trailing-junk-rejected", values: []string{`<http://[v1.foo]junk/p>; rel="next"`}, want: false},
		{name: "non-ascii-host-rejected-rfc3986-ascii-only", values: []string{`<http://例え.invalid/p>; rel="next"`}, want: false},
		{name: "non-ascii-path-rejected-rfc3986-ascii-only", values: []string{`<http://example.invalid/路径>; rel="next"`}, want: false},
		{name: "comma-in-rel-token-rejected", values: []string{`<http://evil.invalid/p>; rel="prev,other next"`}, want: false},
		{name: "digit-leading-rel-token-rejected", values: []string{`<http://evil.invalid/p>; rel="1bad next"`}, want: false},
		{name: "hyphen-leading-rel-token-rejected", values: []string{`<http://evil.invalid/p>; rel="-bad next"`}, want: false},
		{name: "underscore-rel-token-rejected", values: []string{`<http://evil.invalid/p>; rel="bad_rel next"`}, want: false},
		{name: "valid-reg-rel-with-dot-and-hyphen", values: []string{`<http://evil.invalid/p>; rel="hub-v1.2 next"`}, want: true},
		{name: "valid-extension-uri-rel-with-next", values: []string{`<http://evil.invalid/p>; rel="https://example.com/rels/custom next"`}, want: true},
		{name: "extension-uri-rel-alone-is-not-next", values: []string{`<http://evil.invalid/p>; rel="https://example.com/rels/next"`}, want: false},
		{name: "relative-uri-not-valid-extension-rel", values: []string{`<http://evil.invalid/p>; rel="/relative/ext next"`}, want: false},
		{name: "malformed-extension-uri-rel-rejected", values: []string{`<http://evil.invalid/p>; rel="http://[::1 next"`}, want: false},
		{name: "invalid-uri-entry-followed-by-valid-relative-next", values: []string{`<not a URI>; rel=next, </api/v1/repos/org/repo/issues?page=2>; rel="next"`}, want: true},
		{name: "invalid-rel-entry-followed-by-valid-next", values: []string{`<http://evil.invalid/p>; rel="prev,other next", <http://evil.invalid/p2>; rel="next"`}, want: true},
		{name: "anchor-before-rel-ignored", values: []string{`<http://evil.invalid/p>; anchor="#other"; rel="next"`}, want: false},
		{name: "anchor-after-rel-ignored", values: []string{`<http://evil.invalid/p>; rel="next"; anchor="/other"`}, want: false},
		{name: "anchor-case-insensitive-ignored", values: []string{`<http://evil.invalid/p>; rel="next"; ANCHOR=""`}, want: false},
		{name: "anchor-valueless-ignored", values: []string{`<http://evil.invalid/p>; Anchor; rel="next"`}, want: false},
		{name: "anchor-entry-ignored-same-header-unanchored-next-still-matches", values: []string{`<http://evil.invalid/anchored>; anchor="/ctx,1"; rel="next", <http://evil.invalid/ok>; rel="next"`}, want: true},
		{name: "anchor-entry-ignored-same-header-prev-stays-false", values: []string{`<http://evil.invalid/prev>; rel="prev", <http://evil.invalid/anchored>; rel="next"; anchor="#other"`}, want: false},
		{name: "anchor-entry-ignored-separate-header-unanchored-next-still-matches", values: []string{`<http://evil.invalid/anchored>; rel="next"; anchor="#other"`, `<http://evil.invalid/ok>; rel="next"`}, want: true},
		{name: "anchor-text-inside-other-quoted-param-not-treated-as-anchor", values: []string{`<http://evil.invalid/p>; title="anchor=#other"; rel="next"`}, want: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := parseLinkHasNext(tc.values); got != tc.want {
				t.Fatalf("parseLinkHasNext(%q) = %v, want %v", tc.values, got, tc.want)
			}
		})
	}
}

func streamIssuesJSON(count int, suffix string) io.Reader {
	readers := make([]io.Reader, 0, count+3)
	readers = append(readers, strings.NewReader("["))
	for i := 1; i <= count; i++ {
		prefix := ""
		if i > 1 {
			prefix = ","
		}
		readers = append(readers, strings.NewReader(fmt.Sprintf(`%s{"number":%d,"state":"open","user":{"login":"u%d","full_name":"画师%d"}}`, prefix, i, i, i)))
	}
	readers = append(readers, strings.NewReader(suffix))
	return io.MultiReader(readers...)
}

// TestContributorsIgnoresAnchoredLinkNextOnShortPageAndCaches keeps one HTTP
// wiring representative proving an explicit anchor Link entry on a short page
// does not paginate while still caching the valid first page; the full Link
// lexical and anchor matrix lives in TestParseLinkHasNext.
func TestContributorsIgnoresAnchoredLinkNextOnShortPageAndCaches(t *testing.T) {
	const anchoredLink = `<http://evil.invalid/next>; rel="next"; anchor="#other"`
	var requests atomic.Int32
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != testIssuesPath {
			http.NotFound(w, r)
			return
		}
		requests.Add(1)
		w.Header().Set("Content-Type", "application/json")
		switch r.URL.Query().Get("page") {
		case "1":
			w.Header().Set("Link", anchoredLink)
			_ = json.NewEncoder(w).Encode([]issueFixture{{Number: 1, State: "open", User: &giteaUser{Login: "p1", FullName: "首月画师"}}})
		default:
			_ = json.NewEncoder(w).Encode([]issueFixture{{Number: 2, State: "open", User: &giteaUser{Login: "p2", FullName: "不应续页画师"}}})
		}
	}))
	defer gitea.Close()
	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: gitea.Client()})
	got := svc.Contributors()
	if len(got) != 1 || got[0] != "首月画师" {
		t.Fatalf("Contributors() with anchored Link %q = %#v, want only page 1", anchoredLink, got)
	}
	if requests.Load() != 1 {
		t.Fatalf("requests with anchored Link %q = %d, want 1 (must not paginate)", anchoredLink, requests.Load())
	}
	again := svc.Contributors()
	if len(again) != 1 || again[0] != "首月画师" {
		t.Fatalf("cached Contributors() after anchored Link %q = %#v, want only page 1", anchoredLink, again)
	}
	if requests.Load() != 1 {
		t.Fatalf("requests after cache hit = %d, want 1 (page 1 must remain cached)", requests.Load())
	}
}

func TestCleanContributorNameMatchesSharedContract(t *testing.T) {
	if len(contracts.ContributorThanks.Cases) == 0 {
		t.Fatal("shared contributor-thanks contract has no parity cases")
	}
	for _, tc := range contracts.ContributorThanks.Cases {
		t.Run(tc.Name, func(t *testing.T) {
			if got := cleanContributorName(tc.Raw); got != tc.Want {
				t.Fatalf("cleanContributorName(%q) = %q, want %q", tc.Raw, got, tc.Want)
			}
		})
	}
}

func TestContributorsDedupMatchesSharedContract(t *testing.T) {
	if len(contracts.ContributorThanks.DedupCases) == 0 {
		t.Fatal("shared contributor-thanks contract has no dedup cases")
	}
	for _, tc := range contracts.ContributorThanks.DedupCases {
		t.Run(tc.Name, func(t *testing.T) {
			issues := make([]contributorIssue, 0, len(tc.Inputs))
			for i, raw := range tc.Inputs {
				issues = append(issues, contributorIssue{
					Number: i + 1,
					User:   &giteaUser{Login: fmt.Sprintf("u%d", i+1), FullName: raw},
				})
			}
			got := contributorsFromIssues(issues)
			if strings.Join(got, "\x00") != strings.Join(tc.Want, "\x00") {
				t.Fatalf("contributorsFromIssues(%q) = %#v, want %#v", tc.Inputs, got, tc.Want)
			}
		})
	}
}

func TestDecodeContributorPageRespectsRowBudgetAndRejectsNullElements(t *testing.T) {
	for _, tc := range []struct {
		name   string
		budget int
	}{
		{name: "initial-cap-below-page-size", budget: 5},
		{name: "growth-cap-across-page-size", budget: 75},
	} {
		t.Run("caps-retained-rows-"+tc.name, func(t *testing.T) {
			const total = 2000
			rows, totalRows, readBytes, ok := decodeContributorPage(context.Background(), streamIssuesJSON(total, "]"), 32<<20, tc.budget)
			if !ok {
				t.Fatal("decodeContributorPage() = !ok, want ok for valid stream exceeding row budget")
			}
			if totalRows != total {
				t.Fatalf("totalRows = %d, want %d", totalRows, total)
			}
			if len(rows) != tc.budget || cap(rows) > tc.budget {
				t.Fatalf("retained rows len=%d cap=%d, want len=%d and cap<=%d (must not exceed row budget across growth)", len(rows), cap(rows), tc.budget, tc.budget)
			}
			if rows[0].Number != 1 || rows[tc.budget-1].Number != tc.budget {
				t.Fatalf("retained numbers = %d..%d, want 1..%d", rows[0].Number, rows[tc.budget-1].Number, tc.budget)
			}
			if readBytes <= 0 {
				t.Fatalf("readBytes = %d, want > 0", readBytes)
			}
		})
	}

	t.Run("rejects-invalid-type-past-row-budget", func(t *testing.T) {
		_, _, _, ok := decodeContributorPage(context.Background(), streamIssuesJSON(5, `,{"number":"bad"}]`), 32<<20, 5)
		if ok {
			t.Fatal("decodeContributorPage() accepted invalid element past row budget, want rejection")
		}
	})

	t.Run("rejects-null-element-past-row-budget", func(t *testing.T) {
		_, _, _, ok := decodeContributorPage(context.Background(), streamIssuesJSON(5, `,null]`), 32<<20, 5)
		if ok {
			t.Fatal("decodeContributorPage() accepted null element past row budget, want rejection")
		}
	})
}

type stepReader struct {
	steps []func() ([]byte, error)
	index int
	buf   []byte
}

func (r *stepReader) Read(p []byte) (int, error) {
	for len(r.buf) == 0 {
		if r.index >= len(r.steps) {
			return 0, io.EOF
		}
		chunk, err := r.steps[r.index]()
		r.index++
		if len(chunk) > 0 {
			r.buf = chunk
			if err != nil {
				n := copy(p, r.buf)
				r.buf = r.buf[n:]
				return n, err
			}
			break
		}
		if err != nil {
			return 0, err
		}
	}
	n := copy(p, r.buf)
	r.buf = r.buf[n:]
	return n, nil
}

type closeHookReadCloser struct {
	io.Reader
	onClose func()
}

func (c *closeHookReadCloser) Close() error {
	if c.onClose != nil {
		c.onClose()
	}
	return nil
}

func TestContributorsOmitsClientJarCookiesAndURLUserinfo(t *testing.T) {
	jar, err := cookiejar.New(nil)
	if err != nil {
		t.Fatalf("cookiejar.New(): %v", err)
	}
	const (
		testHost       = "gitea.example.invalid"
		userinfoBase   = "http://sentinel-user:sentinel-pass@" + testHost
		cleanBase      = "http://" + testHost
		sentinelCookie = "session_id=sentinel-cookie-value"
		sentinelToken  = "sentinel-oauth-token"
	)
	seedURL, err := url.Parse(cleanBase + "/")
	if err != nil {
		t.Fatalf("url.Parse(%q): %v", cleanBase, err)
	}
	jar.SetCookies(seedURL, []*http.Cookie{{Name: "session_id", Value: "sentinel-cookie-value", Path: "/"}})

	type observedReq struct {
		auth    string
		cookie  string
		hasUser bool
		host    string
	}
	var mu sync.Mutex
	var anonReqs, sendIssueReqs []observedReq
	client := &http.Client{
		Jar:     jar,
		Timeout: 3 * time.Second,
		Transport: feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
			rec := observedReq{
				auth:    req.Header.Get("Authorization"),
				cookie:  req.Header.Get("Cookie"),
				hasUser: req.URL.User != nil,
				host:    req.URL.Host,
			}
			switch {
			case req.Method == http.MethodGet && req.URL.Path == testIssuesPath:
				mu.Lock()
				anonReqs = append(anonReqs, rec)
				mu.Unlock()
				return &http.Response{
					StatusCode: http.StatusOK,
					Header: http.Header{
						"Content-Type": []string{"application/json"},
						"Set-Cookie":   []string{"anon_leak=should-not-persist; Path=/"},
					},
					Body:    io.NopCloser(strings.NewReader(`[{"number":1,"state":"open","user":{"login":"anon-artist","full_name":"匿名隔离画师"}}]`)),
					Request: req,
				}, nil
			case req.Method == http.MethodGet && req.URL.Path == testUserPath:
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`{"id":7,"login":"artist","full_name":"小画师"}`)),
					Request:    req,
				}, nil
			case req.Method == http.MethodGet && req.URL.Path == testLabelsPath:
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`[]`)),
					Request:    req,
				}, nil
			case req.Method == http.MethodPost && req.URL.Path == testIssuesPath:
				mu.Lock()
				sendIssueReqs = append(sendIssueReqs, rec)
				mu.Unlock()
				return &http.Response{
					StatusCode: http.StatusCreated,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`{"number":9,"html_url":"http://gitea.example.invalid/issues/9"}`)),
					Request:    req,
				}, nil
			default:
				return &http.Response{StatusCode: http.StatusNotFound, Body: io.NopCloser(strings.NewReader("")), Request: req}, nil
			}
		}),
	}

	svc := New(Config{
		GiteaBase:  userinfoBase,
		OwnerRepo:  testOwnerRepo,
		Auth:       &stubAuth{token: sentinelToken},
		HTTPClient: client,
	})

	got := svc.Contributors()
	if len(got) != 1 || got[0] != "匿名隔离画师" {
		t.Fatalf("Contributors() = %#v, want [%q]", got, "匿名隔离画师")
	}
	mu.Lock()
	gotAnon := append([]observedReq(nil), anonReqs...)
	mu.Unlock()
	if len(gotAnon) != 1 {
		t.Fatalf("anonymous issues requests = %d, want 1", len(gotAnon))
	}
	if gotAnon[0].cookie != "" {
		t.Fatalf("anonymous request carried Cookie %q, want empty (client.Jar must be cleared on clone)", gotAnon[0].cookie)
	}
	if gotAnon[0].auth != "" {
		t.Fatalf("anonymous request carried Authorization %q, want empty (req.URL.User must be cleared)", gotAnon[0].auth)
	}
	if gotAnon[0].hasUser {
		t.Fatal("anonymous request kept URL userinfo, want req.URL.User == nil")
	}
	if gotAnon[0].host != testHost {
		t.Fatalf("anonymous request host = %q, want %q", gotAnon[0].host, testHost)
	}
	if client.Jar != jar {
		t.Fatal("shared HTTPClient.Jar was mutated; want caller Jar preserved")
	}
	if svc.cfg.GiteaBase != userinfoBase {
		t.Fatalf("Service cfg.GiteaBase was mutated to %q, want %q preserved", svc.cfg.GiteaBase, userinfoBase)
	}

	// 通过同一共享 client 执行正常建单，证明原 Jar 仍生效、匿名 Set-Cookie 未回写原 Jar 且授权头保持不变。
	if out := svc.Send(Spec{Category: "bug", Body: "验证共享 client 仍保留原 Jar 与鉴权"}); !out.OK {
		t.Fatalf("Send() = %+v, want OK", out)
	}
	mu.Lock()
	gotSend := append([]observedReq(nil), sendIssueReqs...)
	mu.Unlock()
	if len(gotSend) != 1 {
		t.Fatalf("Send() issue POST requests = %d, want 1", len(gotSend))
	}
	if gotSend[0].cookie != sentinelCookie {
		t.Fatalf("Send() Cookie = %q, want original shared Jar cookie %q only", gotSend[0].cookie, sentinelCookie)
	}
	if gotSend[0].auth != "token "+sentinelToken {
		t.Fatalf("Send() Authorization = %q, want token auth preserved", gotSend[0].auth)
	}
}

func TestContributorsEnforcesDeadlineDuringDecodeAndBeforeCaching(t *testing.T) {
	// 5 秒总期限独立手写，覆盖入口锁、流式解码、跟随者等待与缓存提交锁等全部边界。
	const wantTotalTimeout = 5 * time.Second

	t.Run("expires-mid-stream-decode", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			var requests atomic.Int32
			var readAfterTimeout atomic.Bool
			client := &http.Client{Transport: feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
				var body io.Reader
				if requests.Add(1) == 1 {
					body = &stepReader{steps: []func() ([]byte, error){
						func() ([]byte, error) {
							return []byte(`[{"number":1,"state":"open","user":{"login":"before","full_name":"超时前不应泄露"}}`), nil
						},
						func() ([]byte, error) {
							time.Sleep(wantTotalTimeout + time.Millisecond)
							return []byte(`,{"number":2,"state":"open","user":{"login":"after","full_name":"超时后不应泄露"}}`), nil
						},
						func() ([]byte, error) {
							readAfterTimeout.Store(true)
							return []byte(`]`), nil
						},
					}}
				} else {
					body = strings.NewReader(`[{"number":9,"state":"open","user":{"login":"ok","full_name":"超时恢复画师"}}]`)
				}
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(body),
					Request:    req,
				}, nil
			})}
			svc := New(Config{GiteaBase: "http://gitea.test", OwnerRepo: testOwnerRepo, HTTPClient: client})

			got := svc.Contributors()
			if got == nil || len(got) != 0 {
				t.Fatalf("Contributors() after mid-stream deadline expired = %#v, want non-nil empty slice", got)
			}
			// 让步骤 2 的 5s+1ms 睡眠结束并回到 ctxReader，证实解码器在截止后中断且不会继续读第 3 块。
			time.Sleep(2 * time.Millisecond)
			synctest.Wait()
			if readAfterTimeout.Load() {
				t.Fatal("decoder continued reading subsequent stream chunk after deadline expired")
			}
			if requests.Load() != 1 {
				t.Fatalf("requests after expired fetch = %d, want 1", requests.Load())
			}

			recovered := svc.Contributors()
			if len(recovered) != 1 || recovered[0] != "超时恢复画师" {
				t.Fatalf("Contributors() on retry after mid-stream timeout = %#v, want [%q]", recovered, "超时恢复画师")
			}
			if requests.Load() != 2 {
				t.Fatalf("requests after mid-stream timeout and retry = %d, want 2 (timed-out result must not be cached)", requests.Load())
			}
		})
	})

	t.Run("expires-while-blocked-on-entry-lock", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			var requests atomic.Int32
			var observedDeadline time.Time
			client := &http.Client{Transport: feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
				requests.Add(1)
				observedDeadline, _ = req.Context().Deadline()
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`[{"number":9,"state":"open","user":{"login":"ok","full_name":"入口恢复画师"}}]`)),
					Request:    req,
				}, nil
			})}
			svc := New(Config{GiteaBase: "http://gitea.test", OwnerRepo: testOwnerRepo, HTTPClient: client})
			lockHeld := false
			lockCache := func() { svc.contributors.lock.lock(); lockHeld = true }
			unlockCache := func() {
				if lockHeld {
					lockHeld = false
					svc.contributors.lock.unlock()
				}
			}
			defer unlockCache()

			lockCache()
			started := time.Now()
			resultCh := make(chan []string, 1)
			go func() { resultCh <- svc.Contributors() }()

			// 保持入口缓存锁占用，调用方必须在 5 秒截止时直接返回空切片而不是继续卡住。
			got := <-resultCh
			if elapsed := time.Since(started); elapsed != wantTotalTimeout {
				t.Fatalf("Contributors() entry-lock wait elapsed %v, want %v", elapsed, wantTotalTimeout)
			}
			if got == nil || len(got) != 0 {
				t.Fatalf("Contributors() while entry lock held = %#v, want non-nil empty slice", got)
			}
			if requests.Load() != 0 {
				t.Fatalf("requests while entry lock held = %d, want 0", requests.Load())
			}
			unlockCache()

			// 放锁后若新调用入口等锁 2 秒，总期限仍从入口计时（下游请求截止等于入口 + 5 秒，而非放锁 + 5 秒）。
			lockCache()
			recoveryStart := time.Now()
			recoveredCh := make(chan []string, 1)
			go func() { recoveredCh <- svc.Contributors() }()
			synctest.Wait()
			time.Sleep(2 * time.Second)
			unlockCache()
			recovered := <-recoveredCh
			if len(recovered) != 1 || recovered[0] != "入口恢复画师" {
				t.Fatalf("Contributors() after releasing entry lock = %#v, want [%q]", recovered, "入口恢复画师")
			}
			if wantDeadline := recoveryStart.Add(wantTotalTimeout); !observedDeadline.Equal(wantDeadline) {
				t.Fatalf("request deadline after 2s entry-lock wait = %v, want entry+5s %v", observedDeadline, wantDeadline)
			}
			if requests.Load() != 1 {
				t.Fatalf("requests after entry-lock recovery = %d, want 1", requests.Load())
			}
		})
	})

	t.Run("expires-while-blocked-on-commit-lock-leader-and-follower", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			var requests atomic.Int32
			var ctxExpiredBeforeClose atomic.Bool
			fetchStarted := make(chan struct{})
			releaseResponse := make(chan struct{})
			decoded := make(chan struct{})
			cacheLocked := make(chan struct{})
			var unlockOnce, releaseRespOnce, lockReadyOnce sync.Once
			var svc *Service
			client := &http.Client{Transport: feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
				if requests.Add(1) == 1 {
					close(fetchStarted)
					<-releaseResponse
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body: &closeHookReadCloser{
							Reader: strings.NewReader(`[{"number":1,"state":"open","user":{"login":"edge","full_name":"提交阶段超时不应缓存"}}]`),
							onClose: func() {
								ctxExpiredBeforeClose.Store(req.Context().Err() != nil)
								close(decoded)
								<-cacheLocked
							},
						},
						Request: req,
					}, nil
				}
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`[{"number":9,"state":"open","user":{"login":"ok","full_name":"超时恢复画师"}}]`)),
					Request:    req,
				}, nil
			})}
			svc = New(Config{GiteaBase: "http://gitea.test", OwnerRepo: testOwnerRepo, HTTPClient: client})
			unlockCache := func() { unlockOnce.Do(func() { svc.contributors.lock.unlock() }) }
			defer func() {
				releaseRespOnce.Do(func() { close(releaseResponse) })
				lockReadyOnce.Do(func() { close(cacheLocked) })
				unlockCache()
			}()

			leaderStart := time.Now()
			leaderRes := make(chan []string, 1)
			go func() { leaderRes <- svc.Contributors() }()
			<-fetchStarted

			// 跟随者晚 1 秒加入同一在途刷新（自身 5 秒截止为 t=6s），验证 leader 到期未发布时跟随者也不接纳过期结果。
			time.Sleep(time.Second)
			followerRes := make(chan []string, 1)
			go func() { followerRes <- svc.Contributors() }()
			synctest.Wait()

			releaseRespOnce.Do(func() { close(releaseResponse) })
			<-decoded
			if ctxExpiredBeforeClose.Load() {
				t.Fatal("context already expired before decode/Close completed; test did not reach commit stage")
			}
			svc.contributors.lock.lock()
			lockReadyOnce.Do(func() { close(cacheLocked) })

			// 仍占锁时实际等到 leader 与 follower 均返回空切片。
			gotLeader := <-leaderRes
			gotFollower := <-followerRes
			if elapsed := time.Since(leaderStart); elapsed != wantTotalTimeout {
				t.Fatalf("commit-lock timeout elapsed %v, want %v", elapsed, wantTotalTimeout)
			}
			if gotLeader == nil || len(gotLeader) != 0 {
				t.Fatalf("leader Contributors() while commit lock held = %#v, want non-nil empty slice", gotLeader)
			}
			if gotFollower == nil || len(gotFollower) != 0 {
				t.Fatalf("follower Contributors() while commit lock held = %#v, want non-nil empty slice", gotFollower)
			}
			if requests.Load() != 1 {
				t.Fatalf("requests after commit-stage expired fetch = %d, want 1", requests.Load())
			}

			unlockCache()
			recovered := svc.Contributors()
			if len(recovered) != 1 || recovered[0] != "超时恢复画师" {
				t.Fatalf("Contributors() on retry after commit-stage timeout = %#v, want [%q]", recovered, "超时恢复画师")
			}
			if requests.Load() != 2 {
				t.Fatalf("requests after commit-stage timeout and retry = %d, want 2 (expired commit must not be cached)", requests.Load())
			}
		})
	})

	t.Run("follower-wait-deadline-and-cancel-preserve-in-flight-work", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			var requests atomic.Int32
			fetch1Started := make(chan struct{})
			releaseFetch1 := make(chan struct{})
			fetch2Started := make(chan struct{})
			releaseFetch2 := make(chan struct{})
			var r1Once, r2Once sync.Once
			defer func() {
				r1Once.Do(func() { close(releaseFetch1) })
				r2Once.Do(func() { close(releaseFetch2) })
			}()
			client := &http.Client{Transport: feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
				switch requests.Add(1) {
				case 1:
					close(fetch1Started)
					<-releaseFetch1
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body:       io.NopCloser(strings.NewReader(`[{"number":1,"state":"open","user":{"login":"u1","full_name":"有效在途画师"}}]`)),
						Request:    req,
					}, nil
				case 2:
					// 模拟不响应 req.Context 的卡死传输，验证跟随者按自身 5 秒截止返回空且释放后可恢复。
					close(fetch2Started)
					<-releaseFetch2
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body:       io.NopCloser(strings.NewReader(`[{"number":2,"state":"open","user":{"login":"u2","full_name":"卡死后不应泄露"}}]`)),
						Request:    req,
					}, nil
				default:
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body:       io.NopCloser(strings.NewReader(`[{"number":3,"state":"open","user":{"login":"u3","full_name":"跟随恢复画师"}}]`)),
						Request:    req,
					}, nil
				}
			})}
			svc := New(Config{GiteaBase: "http://gitea.test", OwnerRepo: testOwnerRepo, HTTPClient: client})

			// 1) 等待者主动取消，以及 leader 自身取消，都不得中断在途有效刷新或清掉他人的等待结果。
			leaderCtx, cancelLeader := context.WithCancel(context.Background())
			leaderRes := make(chan []string, 1)
			go func() { leaderRes <- svc.contributorsWithContext(leaderCtx) }()
			<-fetch1Started

			canceledFollowerCtx, cancelFollower := context.WithCancel(context.Background())
			canceledFollowerRes := make(chan []string, 1)
			go func() { canceledFollowerRes <- svc.contributorsWithContext(canceledFollowerCtx) }()
			healthyFollowerRes := make(chan []string, 1)
			go func() { healthyFollowerRes <- svc.Contributors() }()
			synctest.Wait()

			cancelFollower()
			if got := <-canceledFollowerRes; got == nil || len(got) != 0 {
				t.Fatalf("canceled follower = %#v, want non-nil empty slice", got)
			}
			cancelLeader()
			if got := <-leaderRes; got == nil || len(got) != 0 {
				t.Fatalf("canceled leader = %#v, want non-nil empty slice", got)
			}

			r1Once.Do(func() { close(releaseFetch1) })
			if got := <-healthyFollowerRes; len(got) != 1 || got[0] != "有效在途画师" {
				t.Fatalf("healthy follower after sibling cancellations = %#v, want [%q]", got, "有效在途画师")
			}
			if cached := svc.Contributors(); len(cached) != 1 || cached[0] != "有效在途画师" {
				t.Fatalf("cached Contributors() = %#v, want [%q]", cached, "有效在途画师")
			}
			if requests.Load() != 1 {
				t.Fatalf("requests after coalesced fetch with cancellations = %d, want 1", requests.Load())
			}

			// 2) 失效缓存后，在途刷新阻塞超过 5 秒：leader 与较晚加入的 follower 各自按自身 5 秒截止返回空。
			svc.invalidateContributors()
			stuckLeaderStart := time.Now()
			stuckLeaderRes := make(chan []string, 1)
			go func() { stuckLeaderRes <- svc.Contributors() }()
			<-fetch2Started

			time.Sleep(time.Second)
			stuckFollowerStart := time.Now()
			stuckFollowerRes := make(chan []string, 1)
			go func() { stuckFollowerRes <- svc.Contributors() }()
			synctest.Wait()

			if got := <-stuckLeaderRes; got == nil || len(got) != 0 {
				t.Fatalf("stuck leader = %#v, want non-nil empty slice", got)
			}
			if elapsed := time.Since(stuckLeaderStart); elapsed != wantTotalTimeout {
				t.Fatalf("stuck leader elapsed %v, want %v", elapsed, wantTotalTimeout)
			}
			if got := <-stuckFollowerRes; got == nil || len(got) != 0 {
				t.Fatalf("stuck follower = %#v, want non-nil empty slice", got)
			}
			if elapsed := time.Since(stuckFollowerStart); elapsed != wantTotalTimeout {
				t.Fatalf("stuck follower elapsed %v, want %v", elapsed, wantTotalTimeout)
			}

			// 卡死传输尚未放行时，新调用即可脱离已过期在途任务并立即恢复。
			if recovered := svc.Contributors(); len(recovered) != 1 || recovered[0] != "跟随恢复画师" {
				t.Fatalf("Contributors() after stuck fetch expired = %#v, want [%q]", recovered, "跟随恢复画师")
			}
			r2Once.Do(func() { close(releaseFetch2) })
			synctest.Wait()
			if cached := svc.Contributors(); len(cached) != 1 || cached[0] != "跟随恢复画师" {
				t.Fatalf("cached Contributors() after stuck fetch finally released = %#v, want [%q]", cached, "跟随恢复画师")
			}
		})
	})

	t.Run("expires-while-holding-commit-lock-before-publish", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			var requests atomic.Int32
			fetchStarted := make(chan struct{})
			releaseFetch := make(chan struct{})
			inCommitNow := make(chan struct{})
			releaseCommitNow := make(chan struct{})
			var releaseFetchOnce, releaseNowOnce sync.Once
			defer func() {
				releaseFetchOnce.Do(func() { close(releaseFetch) })
				releaseNowOnce.Do(func() { close(releaseCommitNow) })
			}()
			client := &http.Client{Transport: feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
				if requests.Add(1) == 1 {
					close(fetchStarted)
					<-releaseFetch
					return &http.Response{
						StatusCode: http.StatusOK,
						Header:     http.Header{"Content-Type": []string{"application/json"}},
						Body:       io.NopCloser(strings.NewReader(`[{"number":1,"state":"open","user":{"login":"stale","full_name":"发布前超时不应泄露"}}]`)),
						Request:    req,
					}, nil
				}
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`[{"number":2,"state":"open","user":{"login":"fresh","full_name":"发布超时恢复画师"}}]`)),
					Request:    req,
				}, nil
			})}
			svc := New(Config{GiteaBase: "http://gitea.test", OwnerRepo: testOwnerRepo, HTTPClient: client})
			var nowCalls atomic.Int32
			svc.now = func() time.Time {
				if nowCalls.Add(1) == 1 {
					close(inCommitNow)
					<-releaseCommitNow
				}
				return time.Now()
			}

			leaderStart := time.Now()
			leaderRes := make(chan []string, 1)
			go func() { leaderRes <- svc.Contributors() }()
			<-fetchStarted

			// 晚 2 秒加入的跟随者自身期限为 t=7s；若 leader 已持锁但在发布前于 t=5s 跨期，
			// 过期结果既不能落缓存，也不能在 t=5s+1ms 交给仍有期限的跟随者。
			time.Sleep(2 * time.Second)
			followerStart := time.Now()
			followerRes := make(chan []string, 1)
			go func() { followerRes <- svc.Contributors() }()
			synctest.Wait()

			releaseFetchOnce.Do(func() { close(releaseFetch) })
			<-inCommitNow
			if elapsed := time.Since(leaderStart); elapsed >= wantTotalTimeout {
				t.Fatalf("entered commit s.now at %v, want before %v", elapsed, wantTotalTimeout)
			}

			time.Sleep(wantTotalTimeout - time.Since(leaderStart) + time.Millisecond)
			synctest.Wait()
			if gotLeader := <-leaderRes; gotLeader == nil || len(gotLeader) != 0 {
				t.Fatalf("leader Contributors() after commit-prep deadline = %#v, want non-nil empty slice", gotLeader)
			}

			releaseNowOnce.Do(func() { close(releaseCommitNow) })
			gotFollower := <-followerRes
			if gotFollower == nil || len(gotFollower) != 0 {
				t.Fatalf("late follower Contributors() received expired publish = %#v, want non-nil empty slice", gotFollower)
			}
			if elapsed := time.Since(followerStart); elapsed >= wantTotalTimeout {
				t.Fatalf("late follower waited %v, want immediate wake from expired fetch before its own %v deadline", elapsed, wantTotalTimeout)
			}
			if requests.Load() != 1 {
				t.Fatalf("requests after expired commit publish = %d, want 1", requests.Load())
			}

			recovered := svc.Contributors()
			if len(recovered) != 1 || recovered[0] != "发布超时恢复画师" {
				t.Fatalf("Contributors() after expired publish = %#v, want [%q]", recovered, "发布超时恢复画师")
			}
			if requests.Load() != 2 {
				t.Fatalf("requests after recovery = %d, want 2 (expired commit must not populate cache)", requests.Load())
			}
		})
	})

	t.Run("expires-during-cache-hit-read", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			var requests atomic.Int32
			client := &http.Client{Transport: feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
				requests.Add(1)
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`[{"number":1,"state":"open","user":{"login":"cached","full_name":"缓存已有画师"}}]`)),
					Request:    req,
				}, nil
			})}
			svc := New(Config{GiteaBase: "http://gitea.test", OwnerRepo: testOwnerRepo, HTTPClient: client})
			if first := svc.Contributors(); len(first) != 1 || first[0] != "缓存已有画师" {
				t.Fatalf("seed Contributors() = %#v, want [%q]", first, "缓存已有画师")
			}

			inHitNow := make(chan struct{})
			releaseHitNow := make(chan struct{})
			var releaseOnce sync.Once
			defer releaseOnce.Do(func() { close(releaseHitNow) })
			var hitNowCalls atomic.Int32
			svc.now = func() time.Time {
				if hitNowCalls.Add(1) == 1 {
					close(inHitNow)
					<-releaseHitNow
				}
				return time.Now()
			}

			resCh := make(chan []string, 1)
			go func() { resCh <- svc.Contributors() }()
			<-inHitNow
			time.Sleep(wantTotalTimeout + time.Millisecond)
			synctest.Wait()
			releaseOnce.Do(func() { close(releaseHitNow) })

			if got := <-resCh; got == nil || len(got) != 0 {
				t.Fatalf("cache-hit Contributors() after crossing caller deadline = %#v, want non-nil empty slice", got)
			}
			if requests.Load() != 1 {
				t.Fatalf("requests after expired cache-hit read = %d, want 1", requests.Load())
			}

			if cached := svc.Contributors(); len(cached) != 1 || cached[0] != "缓存已有画师" {
				t.Fatalf("subsequent Contributors() from intact cache = %#v, want [%q]", cached, "缓存已有画师")
			}
			if requests.Load() != 1 {
				t.Fatalf("requests after intact cache hit = %d, want 1", requests.Load())
			}
		})
	})

	t.Run("failed-fetch-exits-without-blocking-on-cleanup-lock-and-recovers", func(t *testing.T) {
		synctest.Test(t, func(t *testing.T) {
			var requests atomic.Int32
			fetchStarted := make(chan struct{})
			releaseFail := make(chan struct{})
			reqCtxCh := make(chan context.Context, 1)
			var releaseOnce sync.Once
			client := &http.Client{Transport: feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
				if requests.Add(1) == 1 {
					reqCtxCh <- req.Context()
					close(fetchStarted)
					<-releaseFail
					return &http.Response{
						StatusCode: http.StatusInternalServerError,
						Header:     http.Header{},
						Body:       io.NopCloser(strings.NewReader("err")),
						Request:    req,
					}, nil
				}
				return &http.Response{
					StatusCode: http.StatusOK,
					Header:     http.Header{"Content-Type": []string{"application/json"}},
					Body:       io.NopCloser(strings.NewReader(`[{"number":2,"state":"open","user":{"login":"ok","full_name":"失败清理恢复画师"}}]`)),
					Request:    req,
				}, nil
			})}
			svc := New(Config{GiteaBase: "http://gitea.test", OwnerRepo: testOwnerRepo, HTTPClient: client})
			lockHeld := false
			unlockCache := func() {
				if lockHeld {
					lockHeld = false
					svc.contributors.lock.unlock()
				}
			}
			defer func() {
				releaseOnce.Do(func() { close(releaseFail) })
				unlockCache()
			}()

			leaderRes := make(chan []string, 1)
			go func() { leaderRes <- svc.Contributors() }()
			<-fetchStarted
			reqCtx := <-reqCtxCh

			// 持有缓存锁的同时让失败请求返回：失败路径必须在 close(done) 后直接退出（触发 defer fetch.cancel），
			// 不得无期限阻塞等待缓存锁，并在放锁后由下一次入口逻辑安全回收 loading 并恢复。
			svc.contributors.lock.lock()
			lockHeld = true
			releaseOnce.Do(func() { close(releaseFail) })
			if got := <-leaderRes; got == nil || len(got) != 0 {
				t.Fatalf("failed Contributors() = %#v, want non-nil empty slice", got)
			}
			synctest.Wait()
			select {
			case <-reqCtx.Done():
				if reqCtx.Err() != context.Canceled {
					t.Fatalf("failed fetch ctx err = %v, want context.Canceled from immediate exit", reqCtx.Err())
				}
			default:
				t.Fatal("failed fetch goroutine remained blocked waiting for cache lock after closing done")
			}

			unlockCache()
			recovered := svc.Contributors()
			if len(recovered) != 1 || recovered[0] != "失败清理恢复画师" {
				t.Fatalf("Contributors() after failed loading reclaimed = %#v, want [%q]", recovered, "失败清理恢复画师")
			}
			if requests.Load() != 2 {
				t.Fatalf("requests after recovery = %d, want 2", requests.Load())
			}
		})
	})

	t.Run("canceled-context-aborts-decoder", func(t *testing.T) {
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		body := &stepReader{steps: []func() ([]byte, error){
			func() ([]byte, error) {
				return []byte(`[{"number":1,"state":"open","user":{"login":"a","full_name":"画师"}}`), nil
			},
			func() ([]byte, error) {
				cancel()
				return []byte(`]`), nil
			},
		}}
		if _, _, _, ok := decodeContributorPage(ctx, body, 32<<20, 50); ok {
			t.Fatal("decodeContributorPage() = ok after context canceled during stream, want false")
		}
	})
}

func TestContributorsLiteralEmptyArrayIsCachedSuccess(t *testing.T) {
	var requests atomic.Int32
	client := &http.Client{Transport: feedbackRoundTripFunc(func(req *http.Request) (*http.Response, error) {
		requests.Add(1)
		return &http.Response{
			StatusCode: http.StatusOK,
			Header: http.Header{
				"Content-Type": []string{"application/json"},
				// 伪造的下一页提示不得让空页继续翻页，也不能破坏空名单的成功缓存。
				"Link": []string{`<http://evil.invalid/next>; rel="next"`},
			},
			Body:    io.NopCloser(strings.NewReader("[]")),
			Request: req,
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
	// 每页 50 条时第 10 页恰好达到 500 条处理上限；满页场景仍在 10 次请求后停止。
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
		t.Fatalf("requests = %d, want full 50-row pages to stop after 10 pages at the 500-issue cap", requests.Load())
	}
}

func TestContributorsStopsAtMaxPagesForShortLinkedPages(t *testing.T) {
	const wantMaxPages = 25
	var requests atomic.Int32
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != testIssuesPath {
			http.NotFound(w, r)
			return
		}
		requests.Add(1)
		page, _ := strconv.Atoi(r.URL.Query().Get("page"))
		w.Header().Set("Content-Type", "application/json")
		w.Header().Set("Link", `<http://evil.invalid/next>; rel="next"`)
		row := issueFixture{Number: page, State: "open", User: &giteaUser{Login: fmt.Sprintf("short-linked-%02d", page), FullName: fmt.Sprintf("短页链式画师%02d", page)}}
		_ = json.NewEncoder(w).Encode([]issueFixture{row})
	}))
	defer gitea.Close()

	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: gitea.Client()})
	got := svc.Contributors()
	if len(got) != wantMaxPages {
		t.Fatalf("Contributors() from 1-row linked pages returned %d names, want %d pages", len(got), wantMaxPages)
	}
	if got[0] != "短页链式画师01" || got[len(got)-1] != "短页链式画师25" {
		t.Fatalf("Contributors() first = %q, last = %q; want %q .. %q", got[0], got[len(got)-1], "短页链式画师01", "短页链式画师25")
	}
	if requests.Load() != wantMaxPages {
		t.Fatalf("requests = %d, want pagination strictly capped at %d linked pages even when every page is short", requests.Load(), wantMaxPages)
	}
}

func TestContributorsCapsIssuesWhenServerReturnsOversizedPages(t *testing.T) {
	const (
		rowsPerPage = 60
		wantIssues  = 500
		wantPages   = 9
	)
	var requests atomic.Int32
	gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path != testIssuesPath {
			http.NotFound(w, r)
			return
		}
		requests.Add(1)
		page, _ := strconv.Atoi(r.URL.Query().Get("page"))
		rows := make([]issueFixture, rowsPerPage)
		for i := range rows {
			rows[i] = issueFixture{Number: page*1000 + i, State: "open", User: &giteaUser{Login: fmt.Sprintf("oversized-page-%02d-%02d", page, i+1), FullName: fmt.Sprintf("超页第%02d页画师%02d", page, i+1)}}
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(rows)
	}))
	defer gitea.Close()

	svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: gitea.Client()})
	got := svc.Contributors()
	if len(got) != wantIssues {
		t.Fatalf("Contributors() when server ignores limit=50 and returns %d rows per page = %d names, want exactly %d", rowsPerPage, len(got), wantIssues)
	}
	if got[0] != "超页第01页画师01" || got[len(got)-1] != "超页第09页画师20" {
		t.Fatalf("Contributors() first = %q, last = %q; want %q .. %q", got[0], got[len(got)-1], "超页第01页画师01", "超页第09页画师20")
	}
	if requests.Load() != wantPages {
		t.Fatalf("requests = %d, want %d pages to reach the strict %d-issue cap", requests.Load(), wantPages, wantIssues)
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
		case r.Method == http.MethodGet && r.URL.Path == testUserPath:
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
				case r.Method == http.MethodGet && r.URL.Path == testUserPath:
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
		case r.Method == http.MethodGet && r.URL.Path == testUserPath:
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
			case req.Method == http.MethodGet && req.URL.Path == testUserPath:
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

	t.Run("trailing-garbage-after-array", func(t *testing.T) {
		var requests atomic.Int32
		gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if requests.Add(1) == 1 {
				// 数组本身合法且有姓名，但后面的第二段 JSON 必须让整页解码失败，不能接纳已读到的前缀。
				_, _ = w.Write([]byte(`[{"number":1,"state":"open","user":{"login":"garbage-artist","full_name":"不应显示"}}]{}`))
				return
			}
			_ = json.NewEncoder(w).Encode([]issueFixture{{Number: 2, State: "open", User: &giteaUser{Login: "recovered-artist", FullName: "恢复用户"}}})
		}))
		defer gitea.Close()
		svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: gitea.Client()})
		got := svc.Contributors()
		if got == nil || len(got) != 0 {
			t.Fatalf("Contributors() on valid array followed by trailing garbage = %#v, want non-nil empty slice", got)
		}
		recovered := svc.Contributors()
		if len(recovered) != 1 || recovered[0] != "恢复用户" {
			t.Fatalf("Contributors() after trailing garbage = %#v, want retry to return %#v", recovered, []string{"恢复用户"})
		}
		if requests.Load() != 2 {
			t.Fatalf("requests after trailing garbage = %d, want failed parse not cached and a second request", requests.Load())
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

	t.Run("null-array-element", func(t *testing.T) {
		var requests atomic.Int32
		gitea := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			w.Header().Set("Content-Type", "application/json")
			if requests.Add(1) == 1 {
				_, _ = w.Write([]byte(`[{"number":1,"state":"open","user":{"login":"ok-artist","full_name":"不应显示"}},null]`))
				return
			}
			_ = json.NewEncoder(w).Encode([]issueFixture{{Number: 2, State: "open", User: &giteaUser{Login: "recovered-artist", FullName: "恢复用户"}}})
		}))
		defer gitea.Close()
		svc := New(Config{GiteaBase: gitea.URL, OwnerRepo: testOwnerRepo, HTTPClient: gitea.Client()})
		got := svc.Contributors()
		if got == nil || len(got) != 0 {
			t.Fatalf("Contributors() on array containing null row = %#v, want non-nil empty slice", got)
		}
		recovered := svc.Contributors()
		if len(recovered) != 1 || recovered[0] != "恢复用户" {
			t.Fatalf("Contributors() after null array row = %#v, want uncached retry to return [\"恢复用户\"]", recovered)
		}
		if requests.Load() != 2 {
			t.Fatalf("requests after null array row = %d, want 2", requests.Load())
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
