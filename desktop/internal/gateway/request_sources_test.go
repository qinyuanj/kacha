package gateway

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net"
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

func sourceSnapshot(t *testing.T, svc *Service, root, source string) (string, string) {
	t.Helper()
	base, err := resolveStoredSource(root, source)
	if err != nil {
		t.Fatalf("resolveStoredSource(%s): %v", source, err)
	}
	revision, err := svc.SourceCredentialRevision(source)
	if err != nil {
		t.Fatalf("SourceCredentialRevision(%s): %v", source, err)
	}
	if revision == "" {
		t.Fatalf("SourceCredentialRevision(%s) 为空，测试需要已保存密钥", source)
	}
	return base.String(), revision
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
	var cdnHits atomic.Int32
	cdn := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		cdnHits.Add(1)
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
	// 已保存来源的 POST 生成请求不得跟随重定向（防付费正文重放），错误只给类别。
	_, err := svc.RequestForSource(origin.URL+"/v1/images/generations", http.MethodPost, map[string]string{"X-Api-Key": "caller-extra"}, `{}`, "lzxsvn", "")
	if err == nil || !strings.Contains(err.Error(), "重定向被拒绝") {
		t.Fatalf("保存来源 POST 重定向应被拒绝: err=%v", err)
	}
	if cdnHits.Load() != 0 || cdnAuth != "" || cdnAPIKey != "" {
		t.Fatalf("来源 POST 重定向被跟随或泄露鉴权: hits=%d auth=%q apiKey=%q", cdnHits.Load(), cdnAuth, cdnAPIKey)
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
	if cdnHits.Load() != 1 {
		t.Fatalf("普通 Request 应仍可跟随重定向: hits=%d", cdnHits.Load())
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
	if got := err.Error(); got != `来源 "lzxsvn" 请求失败：网络不可达` {
		t.Fatalf("来源网络错误应只保留来源前缀与类别: %q", got)
	}
	if strings.Contains(err.Error(), key) {
		t.Fatalf("网络错误泄露来源密钥: %v", err)
	}
	for _, leak := range []string{base, "127.0.0.1", "/v1/models", "api_key", "http://", "https://"} {
		if strings.Contains(err.Error(), leak) {
			t.Fatalf("网络错误泄露请求地址/主机/路径 %q: %v", leak, err)
		}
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
			expectedBase, expectedRevision := sourceSnapshot(t, svc, root, tc.source)
			out := svc.DownloadToFile(DownloadRequest{
				URL:                        tc.url,
				SourcePrefix:               tc.source,
				ExpectedBaseURL:            expectedBase,
				ExpectedCredentialRevision: expectedRevision,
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
			expectedBase, expectedRevision := "https://frozen.invalid/v1", "frozen-revision-nonempty"
			if base, err := resolveStoredSource(root, tc.source); err == nil {
				expectedBase = base.String()
				if rev, revErr := svc.SourceCredentialRevision(tc.source); revErr == nil && rev != "" {
					expectedRevision = rev
				}
			}
			out := svc.DownloadToFile(DownloadRequest{
				URL:                        tc.url,
				SourcePrefix:               tc.source,
				ExpectedBaseURL:            expectedBase,
				ExpectedCredentialRevision: expectedRevision,
				TargetPath:                 taskTarget(root, fmt.Sprintf("reject-%d.mp4", i)),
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
	// 内置 lzxsvn 是旧团队网关：允许任意主机的 http:// 地址用于迁移。
	legacyPublicHTTP := `{"model_sources":[{"prefix":"lzxsvn","base_url":"http://old-team.example.com:3001/v1","protocol":"openai-compatible"}]}`
	if err := os.WriteFile(filepath.Join(root, ".kacha", "settings.json"), []byte(legacyPublicHTTP), 0o600); err != nil {
		t.Fatal(err)
	}
	if base, err := resolveStoredSource(root, "lzxsvn"); err != nil || base.String() != "http://old-team.example.com:3001/v1" {
		t.Fatalf("lzxsvn 旧团队网关 HTTP 地址应允许: base=%v err=%v", base, err)
	}
	// 公网 BYOK 来源仍强制 HTTPS。
	byokPublicHTTP := `{"model_sources":[{"prefix":"lzxsvn","base_url":"http://old-team.example.com:3001/v1","protocol":"openai-compatible"},{"prefix":"openai","base_url":"http://api.example.com/v1","protocol":"openai-standard"}]}`
	if err := os.WriteFile(filepath.Join(root, ".kacha", "settings.json"), []byte(byokPublicHTTP), 0o600); err != nil {
		t.Fatal(err)
	}
	if _, err := resolveStoredSource(root, "openai"); err == nil || !strings.Contains(err.Error(), "HTTPS") {
		t.Fatalf("公网 BYOK HTTP 基础地址必须拒绝并说明 HTTPS: err=%v", err)
	}
	// 旧顶层 base_url 同样属于团队网关，允许任意主机 HTTP。
	legacyTopLevel := `{"format_version":1,"base_url":"http://legacy-team.example.com:3001/"}`
	if err := os.WriteFile(filepath.Join(root, ".kacha", "settings.json"), []byte(legacyTopLevel), 0o600); err != nil {
		t.Fatal(err)
	}
	if base, err := resolveStoredSource(root, "lzxsvn"); err != nil || base.String() != "http://legacy-team.example.com:3001" {
		t.Fatalf("旧 base_url 任意主机 HTTP 应允许: base=%v err=%v", base, err)
	}
	for _, allowed := range []string{
		"http://foo.localhost:3000",
		"http://100.64.0.1:3000",
		"http://[::ffff:192.168.1.9]:3001",
	} {
		if _, err := parseSourceBaseURL(allowed); err != nil {
			t.Fatalf("parseSourceBaseURL(%q) = %v, want allowed", allowed, err)
		}
	}
	for _, rejected := range []string{
		"http://.localhost/v1",
		"http://[::ffff:8.8.8.8]:3001",
		"http://100.128.0.0/v1",
	} {
		if _, err := parseSourceBaseURL(rejected); err == nil {
			t.Fatalf("parseSourceBaseURL(%q) = nil, want rejected", rejected)
		}
	}

	// End-to-end: legacy lzxsvn public HTTP works for requests, same-origin GET
	// redirects, frozen requests and source downloads, while cross-host public
	// HTTP redirects remain rejected.
	var hits atomic.Int32
	legacySrv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		switch r.URL.Path {
		case "/v1/models":
			http.Redirect(w, r, "/v1/models/final", http.StatusTemporaryRedirect)
		case "/v1/models/final":
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"data":[]}`)
		case "/v1/bad-redir":
			http.Redirect(w, r, "http://other-public.example.com/v1/models", http.StatusFound)
		case "/v1/videos/1/content":
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(mp4Header())
		}
	}))
	defer legacySrv.Close()
	legacyRoot := t.TempDir()
	const legacyBase = "http://legacy-team.example.com:3001"
	writeTestModelSources(t, legacyRoot, testModelSource{Prefix: "lzxsvn", BaseURL: legacyBase, Protocol: "openai-compatible"})
	legacySvc := NewFollowing(dataroot.NewRoots(legacyRoot))
	legacySvc.transport = &http.Transport{}
	legacySvc.dialContext = func(ctx context.Context, network, _ string) (net.Conn, error) {
		var d net.Dialer
		return d.DialContext(ctx, network, legacySrv.Listener.Addr().String())
	}
	if err := legacySvc.WriteApiKeyForSource("lzxsvn", "legacy-http-key"); err != nil {
		t.Fatal(err)
	}
	rev, err := legacySvc.SourceCredentialRevision("lzxsvn")
	if err != nil || rev == "" {
		t.Fatalf("legacy revision = %q, %v", rev, err)
	}
	if resp, err := legacySvc.RequestForFrozenSource(legacyBase+"/v1/models", http.MethodGet, nil, "", "lzxsvn", legacyBase, rev); err != nil || resp.Status != http.StatusOK {
		t.Fatalf("legacy lzxsvn HTTP frozen request = %+v, %v", resp, err)
	}
	if out := legacySvc.DownloadToFile(DownloadRequest{
		URL:                        legacyBase + "/v1/videos/1/content",
		SourcePrefix:               "lzxsvn",
		ExpectedBaseURL:            legacyBase,
		ExpectedCredentialRevision: rev,
		TargetPath:                 taskTarget(legacyRoot, "legacy-http.mp4"),
	}); !out.OK || out.Format != "mp4" {
		t.Fatalf("legacy lzxsvn HTTP download = %+v", out)
	}
	if _, err := legacySvc.RequestForSource(legacyBase+"/v1/bad-redir", http.MethodGet, nil, "", "lzxsvn", ""); err == nil || !strings.Contains(err.Error(), "重定向被拒绝") {
		t.Fatalf("legacy lzxsvn cross-host public HTTP redirect err = %v, want redirect denied", err)
	}
}

func TestRequestRedactsResponseHeadersAndBlocksSecretInBinaryBody(t *testing.T) {
	const (
		key       = "secret-val+with/chars=="
		requestID = "0123456789abcdef0123456789abcdef"
	)
	cleanPNG := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01}

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotAuth := r.Header.Get("Authorization")
		gotTok := strings.TrimPrefix(gotAuth, "Bearer ")
		w.Header().Set("X-Oneapi-Request-Id", requestID)
		w.Header().Set("X-Debug-Echo", "auth="+gotAuth+" raw="+gotTok)
		w.Header().Set("X-Escaped-Echo", "k="+url.QueryEscape(gotTok))
		w.Header().Set("Authorization", gotAuth)
		w.Header().Set("X-Api-Key", gotTok)
		w.Header().Set("Set-Cookie", "sid="+gotTok)
		w.Header().Set("Www-Authenticate", "Bearer realm="+gotTok)
		switch r.URL.Path {
		case "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			_, _ = fmt.Fprintf(w, `{"echo":%q,"url":"https://cdn.example.test/out.png?Signature=KEEP_SIG"}`, gotTok)
		case "/v1/bin/leak-raw":
			w.Header().Set("Content-Type", "application/octet-stream")
			_, _ = w.Write(append(append([]byte(nil), cleanPNG...), []byte(gotTok)...))
		case "/v1/bin/leak-b64":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(append(append([]byte(nil), cleanPNG...), []byte(base64.StdEncoding.EncodeToString([]byte(gotTok)))...))
		case "/v1/bin/clean":
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write(cleanPNG)
		default:
			w.WriteHeader(http.StatusNotFound)
		}
	}))
	defer srv.Close()

	root := t.TempDir()
	writeTestModelSources(t, root, testModelSource{Prefix: "lzxsvn", BaseURL: srv.URL, Protocol: "openai-compatible"})
	svc := NewFollowing(dataroot.NewRoots(root))
	if err := svc.WriteApiKeyForSource("lzxsvn", key); err != nil {
		t.Fatal(err)
	}

	// 1. 文本响应：响应头与响应体脱敏、敏感响应头名剥离、正常 32 位 hex 请求编号保留。
	resp, err := svc.RequestForSource(srv.URL+"/v1/models", http.MethodGet, nil, "", "lzxsvn", "")
	if err != nil || resp.Status != http.StatusOK {
		t.Fatalf("text RequestForSource = %+v, %v", resp, err)
	}
	if resp.Headers["X-Oneapi-Request-Id"] != requestID {
		t.Fatalf("正常 X-Oneapi-Request-Id 被误改: %q", resp.Headers["X-Oneapi-Request-Id"])
	}
	for _, stripped := range []string{"Authorization", "X-Api-Key", "Set-Cookie", "Www-Authenticate"} {
		if v, exists := resp.Headers[stripped]; exists {
			t.Fatalf("敏感响应头 %s 未剥离: %q", stripped, v)
		}
	}
	for name, val := range resp.Headers {
		if strings.Contains(val, key) || strings.Contains(val, url.QueryEscape(key)) {
			t.Fatalf("响应头 %s 泄露密钥: %q", name, val)
		}
	}
	if !strings.Contains(resp.Headers["X-Debug-Echo"], "[REDACTED]") || !strings.Contains(resp.Headers["X-Escaped-Echo"], "[REDACTED]") {
		t.Fatalf("回显响应头未替换为脱敏标记: %+v", resp.Headers)
	}
	if strings.Contains(resp.Body, key) || !strings.Contains(resp.Body, "Signature=KEEP_SIG") {
		t.Fatalf("文本响应体脱敏异常: %q", resp.Body)
	}

	// 2. 非文本响应包含原始密钥或 base64 编码密钥时直接拦截，错误不回显密钥。
	for _, path := range []string{"/v1/bin/leak-raw", "/v1/bin/leak-b64"} {
		got, err := svc.RequestForSource(srv.URL+path, http.MethodGet, nil, "", "lzxsvn", "")
		if err == nil {
			t.Fatalf("%s 含密钥的非文本响应未被拦截: %+v", path, got)
		}
		if got.BodyBase64 != "" || len(got.Headers) != 0 {
			t.Fatalf("%s 拦截后仍返回了响应字段: %+v", path, got)
		}
		if strings.Contains(err.Error(), key) {
			t.Fatalf("%s 拦截错误泄露密钥: %v", path, err)
		}
	}

	// 3. 干净非文本响应原样返回二进制，同时响应头仍完成脱敏与剥离。
	binResp, err := svc.RequestForSource(srv.URL+"/v1/bin/clean", http.MethodGet, nil, "", "lzxsvn", "")
	if err != nil || binResp.Status != http.StatusOK {
		t.Fatalf("clean binary RequestForSource = %+v, %v", binResp, err)
	}
	if binResp.BodyBase64 != base64.StdEncoding.EncodeToString(cleanPNG) {
		t.Fatalf("干净二进制响应被破坏: got %q", binResp.BodyBase64)
	}
	if binResp.Headers["X-Oneapi-Request-Id"] != requestID {
		t.Fatalf("干净二进制响应丢失 X-Oneapi-Request-Id: %q", binResp.Headers["X-Oneapi-Request-Id"])
	}
	for name, val := range binResp.Headers {
		if strings.Contains(val, key) || strings.Contains(val, url.QueryEscape(key)) {
			t.Fatalf("二进制响应头 %s 泄露密钥: %q", name, val)
		}
	}

	// 4. 普通 Request 带敏感请求头时走同一拦截链。
	if _, err := svc.Request(srv.URL+"/v1/bin/leak-raw", http.MethodGet, map[string]string{
		"Authorization": "Bearer " + key,
	}, ""); err == nil {
		t.Fatal("普通 Request 含密钥的非文本响应未被拦截")
	}
}

func TestResolveStoredSourceAndRequestsRejectDuplicatePrefixBeforeKeyOrNetwork(t *testing.T) {
	var hits atomic.Int32
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		hits.Add(1)
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer srv.Close()

	cases := []struct {
		name    string
		source  string
		sources []testModelSource
	}{
		{
			name:   "duplicate requested BYOK prefix with valid first entry",
			source: "openai",
			sources: []testModelSource{
				{Prefix: "lzxsvn", BaseURL: srv.URL, Protocol: "openai-compatible"},
				{Prefix: "openai", BaseURL: srv.URL, Protocol: "openai-compatible"},
				{Prefix: "openai", BaseURL: "https://other.example/v1", Protocol: "openai-compatible"},
			},
		},
		{
			name:   "duplicate builtin lzxsvn prefix",
			source: "lzxsvn",
			sources: []testModelSource{
				{Prefix: "lzxsvn", BaseURL: srv.URL, Protocol: "openai-compatible"},
				{Prefix: "lzxsvn", BaseURL: "http://127.0.0.1:9999", Protocol: "openai-compatible"},
			},
		},
		{
			name:   "case-folded duplicate prefix",
			source: "openai",
			sources: []testModelSource{
				{Prefix: "openai", BaseURL: srv.URL, Protocol: "openai-compatible"},
				{Prefix: "OpenAI", BaseURL: "https://other.example/v1", Protocol: "openai-compatible"},
			},
		},
		{
			name:   "unrelated duplicate prefix still fails whole ambiguous settings",
			source: "lzxsvn",
			sources: []testModelSource{
				{Prefix: "lzxsvn", BaseURL: srv.URL, Protocol: "openai-compatible"},
				{Prefix: "openai", BaseURL: "https://a.example/v1", Protocol: "openai-compatible"},
				{Prefix: "openai", BaseURL: "https://b.example/v1", Protocol: "openai-compatible"},
			},
		},
	}

	for i, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			root := t.TempDir()
			writeTestModelSources(t, root, tc.sources...)
			// 故意写入损坏凭据：若代码先读凭据再判重，会得到解保护失败而不是重复前缀错误。
			if err := os.MkdirAll(filepath.Join(root, credentialsDir), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(root, keyFile), []byte("not-dpapi"), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(root, credentialsDir, "openai.protected"), []byte("not-dpapi"), 0o600); err != nil {
				t.Fatal(err)
			}
			svc := NewFollowing(dataroot.NewRoots(root))

			if _, err := resolveStoredSource(root, tc.source); err == nil || !strings.Contains(err.Error(), "重复前缀") {
				t.Fatalf("resolveStoredSource(%q) err = %v, want duplicate prefix error", tc.source, err)
			}
			before := hits.Load()
			if _, err := svc.RequestForSource(srv.URL+"/v1/models", http.MethodGet, nil, "", tc.source, ""); err == nil || !strings.Contains(err.Error(), "重复前缀") {
				t.Fatalf("RequestForSource(%q) err = %v, want duplicate prefix error before key load", tc.source, err)
			}
			if hits.Load() != before {
				t.Fatalf("重复前缀拒绝前 RequestForSource 已联网: hits delta=%d", hits.Load()-before)
			}
			out := svc.DownloadToFile(DownloadRequest{
				URL:                        srv.URL + "/v1/videos/t1/content",
				SourcePrefix:               tc.source,
				ExpectedBaseURL:            "https://frozen.invalid/v1",
				ExpectedCredentialRevision: "frozen-revision-nonempty",
				TargetPath:                 taskTarget(root, fmt.Sprintf("dup-%d.mp4", i)),
			})
			if out.OK || out.Kind != "invalid" || !strings.Contains(out.Message, "重复前缀") {
				t.Fatalf("DownloadToFile(%q) = %+v, want invalid duplicate prefix error", tc.source, out)
			}
			if hits.Load() != before {
				t.Fatalf("重复前缀拒绝前 DownloadToFile 已联网: hits delta=%d", hits.Load()-before)
			}
		})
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
