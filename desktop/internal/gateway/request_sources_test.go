package gateway

import (
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
)

type testModelSource struct {
	Prefix   string `json:"prefix"`
	BaseURL  string `json:"base_url"`
	Protocol string `json:"protocol"`
}

func writeTestModelSources(t *testing.T, root string, sources ...testModelSource) {
	t.Helper()
	if err := os.MkdirAll(filepath.Join(root, ".kacha"), 0o755); err != nil {
		t.Fatal(err)
	}
	data, err := json.Marshal(map[string]any{
		"format_version": 1,
		"model_sources":  sources,
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, ".kacha", "settings.json"), data, 0o600); err != nil {
		t.Fatal(err)
	}
}

func TestRequestForSourceInjectsOwnKeyAndRedacts(t *testing.T) {
	type seen struct {
		hits   int
		auth   string
		apiKey string
		accept string
		method string
		path   string
		body   string
	}
	var a, b seen
	server := func(dst *seen, key string) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			dst.hits++
			dst.auth = r.Header.Get("Authorization")
			dst.apiKey = r.Header.Get("X-Api-Key")
			dst.accept = r.Header.Get("Accept")
			dst.method = r.Method
			dst.path = r.URL.Path
			raw, _ := io.ReadAll(r.Body)
			dst.body = string(raw)
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"echo":%q,"url":"https://cdn.example.test/result.png?Signature=KEEP_SIGNATURE&token=KEEP_TOKEN"}`, key)
		}))
	}
	const teamKey = "team-arbitrary-secret-without-sk-prefix"
	const byokKey = "provider-b-arbitrary-secret"
	srvA := server(&a, teamKey)
	defer srvA.Close()
	srvB := server(&b, byokKey)
	defer srvB.Close()

	root := t.TempDir()
	writeTestModelSources(t, root,
		testModelSource{Prefix: "lzxsvn", BaseURL: srvA.URL, Protocol: "openai-compatible"},
		testModelSource{Prefix: "openai", BaseURL: srvB.URL + "/v1", Protocol: "openai-compatible"},
	)
	svc := NewFollowing(dataroot.NewRoots(root))
	if err := svc.WriteApiKeyForSource("lzxsvn", teamKey); err != nil {
		t.Fatal(err)
	}
	if err := svc.WriteApiKeyForSource("openai", byokKey); err != nil {
		t.Fatal(err)
	}

	resp, err := svc.RequestForSource(srvA.URL+"/v1/models", http.MethodGet, map[string]string{
		"Authorization": "Bearer attacker-supplied",
		"X-Api-Key":     "attacker-extra-key",
		"Accept":        "application/json",
	}, "", "lzxsvn", "")
	if err != nil || resp.Status != http.StatusOK {
		t.Fatalf("RequestForSource(lzxsvn) = %+v, %v", resp, err)
	}
	if a.auth != "Bearer "+teamKey {
		t.Fatalf("lzxsvn Authorization = %q, want own key", a.auth)
	}
	if a.apiKey != "" || a.accept != "application/json" || a.path != "/v1/models" {
		t.Fatalf("lzxsvn headers/path = %+v", a)
	}
	if strings.Contains(resp.Body, teamKey) || !strings.Contains(resp.Body, "[REDACTED]") {
		t.Fatalf("文本响应未精确脱敏来源密钥: %q", resp.Body)
	}
	if !strings.Contains(resp.Body, "Signature=KEEP_SIGNATURE&token=KEEP_TOKEN") {
		t.Fatalf("成功文本响应被通用规则误改签名 URL: %q", resp.Body)
	}
	if strings.Contains(resp.Body, byokKey) {
		t.Fatal("lzxsvn 响应出现 B 来源密钥")
	}

	_, err = svc.RequestForSource(srvB.URL+"/v1/images/generations", http.MethodPost, map[string]string{
		"Authorization": "Bearer attacker-supplied",
		"Content-Type":  "application/json",
	}, `{"model":"gpt-image-2.6-flare"}`, "openai", "")
	if err != nil {
		t.Fatalf("RequestForSource(openai): %v", err)
	}
	if b.auth != "Bearer "+byokKey || b.method != http.MethodPost || b.body != `{"model":"gpt-image-2.6-flare"}` || b.path != "/v1/images/generations" {
		t.Fatalf("openai request = %+v", b)
	}
	if strings.Contains(a.auth, byokKey) || strings.Contains(b.auth, teamKey) {
		t.Fatal("来源密钥串用")
	}
}

func TestRequestForSourceRejectsBeforeNetworkAndDraftIsEphemeral(t *testing.T) {
	var hits atomic.Int32
	var gotAuth string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		gotAuth = r.Header.Get("Authorization")
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"echo":%q,"data":[]}`, strings.TrimPrefix(gotAuth, "Bearer "))
	}))
	defer srv.Close()
	other := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.WriteHeader(http.StatusOK)
	}))
	defer other.Close()

	root := t.TempDir()
	writeTestModelSources(t, root,
		testModelSource{Prefix: "lzxsvn", BaseURL: srv.URL + "/team", Protocol: "openai-compatible"},
		testModelSource{Prefix: "openai", BaseURL: srv.URL + "/v1", Protocol: "openai-compatible"},
		testModelSource{Prefix: "empty", BaseURL: srv.URL + "/v1/empty", Protocol: "openai-compatible"},
		testModelSource{Prefix: "remote-http", BaseURL: "http://example.com/v1", Protocol: "openai-compatible"},
	)
	svc := NewFollowing(dataroot.NewRoots(root))
	if err := svc.WriteApiKeyForSource("lzxsvn", "team-only-key"); err != nil {
		t.Fatal(err)
	}
	if err := svc.WriteApiKeyForSource("openai", "openai-only-key"); err != nil {
		t.Fatal(err)
	}
	if err := svc.WriteApiKeyForSource("remote-http", "http-only-key"); err != nil {
		t.Fatal(err)
	}
	if err := svc.WriteApiKeyForSource("unconfigured", "orphan-key"); err != nil {
		t.Fatal(err)
	}
	// 草稿测连不得读取盘上任何来源密钥；损坏的其它来源凭据也不能妨碍它。
	if err := os.MkdirAll(filepath.Join(root, credentialsDir), 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(root, credentialsDir, "corrupt.protected"), []byte("not-dpapi"), 0o600); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name   string
		url    string
		method string
		body   string
		source string
		draft  string
	}{
		{"cross-source URL", srv.URL + "/v1/models", http.MethodGet, "", "lzxsvn", ""},
		{"other source origin", other.URL + "/v1/models", http.MethodGet, "", "openai", ""},
		{"unknown source", srv.URL + "/v1/models", http.MethodGet, "", "ghost", ""},
		{"source missing from settings", srv.URL + "/v1/models", http.MethodGet, "", "unconfigured", ""},
		{"missing key", srv.URL + "/v1/empty/v1/models", http.MethodGet, "", "empty", ""},
		{"public http source", "http://example.com/v1/models", http.MethodGet, "", "remote-http", ""},
		{"invalid slug", srv.URL + "/v1/models", http.MethodGet, "", "../escape", ""},
		{"draft only for models GET", srv.URL + "/v1/images/generations", http.MethodPost, `{}`, "draft-only", "draft-paid-secret"},
		{"draft public http", "http://example.com/v1/models", http.MethodGet, "", "draft-only", "draft-http-secret"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			before := hits.Load()
			_, err := svc.RequestForSource(tc.url, tc.method, nil, tc.body, tc.source, tc.draft)
			if err == nil {
				t.Fatal("want pre-network error, got nil")
			}
			if hits.Load() != before {
				t.Fatalf("拒绝前已联网，hits delta = %d", hits.Load()-before)
			}
			if tc.draft != "" && strings.Contains(err.Error(), tc.draft) {
				t.Fatalf("错误泄露 draft key: %v", err)
			}
		})
	}

	const draft = "draft-arbitrary-secret-no-prefix"
	resp, err := svc.RequestForSource(srv.URL+"/v1/models", http.MethodGet, nil, "", "draft-only", draft)
	if err != nil || resp.Status != http.StatusOK {
		t.Fatalf("draft models request = %+v, %v", resp, err)
	}
	if gotAuth != "Bearer "+draft {
		t.Fatalf("draft Authorization = %q", gotAuth)
	}
	if strings.Contains(resp.Body, draft) {
		t.Fatalf("draft key 在文本响应泄露: %q", resp.Body)
	}
	// 即使给内置来源传草稿，也只用于本次请求，不能读取或覆盖已保存密钥。
	resp, err = svc.RequestForSource(srv.URL+"/v1/models", http.MethodGet, nil, "", "lzxsvn", draft)
	if err != nil || resp.Status != http.StatusOK || gotAuth != "Bearer "+draft || strings.Contains(resp.Body, draft) {
		t.Fatalf("draft does not override stored key transiently: resp=%+v err=%v auth=%q", resp, err, gotAuth)
	}
	if stored, err := svc.loadSourceKey("lzxsvn"); err != nil || stored != "team-only-key" {
		t.Fatalf("draft 覆盖了已保存密钥: stored=%q err=%v", stored, err)
	}
	if ok, err := svc.HasApiKey("draft-only"); err != nil || ok {
		t.Fatalf("draft 被落盘: HasApiKey = %v, %v", ok, err)
	}
	settings, err := os.ReadFile(filepath.Join(root, ".kacha", "settings.json"))
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(settings), draft) {
		t.Fatal("draft key 被写入 settings")
	}
	before := hits.Load()
	if _, err := svc.RequestForSource(srv.URL+"/v1/models", http.MethodGet, nil, "", "draft-only", ""); err == nil || hits.Load() != before {
		t.Fatalf("第二次无 draft 应失败且不联网: err=%v hitsDelta=%d", err, hits.Load()-before)
	}
}

