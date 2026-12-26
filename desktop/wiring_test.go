package main

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"mime"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo"
	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/feedbackauth"
	"github.com/qinyuanj/kacha/desktop/internal/gateway"
	"github.com/qinyuanj/kacha/desktop/internal/shellapp"
	"github.com/qinyuanj/kacha/desktop/internal/storage"
	"github.com/qinyuanj/kacha/desktop/internal/updateservice"
)

func TestWiringThemeAndSecrets(t *testing.T) {
	root := t.TempDir()
	roots := dataroot.NewRoots(root)

	metaDir := filepath.Join(root, ".kacha")
	_ = os.MkdirAll(metaDir, 0o755)
	_ = os.WriteFile(filepath.Join(metaDir, "settings.json"), []byte(`{"theme":"dark"}`), 0o644)
	if got := startupTheme(root); got != mygo.ThemeDark {
		t.Fatalf("startupTheme(dark) = %v", got)
	}
	_ = os.WriteFile(filepath.Join(metaDir, "settings.json"), []byte(`{"theme":"system"}`), 0o644)
	if got := startupTheme(root); got != mygo.ThemeLight {
		t.Fatalf("startupTheme(system) = %v, want light", got)
	}

	gw := gateway.NewFollowing(roots)
	_ = gw.WriteApiKey("sk-wire-test")
	_ = gw.WriteApiKeyForSource("openai", "arbitrary-wire-byok-secret")
	fa := feedbackauth.New(feedbackauth.Config{RootFunc: roots.Current})
	found, foundBYOK := false, false
	for _, s := range collectDiagnosticSecrets(gw, fa) {
		if s == "sk-wire-test" {
			found = true
		}
		if s == "arbitrary-wire-byok-secret" {
			foundBYOK = true
		}
	}
	if !found || !foundBYOK {
		t.Fatalf("collectDiagnosticSecrets missing legacy=%v byok=%v", found, foundBYOK)
	}

	if reason := storageBusyReason(nil, gw); reason != "" {
		t.Fatalf("idle storageBusyReason = %q, want empty", reason)
	}

	// Active streaming download must block data-root migration via storageBusyReason.
	started := make(chan struct{}, 1)
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		flusher, _ := w.(http.Flusher)
		w.Header().Set("Content-Type", "video/mp4")
		_, _ = w.Write([]byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm', 0, 0, 2, 0, 'i', 's', 'o', 'm', 'm', 'p', '4', '1'})
		if flusher != nil {
			flusher.Flush()
		}
		started <- struct{}{}
		select {
		case <-r.Context().Done():
		case <-release:
		}
	}))
	defer func() {
		close(release)
		srv.Close()
	}()

	dlDone := make(chan gateway.DownloadOutcome, 1)
	go func() {
		dlDone <- gw.DownloadToFile(gateway.DownloadRequest{
			URL:        srv.URL + "/v.mp4",
			TargetPath: filepath.Join(root, "2026-12-11", "20261211T120000Z-wire0001", "result.mp4"),
			DownloadID: "wire-dl-1",
		})
	}()
	<-started
	storageSvc := storage.NewWithBusy(roots, filepath.Join(t.TempDir(), "state.json"), func() string {
		return storageBusyReason(nil, gw)
	})
	moveOut := storageSvc.Move(t.TempDir())
	gw.CancelDownload("wire-dl-1")
	<-dlDone
	if moveOut.OK || moveOut.Kind != "busy" {
		t.Fatalf("Move during active download = %+v, want busy", moveOut)
	}
}

