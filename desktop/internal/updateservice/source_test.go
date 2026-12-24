package updateservice

import (
	"context"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

const latestManifestPath = "/qinyuanj/kacha-cd/releases/download/latest/update-windows-amd64.json"

func TestArchiveNameAndDownloadURLsFollowSpecLiterals(t *testing.T) {
	if got := ArchiveName("1.6.0"); got != "kacha-1.6.0-windows-amd64.tar.gz" {
		t.Fatalf("ArchiveName(1.6.0) = %q", got)
	}
	if got := manifestDownloadURL("http://lzxsvn:3000/"); got != "http://lzxsvn:3000/qinyuanj/kacha-cd/releases/download/latest/update-windows-amd64.json" {
		t.Fatalf("manifestDownloadURL = %q", got)
	}
	wantArchive := "http://lzxsvn:3000/qinyuanj/kacha-cd/releases/download/v1.6.0/kacha-1.6.0-windows-amd64.tar.gz"
	if got := archiveDownloadURL("http://lzxsvn:3000", "1.6.0"); got != wantArchive {
		t.Fatalf("archiveDownloadURL = %q, want %q", got, wantArchive)
	}
}

func TestGiteaSourceManifestLocksVersionAndOpenUsesImmutableTagDespiteLatestSwitch(t *testing.T) {
	var mu sync.Mutex
	paths := []string{}
	latestVersion := "1.6.0"
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		paths = append(paths, r.URL.Path)
		v := latestVersion
		mu.Unlock()
		if r.URL.Path == latestManifestPath {
			w.Header().Set("Content-Type", "application/json")
			// 清单里的 url 故意写成 latest 路径（Gitea 占位清单），客户端仍须按 version 映射到 v<版本>。
			_, _ = fmt.Fprintf(w, `{"version":%q,"url":"http://lzxsvn:3000/qinyuanj/kacha-cd/releases/download/latest/kacha-%s-windows-amd64.tar.gz","size":4,"signature2":"AAAA","notes":"hi"}`, v, v)
			return
		}
		_, _ = w.Write([]byte("body"))
	}))
	defer srv.Close()

	src := newGiteaSource(srv.URL, srv.Client())
	ctx := context.Background()
	rc, err := src.Manifest(ctx, false)
	if err != nil {
		t.Fatalf("Manifest: %v", err)
	}
	raw, err := io.ReadAll(rc)
	_ = rc.Close()
	if err != nil || len(raw) == 0 {
		t.Fatalf("Manifest 应返回完整 JSON 供框架解析：%v", err)
	}

	// 模拟预下载途中 latest 被新发布改成 9.9.9。
	mu.Lock()
	latestVersion = "9.9.9"
	mu.Unlock()

	m := src.snapshotManifest()
	bodyRC, err := src.Open(ctx, m.URL)
	if err != nil {
		t.Fatalf("Open: %v", err)
	}
	_, _ = io.ReadAll(bodyRC)
	_ = bodyRC.Close()

	mu.Lock()
	gotPaths := append([]string(nil), paths...)
	mu.Unlock()
	if len(gotPaths) != 2 {
		t.Fatalf("请求路径列表 = %v，want 恰好 1 次清单 + 1 次归档", gotPaths)
	}
	if gotPaths[0] != latestManifestPath {
		t.Fatalf("Manifest 请求路径 = %q，want %q", gotPaths[0], latestManifestPath)
	}
	// AC4：归档必须锁定在清单解析出的 1.6.0 不可变标签，不受 latest 切换或清单 url 的 latest 段影响。
	wantArchivePath := "/qinyuanj/kacha-cd/releases/download/v1.6.0/kacha-1.6.0-windows-amd64.tar.gz"
	if gotPaths[1] != wantArchivePath {
		t.Fatalf("Open 请求归档路径 = %q，want 不可变标签 %q", gotPaths[1], wantArchivePath)
	}

	// Open 在 localArchive 模式下直接读本地缓存文件，不发出任何 HTTP 请求。
	localFile := filepath.Join(t.TempDir(), "local.tar.gz")
	if err := os.WriteFile(localFile, []byte("local-bytes"), 0o644); err != nil {
		t.Fatal(err)
	}
	src.setLocalArchive(localFile)
	localRC, err := src.Open(ctx, m.URL)
	if err != nil {
		t.Fatalf("本地缓存 Open 不应访问已关闭也可用的远端：%v", err)
	}
	b, _ := io.ReadAll(localRC)
	_ = localRC.Close()
	if string(b) != "local-bytes" {
		t.Fatalf("本地缓存读取内容 = %q", string(b))
	}
	mu.Lock()
	afterLocal := len(paths)
	mu.Unlock()
	if afterLocal != 2 {
		t.Fatalf("本地缓存 Open 不应产生新的 HTTP 请求，paths = %v", paths)
	}
}