func TestRequestForSourceAndOrdinaryRequestRedirectionRedaction(t *testing.T) {
	var cdnAuth, cdnAPIKey string
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cdnAuth = r.Header.Get("Authorization")
		cdnAPIKey = r.Header.Get("X-Api-Key")
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer cdn.Close()

	var sameAuth string
	origin := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/v1/models":
			http.Redirect(w, r, "/v1/models/same", http.StatusTemporaryRedirect)
		case "/v1/models/same":
			sameAuth = r.Header.Get("Authorization")
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		case "/v1/images/generations":
			http.Redirect(w, r, cdn.URL+"/v1/images/generations", http.StatusTemporaryRedirect)
		case "/v1/videos/redir":
			http.Redirect(w, r, cdn.URL+"/v1/videos/redir", http.StatusTemporaryRedirect)
		}
	}))
	defer origin.Close()

	root := t.TempDir()
	writeTestModelSources(t, root, testModelSource{Prefix: "lzxsvn", BaseURL: origin.URL, Protocol: "openai-compatible"})
	svc := NewFollowing(dataroot.NewRoots(root))
	if err := svc.WriteApiKeyForSource("lzxsvn", "redirect-secret-arbitrary"); err != nil {
		t.Fatal(err)
	}
	if _, err := svc.RequestForSource(origin.URL+"/v1/models", http.MethodGet, nil, "", "lzxsvn", ""); err != nil {
		t.Fatal(err)
	}
	if sameAuth != "Bearer redirect-secret-arbitrary" {
		t.Fatalf("同源重定向丢失鉴权: %q", sameAuth)
	}
	if _, err := svc.RequestForSource(origin.URL+"/v1/images/generations", http.MethodPost, map[string]string{"X-Api-Key": "caller-extra"}, `{}`, "lzxsvn", ""); err != nil {
		t.Fatal(err)
	}
	if cdnAuth != "" || cdnAPIKey != "" {
		t.Fatalf("来源请求跨源重定向泄露鉴权: auth=%q apiKey=%q", cdnAuth, cdnAPIKey)
	}

	cdnAuth, cdnAPIKey = "", ""
	const legacyAuth = "legacy-arbitrary-auth-secret"
	const legacyKey = "legacy-x-api-key-secret"
	if _, err := svc.Request(origin.URL+"/v1/images/generations", http.MethodPost, map[string]string{
		"Authorization": "Bearer " + legacyAuth,
		"X-Api-Key":     legacyKey,
	}, `{}`); err != nil {
		t.Fatal(err)
	}
	if cdnAuth != "" || cdnAPIKey != "" {
		t.Fatalf("普通 Request 跨源重定向泄露敏感头: auth=%q apiKey=%q", cdnAuth, cdnAPIKey)
	}

	echo := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		_, _ = fmt.Fprintf(w, `{"auth":%q,"other":%q}`, r.Header.Get("Authorization"), r.Header.Get("X-Api-Key"))
	}))
	defer echo.Close()
	resp, err := svc.Request(echo.URL+"/v1/models", http.MethodGet, map[string]string{
		"Authorization": "Bearer " + legacyAuth,
		"X-Api-Key":     legacyKey,
	}, "")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(resp.Body, legacyAuth) || strings.Contains(resp.Body, legacyKey) {
		t.Fatalf("普通 Request 文本响应泄露敏感头: %q", resp.Body)
	}
}