func TestAssetProtocolVideoRange(t *testing.T) {
	root := t.TempDir()
	roots := dataroot.NewRoots(root)
	taskDir := filepath.Join(root, "2026-12-11", "20261211T120000Z-vidrange")
	if err := os.MkdirAll(taskDir, 0o755); err != nil {
		t.Fatal(err)
	}
	payload := append(
		[]byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm', 0, 0, 2, 0, 'i', 's', 'o', 'm', 'm', 'p', '4', '1'},
		bytes.Repeat([]byte("VIDEO-PAYLOAD-CHUNK!"), 8)...,
	)
	videoFile := filepath.Join(taskDir, "result.mp4")
	if err := os.WriteFile(videoFile, payload, 0o644); err != nil {
		t.Fatal(err)
	}

	handler := assetProtocolHandler(roots)
	urlPath := "/2026-12-11/20261211T120000Z-vidrange/result.mp4"

	// 1. Full GET returns 200, video/mp4 and Accept-Ranges: bytes
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, urlPath, nil))
	if rec.Code != http.StatusOK {
		t.Fatalf("full GET status = %d, want 200", rec.Code)
	}
	if ct := rec.Header().Get("Content-Type"); !strings.HasPrefix(ct, "video/mp4") {
		t.Fatalf("Content-Type = %q, want video/mp4", ct)
	}
	if ar := rec.Header().Get("Accept-Ranges"); ar != "bytes" {
		t.Fatalf("Accept-Ranges = %q, want bytes", ar)
	}
	if acao := rec.Header().Get("Access-Control-Allow-Origin"); acao != "*" {
		t.Fatalf("Access-Control-Allow-Origin = %q, want *", acao)
	}
	optRec := httptest.NewRecorder()
	handler.ServeHTTP(optRec, httptest.NewRequest(http.MethodOptions, urlPath, nil))
	if optRec.Code != http.StatusNoContent || optRec.Header().Get("Access-Control-Allow-Origin") != "*" {
		t.Fatalf("OPTIONS status=%d acao=%q", optRec.Code, optRec.Header().Get("Access-Control-Allow-Origin"))
	}
	if !bytes.Equal(rec.Body.Bytes(), payload) {
		t.Fatalf("full body len = %d, want %d", rec.Body.Len(), len(payload))
	}

	// 2. Leading Range returns 206 Partial Content with exact slice and Content-Range
	rangeReq := httptest.NewRequest(http.MethodGet, urlPath, nil)
	rangeReq.Header.Set("Range", "bytes=0-15")
	rangeRec := httptest.NewRecorder()
	handler.ServeHTTP(rangeRec, rangeReq)
	if rangeRec.Code != http.StatusPartialContent {
		t.Fatalf("Range 0-15 status = %d, want 206", rangeRec.Code)
	}
	if cr := rangeRec.Header().Get("Content-Range"); !strings.HasPrefix(cr, "bytes 0-15/") {
		t.Fatalf("Content-Range = %q, want bytes 0-15/...", cr)
	}
	if !bytes.Equal(rangeRec.Body.Bytes(), payload[:16]) {
		t.Fatalf("Range 0-15 body mismatch: got %x, want %x", rangeRec.Body.Bytes(), payload[:16])
	}

	// 3. Mid-stream seek Range returns exact byte slice
	seekReq := httptest.NewRequest(http.MethodGet, urlPath, nil)
	seekReq.Header.Set("Range", "bytes=24-63")
	seekRec := httptest.NewRecorder()
	handler.ServeHTTP(seekRec, seekReq)
	if seekRec.Code != http.StatusPartialContent {
		t.Fatalf("Range 24-63 status = %d, want 206", seekRec.Code)
	}
	if !bytes.Equal(seekRec.Body.Bytes(), payload[24:64]) {
		t.Fatalf("Range 24-63 body mismatch")
	}

	// 4. Out-of-bounds Range returns 416
	oobReq := httptest.NewRequest(http.MethodGet, urlPath, nil)
	oobReq.Header.Set("Range", "bytes=999999-")
	oobRec := httptest.NewRecorder()
	handler.ServeHTTP(oobRec, oobReq)
	if oobRec.Code != http.StatusRequestedRangeNotSatisfiable {
		t.Fatalf("OOB Range status = %d, want 416", oobRec.Code)
	}

	// 5. Missing video returns 404
	missRec := httptest.NewRecorder()
	handler.ServeHTTP(missRec, httptest.NewRequest(http.MethodGet, "/2026-12-11/missing/result.mp4", nil))
	if missRec.Code != http.StatusNotFound {
		t.Fatalf("missing GET status = %d, want 404", missRec.Code)
	}

	// 6. Multi-container video MIME registrations (.mp4, .mov, .webm, .mkv)
	for ext, wantPrefix := range map[string]string{
		".mp4":  "video/mp4",
		".mov":  "video/quicktime",
		".webm": "video/webm",
		".mkv":  "video/x-matroska",
	} {
		if got := mime.TypeByExtension(ext); !strings.HasPrefix(got, wantPrefix) {
			t.Fatalf("mime.TypeByExtension(%q) = %q, want prefix %q", ext, got, wantPrefix)
		}
	}

	// 7. Dynamic data-root switch serves files from the new root without re-registering the handler
	root2 := t.TempDir()
	switchedDir := filepath.Join(root2, "目录 空格")
	if err := os.MkdirAll(switchedDir, 0o755); err != nil {
		t.Fatal(err)
	}
	switchedBody := []byte("switched-root-payload")
	if err := os.WriteFile(filepath.Join(switchedDir, "图 片.txt"), switchedBody, 0o644); err != nil {
		t.Fatal(err)
	}
	roots.Switch(root2)
	switchRec := httptest.NewRecorder()
	handler.ServeHTTP(switchRec, httptest.NewRequest(http.MethodGet, "/%E7%9B%AE%E5%BD%95%20%E7%A9%BA%E6%A0%BC/%E5%9B%BE%20%E7%89%87.txt", nil))
	if switchRec.Code != http.StatusOK {
		t.Fatalf("switched root GET status = %d, want 200", switchRec.Code)
	}
	if !bytes.Equal(switchRec.Body.Bytes(), switchedBody) {
		t.Fatalf("switched root body = %q, want %q", switchRec.Body.Bytes(), switchedBody)
	}
	if acao := switchRec.Header().Get("Access-Control-Allow-Origin"); acao != "*" {
		t.Fatalf("switched root ACAO = %q, want *", acao)
	}
	oldRec := httptest.NewRecorder()
	handler.ServeHTTP(oldRec, httptest.NewRequest(http.MethodGet, urlPath, nil))
	if oldRec.Code != http.StatusNotFound {
		t.Fatalf("old root path after switch status = %d, want 404", oldRec.Code)
	}
}