func TestGiteaSourceOpenReturnsNon200AsError(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == latestManifestPath {
			_, _ = w.Write([]byte(`{"version":"1.6.0","url":"https://updates.kacha.invalid/updates/kacha-1.6.0-windows-amd64.tar.gz","size":10,"signature2":"AA=="}`))
			return
		}
		http.Error(w, "not found", http.StatusNotFound)
	}))
	defer srv.Close()

	src := newGiteaSource(srv.URL, srv.Client())
	if _, err := src.Manifest(context.Background(), false); err != nil {
		t.Fatalf("Manifest: %v", err)
	}
	rc, err := src.Open(context.Background(), "https://updates.kacha.invalid/updates/kacha-1.6.0-windows-amd64.tar.gz")
	if rc != nil {
		_ = rc.Close()
	}
	if err == nil {
		t.Fatal("HTTP 404 必须作为错误返回")
	}
}

func TestBaseURLPrecedenceOptionOverEnvOverDefault(t *testing.T) {
	t.Setenv("KACHA_GITEA_URL", "http://from-env.lan:3000/")

	sOpt := New(Options{BaseURL: "http://from-opt.lan:4000/", PublicKey: mustBase64Pub(t)})
	if sOpt.base != "http://from-opt.lan:4000" {
		t.Fatalf("opts.BaseURL 优先基址 = %q", sOpt.base)
	}

	sEnv := New(Options{PublicKey: mustBase64Pub(t)})
	if sEnv.base != "http://from-env.lan:3000" {
		t.Fatalf("KACHA_GITEA_URL 基址 = %q", sEnv.base)
	}

	t.Setenv("KACHA_GITEA_URL", "")
	sDef := New(Options{PublicKey: mustBase64Pub(t)})
	if sDef.base != "http://lzxsvn:3000" {
		t.Fatalf("默认内网基址 = %q，want http://lzxsvn:3000", sDef.base)
	}
}

func mustBase64Pub(t *testing.T) string {
	t.Helper()
	return PublisherKey()
}

func TestNewDefaultClientUsesLANTDClientBypassingProxyForLAN(t *testing.T) {
	// 默认 client 对局域网 IP 直连（不走向 TestMain 注入的假代理），对非局域网域名走环境代理。
	_ = mustBase64Pub
	svc := New(Options{PublicKey: mustBase64Pub(t)})
	transport, ok := svc.client.Transport.(*http.Transport)
	if !ok {
		t.Fatalf("默认 client.Transport 类型 = %T，want *http.Transport", svc.client.Transport)
	}
	reqLAN, _ := http.NewRequest(http.MethodGet, "http://192.168.1.20:3000/x", nil)
	if u, err := transport.Proxy(reqLAN); err != nil || u != nil {
		t.Fatalf("局域网地址应绕过系统代理，Proxy = %v, err = %v", u, err)
	}
	reqLocal, _ := http.NewRequest(http.MethodGet, "http://lzxsvn:3000/x", nil)
	if u, err := transport.Proxy(reqLocal); err != nil || u != nil {
		t.Fatalf("无点内网主机名 lzxsvn 应绕过系统代理，Proxy = %v, err = %v", u, err)
	}
}

func TestGiteaSourceManifestHasClientSideRequestTimeoutDeadline(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(`{"version":"1.6.0","url":"https://updates.kacha.invalid/updates/kacha-1.6.0-windows-amd64.tar.gz","size":4,"signature2":"AAAA"}`))
	}))
	defer srv.Close()

	sawDeadline := false
	baseRT := srv.Client().Transport
	trackingClient := &http.Client{Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
		dl, ok := req.Context().Deadline()
		if ok && time.Until(dl) > 0 && time.Until(dl) <= 30*time.Second {
			sawDeadline = true
		}
		return baseRT.RoundTrip(req)
	})}
	src := newGiteaSource(srv.URL, trackingClient)
	rc, err := src.Manifest(context.Background(), false)
	if err != nil {
		t.Fatalf("Manifest: %v", err)
	}
	_ = rc.Close()
	if !sawDeadline {
		t.Fatal("客户端 Manifest 请求必须携带不超过 30s 的请求级超时 deadline")
	}
}