func TestRequestForSourceErrorRedactsKey(t *testing.T) {
	dead := httptest.NewServer(http.HandlerFunc(func(http.ResponseWriter, *http.Request) {}))
	base := dead.URL
	dead.Close()
	root := t.TempDir()
	writeTestModelSources(t, root, testModelSource{Prefix: "lzxsvn", BaseURL: base, Protocol: "openai-compatible"})
	svc := NewFollowing(dataroot.NewRoots(root))
	const key = "arbitrary-key-only-in-query"
	if err := svc.WriteApiKeyForSource("lzxsvn", key); err != nil {
		t.Fatal(err)
	}
	_, err := svc.RequestForSource(base+"/v1/models?api_key="+key, http.MethodGet, nil, "", "lzxsvn", "")
	if err == nil {
		t.Fatal("want network error")
	}
	if strings.Contains(err.Error(), key) {
		t.Fatalf("网络错误泄露来源密钥: %v", err)
	}
}

func TestDownloadSourceAuthScopedToSourceAndNotCDN(t *testing.T) {
	var gotAuth, gotExtra string
	var hits atomic.Int32
	var contentPath string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		gotAuth = r.Header.Get("Authorization")
		gotExtra = r.Header.Get("X-Api-Key")
		contentPath = r.URL.RequestURI()
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(mp4Header())
	}))
	defer srv.Close()
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth = r.Header.Get("Authorization")
		gotExtra = r.Header.Get("X-Api-Key")
		contentPath = r.URL.RequestURI()
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write(mp4Header())
	}))
	defer cdn.Close()

	root := t.TempDir()
	writeTestModelSources(t, root,
		testModelSource{Prefix: "lzxsvn", BaseURL: srv.URL, Protocol: "openai-compatible"},
		testModelSource{Prefix: "openai", BaseURL: srv.URL + "/v1/openai", Protocol: "openai-compatible"},
		testModelSource{Prefix: "empty-download", BaseURL: srv.URL + "/empty", Protocol: "openai-compatible"},
	)
	svc := NewFollowing(dataroot.NewRoots(root))
	const teamKey = "team-download-arbitrary"
	const byokKey = "byok-download-arbitrary"
	if err := svc.WriteApiKeyForSource("lzxsvn", teamKey); err != nil {
		t.Fatal(err)
	}
	if err := svc.WriteApiKeyForSource("openai", byokKey); err != nil {
		t.Fatal(err)
	}
	// 每个来源不同前缀保证目标互不冲突。
	for i, tc := range []struct {
		source string
		url    string
		key    string
		path   string
	}{
		{"lzxsvn", srv.URL + "/v1/videos/t1/content", teamKey, "/v1/videos/t1/content"},
		{"openai", srv.URL + "/v1/openai/videos/t2/content", byokKey, "/v1/openai/videos/t2/content"},
		{"lzxsvn", srv.URL + "/v1/videos/t3/content?Signature=source-owned", teamKey, "/v1/videos/t3/content?Signature=source-owned"},
	} {
		t.Run(tc.source, func(t *testing.T) {
			out := svc.DownloadToFile(DownloadRequest{
				URL:          tc.url,
				SourcePrefix: tc.source,
				Headers: map[string]string{
					"Authorization": "Bearer caller-should-not-win",
					"X-Api-Key":     "caller-extra",
				},
				TargetPath: taskTarget(root, fmt.Sprintf("source-%d.mp4", i)),
			})
			if !out.OK || out.Format != "mp4" {
				t.Fatalf("DownloadToFile(%s) = %+v", tc.source, out)
			}
			if gotAuth != "Bearer "+tc.key || gotExtra != "" || contentPath != tc.path {
				t.Fatalf("下载收到的鉴权/路径 = auth %q extra %q path %q", gotAuth, gotExtra, contentPath)
			}
		})
	}

	// 无 source 的 CDN / 签名 URL 即使调用方塞了敏感头也不发送。
	gotAuth, gotExtra, contentPath = "", "", ""
	out := svc.DownloadToFile(DownloadRequest{
		URL:        cdn.URL + "/signed/result.mp4?Signature=secret",
		Headers:    map[string]string{"Authorization": "Bearer must-not-leak", "X-Api-Key": "must-not-leak"},
		TargetPath: taskTarget(root, "cdn.mp4"),
	})
	if !out.OK || gotAuth != "" || gotExtra != "" {
		t.Fatalf("CDN 下载 = %+v auth=%q extra=%q", out, gotAuth, gotExtra)
	}

	for i, tc := range []struct {
		name   string
		url    string
		source string
	}{
		{"wrong source", srv.URL + "/v1/videos/t1/content", "openai"},
		{"wrong host", cdn.URL + "/v1/videos/t1/content", "lzxsvn"},
		{"outside source base path", srv.URL + "/v1/other/result.mp4", "openai"},
		{"missing source key", srv.URL + "/empty/files/result.mp4", "empty-download"},
		{"unknown source", srv.URL + "/v1/videos/t1/content", "ghost"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			before := hits.Load()
			out := svc.DownloadToFile(DownloadRequest{
				URL: tc.url, SourcePrefix: tc.source,
				TargetPath: taskTarget(root, fmt.Sprintf("reject-%d.mp4", i)),
			})
			if out.OK {
				t.Fatalf("want rejection, got %+v", out)
			}
			if hits.Load() != before {
				t.Fatal("来源下载拒绝前已联网")
			}
		})
	}
}