type wiringUpdateBackend struct {
	mu          sync.Mutex
	enabled     bool
	src         mygo.UpdateSource
	installHook func(ctx context.Context, data []byte) error
}

func (b *wiringUpdateBackend) Enabled() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.enabled
}

func (b *wiringUpdateBackend) SetSource(src mygo.UpdateSource) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.src = src
}

func (b *wiringUpdateBackend) Check(ctx context.Context) (updateservice.UpdateCandidate, error) {
	b.mu.Lock()
	src := b.src
	b.mu.Unlock()
	rc, err := src.Manifest(ctx, false)
	if err != nil {
		return nil, err
	}
	raw, err := io.ReadAll(rc)
	_ = rc.Close()
	if err != nil {
		return nil, err
	}
	var m struct {
		Version string `json:"version"`
		URL     string `json:"url"`
		Notes   string `json:"notes"`
	}
	if err := json.Unmarshal(raw, &m); err != nil {
		return nil, err
	}
	return &wiringUpdateCandidate{version: m.Version, notes: m.Notes, url: m.URL, backend: b}, nil
}

func (b *wiringUpdateBackend) RolledBack() string { return "" }

type wiringUpdateCandidate struct {
	version string
	notes   string
	url     string
	backend *wiringUpdateBackend
}

func (c *wiringUpdateCandidate) Version() string { return c.version }
func (c *wiringUpdateCandidate) Notes() string   { return c.notes }
func (c *wiringUpdateCandidate) Install(ctx context.Context) error {
	c.backend.mu.Lock()
	src := c.backend.src
	hook := c.backend.installHook
	c.backend.mu.Unlock()
	rc, err := src.Open(ctx, c.url)
	if err != nil {
		return err
	}
	data, err := io.ReadAll(rc)
	_ = rc.Close()
	if err != nil {
		return err
	}
	if hook != nil {
		return hook(ctx, data)
	}
	return nil
}