func TestImageGenerationEndpointTimeouts(t *testing.T) {
	cases := []struct {
		method string
		url    string
		want   string
	}{
		{http.MethodPost, "https://api.openai.com/v1/images/edits", "5m0s"},
		{http.MethodPost, "https://api.openai.com/v1/images/generations", "5m0s"},
		{http.MethodGet, "https://api.openai.com/v1/models", "20s"},
		{http.MethodPost, "http://lzxsvn:3001/v1/videos", "2m0s"},
		{http.MethodGet, "http://lzxsvn:3001/v1/videos/id", "2m0s"},
	}
	for _, tc := range cases {
		if got := timeoutFor(tc.method, tc.url).String(); got != tc.want {
			t.Errorf("timeoutFor(%s, %s) = %s, want %s", tc.method, tc.url, got, tc.want)
		}
	}
}

func TestResolveStoredSourceLegacyAndDefaultFallback(t *testing.T) {
	root := t.TempDir()
	base, err := resolveStoredSource(root, "lzxsvn")
	if err != nil || base.String() != defaultTeamBaseURL {
		t.Fatalf("无 settings 的 lzxsvn 回落 = %v, %v; want %s", base, err, defaultTeamBaseURL)
	}
	if _, err := resolveStoredSource(root, "openai"); err == nil {
		t.Fatal("无 settings 的 BYOK 来源应拒绝")
	}
	if err := os.MkdirAll(filepath.Join(root, ".kacha"), 0o755); err != nil {
		t.Fatal(err)
	}
	legacy := `{"format_version":1,"base_url":"http://192.168.1.8:3001/"}`
	if err := os.WriteFile(filepath.Join(root, ".kacha", "settings.json"), []byte(legacy), 0o600); err != nil {
		t.Fatal(err)
	}
	base, err = resolveStoredSource(root, "lzxsvn")
	if err != nil || base.String() != "http://192.168.1.8:3001" {
		t.Fatalf("旧 base_url 回落 = %v, %v", base, err)
	}
	explicit := `{"format_version":1,"base_url":"http://192.168.1.8:3001","model_sources":[{"prefix":"lzxsvn","base_url":"http://192.168.1.9:3001","protocol":"openai-compatible"}]}`
	if err := os.WriteFile(filepath.Join(root, ".kacha", "settings.json"), []byte(explicit), 0o600); err != nil {
		t.Fatal(err)
	}
	base, err = resolveStoredSource(root, "lzxsvn")
	if err != nil || base.String() != "http://192.168.1.9:3001" {
		t.Fatalf("显式 lzxsvn 条目未优先 = %v, %v", base, err)
	}
	standard := `{"format_version":1,"model_sources":[{"prefix":"lzxsvn","base_url":"http://192.168.1.9:3001","protocol":"openai-compatible"},{"prefix":"openai","base_url":"https://api.openai.com/v1","protocol":"openai-standard"}]}`
	if err := os.WriteFile(filepath.Join(root, ".kacha", "settings.json"), []byte(standard), 0o600); err != nil {
		t.Fatal(err)
	}
	base, err = resolveStoredSource(root, "openai")
	if err != nil || base.String() != "https://api.openai.com/v1" {
		t.Fatalf("openai-standard 条目解析 = %v, %v", base, err)
	}
	bad := `{"model_sources":[{"prefix":"lzxsvn","base_url":"http://example.com/v1","protocol":"openai-compatible"}]}`
	if err := os.WriteFile(filepath.Join(root, ".kacha", "settings.json"), []byte(bad), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := resolveStoredSource(root, "lzxsvn"); err == nil {
		t.Fatal("公网 HTTP 基础地址必须拒绝")
	}
}

func TestRedirectCredentialStrippingPolicy(t *testing.T) {
	parse := func(raw string) *url.URL {
		t.Helper()
		u, err := url.Parse(raw)
		if err != nil {
			t.Fatal(err)
		}
		return u
	}
	cases := []struct {
		name                  string
		origin, prev, nextURL string
		wantStrip             bool
	}{
		{"same https origin keeps", "https://api.example.com/v1/models", "https://api.example.com/v1/models", "https://api.example.com/v1/models/next", false},
		{"https to http downgrade strips", "https://api.example.com/v1/models", "https://api.example.com/v1/models", "http://api.example.com/v1/models/next", true},
		{"cross host strips", "https://api.example.com/v1/models", "https://api.example.com/v1/models", "https://cdn.example.com/result", true},
		{"port change strips", "http://127.0.0.1:8001/v1/models", "http://127.0.0.1:8001/v1/models", "http://127.0.0.1:8002/result", true},
		{"http upgrade keeps", "http://127.0.0.1:8001/v1/models", "http://127.0.0.1:8001/v1/models", "https://127.0.0.1:8001/v1/models", false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := stripSensitiveOnRedirect(parse(tc.origin), parse(tc.prev), parse(tc.nextURL))
			if got != tc.wantStrip {
				t.Fatalf("strip = %v, want %v", got, tc.wantStrip)
			}
		})
	}
}