func makeWiringTarGz(t *testing.T, name string, data []byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o644, Size: int64(len(data)), Typeflag: tar.TypeReg}); err != nil {
		t.Fatal(err)
	}
	if _, err := tw.Write(data); err != nil {
		t.Fatal(err)
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

func TestWiringUpdaterBusyBlocksMigrationAndAllowsReadyInstall(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	archive := makeWiringTarGz(t, "app.txt", bytes.Repeat([]byte("update-v2-"), 512))
	sum := sha256.Sum256(archive)
	stmt := fmt.Sprintf("mygo-update-file-2\napp app.kacha.desktop\nkind archive\ntarget windows-amd64\nversion 1.6.0\nfrom \nsha256 %x\n", sum[:])
	sig2 := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte(stmt)))

	firstChunk := make(chan struct{})
	allowRest := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/qinyuanj/kacha-cd/releases/download/latest/update-windows-amd64.json":
			w.Header().Set("Content-Type", "application/json")
			_ = json.NewEncoder(w).Encode(map[string]any{
				"version":    "1.6.0",
				"url":        "https://updates.kacha.invalid/updates/kacha-1.6.0-windows-amd64.tar.gz",
				"size":       len(archive),
				"notes":      "### 改进\n\n- 更新测试",
				"signature2": sig2,
			})
		case "/qinyuanj/kacha-cd/releases/download/v1.6.0/kacha-1.6.0-windows-amd64.tar.gz":
			half := len(archive) / 2
			_, _ = w.Write(archive[:half])
			if f, ok := w.(http.Flusher); ok {
				f.Flush()
			}
			close(firstChunk)
			select {
			case <-allowRest:
			case <-time.After(10 * time.Second):
			}
			_, _ = w.Write(archive[half:])
		default:
			http.NotFound(w, r)
		}
	}))
	defer srv.Close()

	baseDir := t.TempDir()
	oldRoot := filepath.Join(baseDir, "old")
	newRoot := filepath.Join(baseDir, "new")
	statePath := filepath.Join(baseDir, "shell-state.json")
	if err := os.MkdirAll(oldRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	roots := dataroot.NewRoots(oldRoot)

	backend := &wiringUpdateBackend{enabled: true}
	relaunchCount := 0
	updates := updateservice.New(updateservice.Options{
		Current:   "1.5.0",
		Roots:     roots,
		BaseURL:   srv.URL,
		PublicKey: base64.StdEncoding.EncodeToString(pub),
		Backend:   backend,
		Relaunch:  func() { relaunchCount++ },
	})
	shell := shellapp.NewFollowing("1.5.0", roots).WithUpdateEnabled(updates.Enabled)
	info, err := shell.Info()
	if err != nil || !info.Features.Update {
		t.Fatalf("updates.Enabled()==true 时 shell.Info().Features.Update 应为 true：info=%+v err=%v", info, err)
	}
	backend.mu.Lock()
	backend.enabled = false
	backend.mu.Unlock()
	if infoOff, err := shell.Info(); err != nil || infoOff.Features.Update {
		t.Fatalf("updates.Enabled()==false 时 shell.Info().Features.Update 必须随之变 false：info=%+v err=%v", infoOff, err)
	}
	backend.mu.Lock()
	backend.enabled = true
	backend.mu.Unlock()

	storageSvc := storage.NewWithBusy(roots, statePath, func() string {
		return storageBusyReason(nil, nil)
	})

	// Pause a real Move after it has claimed the root, before copying starts.
	pauseMove := func() func() {
		entered, resume := make(chan struct{}), make(chan struct{})
		paused := storage.NewWithBusy(roots, statePath, func() string {
			close(entered)
			<-resume
			return "test stops migration before copying"
		})
		done := make(chan storage.Outcome, 1)
		go func() { done <- paused.Move(newRoot) }()
		select {
		case <-entered:
		case <-time.After(5 * time.Second):
			t.Fatal("Move did not acquire the root")
		}
		finish := sync.OnceFunc(func() { close(resume); <-done })
		t.Cleanup(finish)
		return finish
	}
	resumeMove := pauseMove()
	updates.Check()
	deadline := time.Now().Add(5 * time.Second)
	for updates.Status().Phase == updateservice.PhaseChecking && time.Now().Before(deadline) {
		runtime.Gosched()
	}
	if snap := updates.Status(); snap.Phase != updateservice.PhaseError || !strings.Contains(snap.Error, "迁移") {
		t.Fatalf("migration owns the root; Check must not download: %+v", snap)
	}
	if _, err := os.Stat(filepath.Join(oldRoot, "更新")); !os.IsNotExist(err) {
		t.Fatalf("blocked Check touched update cache: %v", err)
	}
	resumeMove()

	updates.Check()
	<-firstChunk
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && updates.Status().Phase != updateservice.PhaseDownloading {
		time.Sleep(5 * time.Millisecond)
	}
	if updates.Status().Phase != updateservice.PhaseDownloading {
		t.Fatalf("期望进入 downloading，实际 %+v", updates.Status())
	}

	// downloading 阶段必须阻止数据根迁移。
	busyOut := storageSvc.Move(newRoot)
	if busyOut.OK || busyOut.Kind != "busy" || !strings.Contains(busyOut.Message, "下载应用更新") {
		t.Fatalf("更新下载中迁移必须被拦截：%#v", busyOut)
	}
	close(allowRest)

	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && updates.Status().Phase != updateservice.PhaseReady {
		time.Sleep(5 * time.Millisecond)
	}
	if updates.Status().Phase != updateservice.PhaseReady {
		t.Fatalf("期望进入 ready，实际 %+v", updates.Status())
	}
	resumeMove = pauseMove()
	if err := updates.Install(); err == nil || !strings.Contains(err.Error(), "迁移") {
		t.Fatalf("migration owns the root; Install must refuse: %v", err)
	}
	if snap := updates.Status(); snap.Phase != updateservice.PhaseReady || !snap.Installable {
		t.Fatalf("blocked Install must retain retryable cache: %+v", snap)
	}
	resumeMove()

	// ready 阶段允许迁移数据根。
	moveOut := storageSvc.Move(newRoot)
	if !moveOut.OK {
		t.Fatalf("ready 阶段迁移数据根必须成功：%#v", moveOut)
	}
	// 破坏旧数据根的缓存，证明 Install 走的是迁移后的新数据根。
	if err := os.WriteFile(filepath.Join(oldRoot, "更新", "kacha-1.6.0-windows-amd64.tar.gz"), []byte("corrupted-old"), 0o644); err != nil {
		t.Fatal(err)
	}

	// installing 阶段必须阻止数据根迁移。
	inInstall := make(chan struct{})
	finishInstall := make(chan struct{})
	var installedBytes []byte
	backend.mu.Lock()
	backend.installHook = func(_ context.Context, data []byte) error {
		installedBytes = data
		close(inInstall)
		<-finishInstall
		return nil
	}
	backend.mu.Unlock()

	installErrCh := make(chan error, 1)
	go func() { installErrCh <- updates.Install() }()
	<-inInstall
	if out := storageSvc.Move(filepath.Join(baseDir, "third")); out.OK || out.Kind != "busy" || !strings.Contains(out.Message, "安装应用更新") {
		close(finishInstall)
		t.Fatalf("installing 阶段必须拒绝迁移：%+v", out)
	}
	close(finishInstall)

	if err := <-installErrCh; err != nil {
		t.Fatalf("迁移后在新根继续 Install 应成功：%v", err)
	}
	if !bytes.Equal(installedBytes, archive) || relaunchCount != 1 {
		t.Fatalf("Install 读取字节或 Relaunch 次数异常：same=%v relaunch=%d", bytes.Equal(installedBytes, archive), relaunchCount)
	}

	// Check 或 Install 失败退出后均必须释放根占用，不能泄漏锁导致后续迁移永远被拒。
	failedDir := filepath.Join(baseDir, "after-error")
	srv.Close()
	updates.Check()
	deadline = time.Now().Add(5 * time.Second)
	for time.Now().Before(deadline) && updates.Status().Phase != updateservice.PhaseError {
		runtime.Gosched()
	}
	if snap := updates.Status(); snap.Phase != updateservice.PhaseError {
		t.Fatalf("关闭服务器后 Check 应进入 error：%+v", snap)
	}
	if out := storageSvc.Move(failedDir); !out.OK {
		t.Fatalf("Check 失败退出后必须释放占用，后续迁移应成功：%+v", out)
	}
}
