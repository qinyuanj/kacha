package updateservice

import (
	"bufio"
	"bytes"
	"context"
	"crypto/ed25519"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/httpclient/httpclienttest"
	"github.com/qinyuanj/kacha/desktop/internal/startupadmission"
	"github.com/qinyuanj/kacha/desktop/internal/startupgate"
)

// 本文件驱动真实 mygo.Updater（Check + SetSource + up.Install(ctx, nil) + RolledBack()）：
// 通过 -tags mygo_updates 与正式打包同名的 -ldflags 把测试公钥、packageIdentifier、版本与 feed 编进探针程序，
// 探针内部运行本包默认生产 Backend（不注入假的 Updater），并通过 loopback 控制口调用公开的 Check/Status/Install/Enabled。

var (
	realProbeOnce    sync.Once
	realProbeDir     string
	realProbeExe     string
	realProbeV2Exe   string
	realProbeErr     error
	realProbePubB64  string
	realProbePrivB64 string
)

func ensureRealProbeBuilt(t *testing.T) {
	t.Helper()
	realProbeOnce.Do(func() {
		dir, err := os.MkdirTemp("", "kacha-real-updater-probe-")
		if err != nil {
			realProbeErr = err
			return
		}
		realProbeDir = dir
		realProbeExe = filepath.Join(dir, "probe-bin.exe")
		realProbeV2Exe = filepath.Join(dir, "probe-bin-v2.exe")

		repoRoot, err := filepath.Abs(filepath.Join("..", "..", ".."))
		if err != nil {
			realProbeErr = err
			return
		}

		// AC5：通过已钉版 CLI `go tool mygo keygen` 在隔离临时目录生成临时密钥对，不触碰生产密钥、不回显私钥。
		keysDir := filepath.Join(dir, "keygen")
		kgCtx, kgCancel := context.WithTimeout(context.Background(), 2*time.Minute)
		defer kgCancel()
		kgCmd := exec.CommandContext(kgCtx, "go", "tool", "mygo", "keygen", "-o", keysDir)
		kgCmd.Dir = repoRoot
		kgCmd.Env = httpclienttest.ToolchainEnv(append(os.Environ(), "CGO_ENABLED=0"))
		if kgOut, err := kgCmd.CombinedOutput(); err != nil {
			realProbeErr = fmt.Errorf("调用已钉版 mygo keygen 生成临时密钥对失败：%w\n%s", err, kgOut)
			return
		}
		pubRaw, err := os.ReadFile(filepath.Join(keysDir, "mygo-update.pub"))
		if err != nil {
			realProbeErr = fmt.Errorf("读取临时 mygo-update.pub 失败：%w", err)
			return
		}
		privRaw, err := os.ReadFile(filepath.Join(keysDir, "mygo-update.key"))
		if err != nil {
			realProbeErr = fmt.Errorf("读取临时 mygo-update.key 失败：%w", err)
			return
		}
		pubText := strings.TrimSpace(string(pubRaw))
		privText := strings.TrimSpace(string(privRaw))
		pubBytes, err := base64.StdEncoding.DecodeString(pubText)
		if err != nil || len(pubBytes) != ed25519.PublicKeySize {
			realProbeErr = fmt.Errorf("mygo keygen 生成的公钥长度异常：len=%d err=%v", len(pubBytes), err)
			return
		}
		privBytes, err := base64.StdEncoding.DecodeString(privText)
		if err != nil || len(privBytes) != ed25519.PrivateKeySize {
			realProbeErr = fmt.Errorf("mygo keygen 生成的私钥长度异常：len=%d err=%v", len(privBytes), err)
			return
		}
		realProbePubB64 = pubText
		realProbePrivB64 = privText

		ctx, cancel := context.WithTimeout(context.Background(), 5*time.Minute)
		defer cancel()
		buildProbe := func(outExe, ver string) error {
			ldflags := strings.Join([]string{
				"-X github.com/egoist/mygo.packageUpdateFeed=https://updates.kacha.invalid/updates/update-windows-amd64.json",
				"-X github.com/egoist/mygo.packageUpdateKey=" + realProbePubB64,
				"-X github.com/egoist/mygo.packageUpdateTarget=windows-amd64",
				"-X github.com/egoist/mygo.packageIdentifier=" + statementApp,
				"-X github.com/egoist/mygo.packageVersion=" + ver,
			}, " ")
			cmd := exec.CommandContext(ctx, "go", "build", "-tags", "mygo_updates", "-o", outExe, "-ldflags", ldflags, "./desktop/internal/updateservice/testdata/updaterprobe")
			cmd.Dir = repoRoot
			cmd.Env = httpclienttest.ToolchainEnv(append(os.Environ(), "CGO_ENABLED=0"))
			out, err := cmd.CombinedOutput()
			if err != nil {
				return fmt.Errorf("编译真实 mygo.Updater 探针（%s）失败：%w\n%s", ver, err, out)
			}
			return nil
		}
		if err := buildProbe(realProbeExe, "1.5.0"); err != nil {
			realProbeErr = err
			return
		}
		if err := buildProbe(realProbeV2Exe, "1.6.0"); err != nil {
			realProbeErr = err
			return
		}
	})
	if realProbeErr != nil {
		t.Fatal(realProbeErr)
	}
}

func cleanupRealProbeSharedDir() {
	if realProbeDir != "" {
		_ = os.RemoveAll(realProbeDir)
	}
}

func signWithRealProbeKey(t *testing.T, archive []byte, version string) string {
	t.Helper()
	ensureRealProbeBuilt(t)
	rawPriv, err := base64.StdEncoding.DecodeString(realProbePrivB64)
	if err != nil {
		t.Fatal(err)
	}
	priv := ed25519.PrivateKey(rawPriv)
	s := sha256OfBytes(archive)
	stmt := fmt.Sprintf("mygo-update-file-2\napp app.kacha.desktop\nkind archive\ntarget windows-amd64\nversion %s\nfrom \nsha256 %x\n", version, s)
	return base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte(stmt)))
}

func sha256OfBytes(b []byte) []byte {
	return sha256Sum(b)
}

func realProbeSignStatement(t *testing.T, app, kind, target, version, from string, archive []byte) string {
	t.Helper()
	ensureRealProbeBuilt(t)
	rawPriv, _ := base64.StdEncoding.DecodeString(realProbePrivB64)
	priv := ed25519.PrivateKey(rawPriv)
	stmt := fmt.Sprintf("mygo-update-file-2\napp %s\nkind %s\ntarget %s\nversion %s\nfrom %s\nsha256 %x\n",
		app, kind, target, version, from, sha256OfBytes(archive))
	return base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte(stmt)))
}

type lockedStringBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedStringBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedStringBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type probeConfig struct {
	baseURL        string
	currentVersion string
	pubKeyOverride string
	devMode        bool
	markRolledBack string
	initialFiles   map[string]string // 默认含 app.txt = "installed-1.5.0"
	longTemp       bool
}

type probeInstance struct {
	t          *testing.T
	cmd        *exec.Cmd
	baseURL    string
	client     *http.Client
	installDir string
	dataRoot   string
	userData   string
	stderr     *lockedStringBuffer
	exited     chan error
}

func startProbeInstance(t *testing.T, cfg probeConfig) *probeInstance {
	t.Helper()
	ensureRealProbeBuilt(t)

	work := t.TempDir()
	installDir := filepath.Join(work, "install")
	dataRoot := filepath.Join(work, "data")
	userData := filepath.Join(work, "userdata")
	for _, d := range []string{installDir, dataRoot, userData} {
		if err := os.MkdirAll(d, 0o755); err != nil {
			t.Fatal(err)
		}
	}

	// 把探针可执行程序以正式应用名 Kacha.exe 放进隔离安装目录：框架 installTarget 就是这里。
	installExe := filepath.Join(installDir, "Kacha.exe")
	if err := os.Link(realProbeExe, installExe); err != nil {
		if err := copyFileBytes(realProbeExe, installExe); err != nil {
			t.Fatalf("放置探针 Kacha.exe 失败：%v", err)
		}
	}

	files := map[string]string{"app.txt": "installed-1.5.0"}
	for k, v := range cfg.initialFiles {
		files[k] = v
	}
	names := []string{"Kacha.exe"}
	for name, content := range files {
		p := filepath.Join(installDir, filepath.FromSlash(name))
		if err := os.MkdirAll(filepath.Dir(p), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(p, []byte(content), 0o644); err != nil {
			t.Fatal(err)
		}
		top := strings.Split(filepath.ToSlash(name), "/")[0]
		if !strings.HasSuffix(name, "/") && top != "Kacha.exe" {
			names = append(names, top)
		}
	}
	// 去重排序写 .mygo-files（顶层条目）。
	seenTop := map[string]bool{"Kacha.exe": true}
	listNames := []string{"Kacha.exe"}
	for _, n := range names {
		if !seenTop[n] {
			seenTop[n] = true
			listNames = append(listNames, n)
		}
	}
	// 排序保证稳定。
	sortStrings(listNames)
	var listBuilder strings.Builder
	for _, n := range listNames {
		listBuilder.WriteString(n)
		listBuilder.WriteByte('\n')
	}
	if err := os.WriteFile(filepath.Join(installDir, ".mygo-files"), []byte(listBuilder.String()), 0o644); err != nil {
		t.Fatal(err)
	}

	if cfg.markRolledBack != "" {
		if err := os.WriteFile(filepath.Join(userData, "mygo-rolled-back"), []byte(cfg.markRolledBack+"\n"), 0o644); err != nil {
			t.Fatal(err)
		}
	}

	current := cfg.currentVersion
	if current == "" {
		current = "1.5.0"
	}
	pubKey := realProbePubB64
	if cfg.pubKeyOverride != "" {
		pubKey = cfg.pubKeyOverride
	}

	env := filterEnv(os.Environ(), "MYGO_ENV", "MYGO_DEV", "MYGO_GENERATE")
	if !cfg.devMode {
		env = append(env, "MYGO_ENV=production")
	}
	env = append(env,
		"PROBE_USERDATA="+userData,
		"PROBE_DATA_ROOT="+dataRoot,
		"PROBE_BASE_URL="+cfg.baseURL,
		"PROBE_PUBKEY="+pubKey,
		"PROBE_CURRENT="+current,
	)
	if cfg.longTemp {
		segs := []string{work, "longtmp123"}
		for _, s := range []string{"a1111111", "b2222222", "c3333333", "d4444444", "e5555555", "f6666666", "g7777777", "h8888888", "i9999999", "j0000000", "k1111111", "l2222222"} {
			segs = append(segs, s)
		}
		lt := filepath.Join(segs...)
		if err := os.MkdirAll(lt, 0o755); err != nil {
			t.Fatal(err)
		}
		env = append(env, "TEMP="+lt, "TMP="+lt, "TMPDIR="+lt)
	}

	cmd := exec.Command(installExe)
	cmd.Dir = installDir
	cmd.Env = env
	stderrBuf := &lockedStringBuffer{}
	cmd.Stderr = stderrBuf
	stdoutPipe, err := cmd.StdoutPipe()
	if err != nil {
		t.Fatal(err)
	}
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}

	p := &probeInstance{
		t: t, cmd: cmd, client: &http.Client{Timeout: 30 * time.Second, Transport: &http.Transport{Proxy: nil}},
		installDir: installDir, dataRoot: dataRoot, userData: userData, stderr: stderrBuf, exited: make(chan error, 1),
	}
	go func() { p.exited <- cmd.Wait() }()

	t.Cleanup(func() {
		p.postRaw("/shutdown", nil)
		select {
		case <-p.exited:
		case <-time.After(5 * time.Second):
			_ = cmd.Process.Kill()
			<-p.exited
		}
	})

	lineCh := make(chan string, 1)
	go func() {
		br := bufio.NewReader(stdoutPipe)
		line, _ := br.ReadString('\n')
		lineCh <- strings.TrimSpace(line)
	}()
	select {
	case line := <-lineCh:
		if !strings.HasPrefix(line, "PROBE http://127.0.0.1:") {
			t.Fatalf("探针启动失败，stdout = %q, stderr = %s", line, stderrBuf.String())
		}
		p.baseURL = strings.TrimPrefix(line, "PROBE ")
	case <-time.After(30 * time.Second):
		t.Fatalf("探针启动超时，stderr = %s", stderrBuf.String())
	}
	return p
}

func (p *probeInstance) postRaw(path string, body any) []byte {
	p.t.Helper()
	var reader io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(http.MethodPost, p.baseURL+path, reader)
	if err != nil {
		p.t.Fatalf("构造探针请求失败：%v", err)
	}
	if body != nil {
		req.Header.Set("Content-Type", "application/json")
	}
	resp, err := p.client.Do(req)
	if err != nil {
		p.t.Fatalf("探针 %s 请求失败：%v\nstderr: %s", path, err, p.stderr.String())
	}
	defer func() { _ = resp.Body.Close() }()
	data, _ := io.ReadAll(resp.Body)
	return data
}

func (p *probeInstance) getJSON(t *testing.T, path string, out any) {
	t.Helper()
	resp, err := p.client.Get(p.baseURL + path)
	if err != nil {
		t.Fatalf("探针 GET %s 失败：%v", path, err)
	}
	defer func() { _ = resp.Body.Close() }()
	data, _ := io.ReadAll(resp.Body)
	if err := json.Unmarshal(data, out); err != nil {
		t.Fatalf("解析探针 %s 响应失败：%v body=%s", path, err, string(data))
	}
}

func (p *probeInstance) status(t *testing.T) Snapshot {
	t.Helper()
	var s Snapshot
	p.getJSON(t, "/status", &s)
	return s
}

func (p *probeInstance) enabled(t *testing.T) bool {
	t.Helper()
	var out struct {
		Enabled bool `json:"enabled"`
	}
	p.getJSON(t, "/enabled", &out)
	return out.Enabled
}

func (p *probeInstance) check(t *testing.T) {
	t.Helper()
	p.postRaw("/check", map[string]bool{})
}

func (p *probeInstance) install(t *testing.T) (bool, string) {
	t.Helper()
	raw := p.postRaw("/install", map[string]bool{})
	var out struct {
		OK    bool   `json:"ok"`
		Error string `json:"error"`
	}
	if err := json.Unmarshal(raw, &out); err != nil {
		t.Fatalf("解析 Install 响应失败：%v body=%s", err, string(raw))
	}
	return out.OK, out.Error
}

func (p *probeInstance) probeMeta(t *testing.T) map[string]any {
	t.Helper()
	var m map[string]any
	p.getJSON(t, "/probe", &m)
	return m
}

func (p *probeInstance) relaunchCount(t *testing.T) int {
	t.Helper()
	m := p.probeMeta(t)
	v, ok := m["relaunch_count"].(float64)
	if !ok {
		t.Fatalf("probe meta 缺 relaunch_count：%v", m)
	}
	return int(v)
}

func (p *probeInstance) waitReadyOrError(t *testing.T) Snapshot {
	t.Helper()
	var last Snapshot
	waitForProbe(t, 20*time.Second, "探针进入 ready 或 error", func() bool {
		last = p.status(t)
		return last.Phase == PhaseReady || last.Phase == PhaseError || last.Phase == PhaseUpToDate || last.Phase == PhaseDisabled
	})
	if last.Phase != PhaseReady {
		p.t.Logf("探针未到 ready：%+v stderr=%s", last, p.stderr.String())
	}
	return last
}

func waitForProbe(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("探针等待超时（%s）：%s", timeout, desc)
}

func copyFileBytes(src, dst string) error {
	b, err := os.ReadFile(src)
	if err != nil {
		return err
	}
	return os.WriteFile(dst, b, 0o755)
}

func filterEnv(env []string, keys ...string) []string {
	drop := map[string]bool{}
	for _, k := range keys {
		drop[k] = true
	}
	out := make([]string, 0, len(env))
	for _, kv := range env {
		k := strings.SplitN(kv, "=", 2)[0]
		if !drop[strings.ToUpper(k)] {
			out = append(out, kv)
		}
	}
	return out
}

func sortStrings(s []string) {
	for i := 1; i < len(s); i++ {
		for j := i; j > 0 && s[j] < s[j-1]; j-- {
			s[j], s[j-1] = s[j-1], s[j]
		}
	}
}

func readInstallFile(t *testing.T, installDir, name string) string {
	t.Helper()
	b, err := os.ReadFile(filepath.Join(installDir, filepath.FromSlash(name)))
	if err != nil {
		t.Fatalf("读取安装目录文件 %s 失败：%v", name, err)
	}
	return string(b)
}

func TestRealMyGoUpdaterTwoStageFlowInstallsFromLocalCacheAndRelaunches(t *testing.T) {
	archive := makeTarGz(t, map[string][]byte{
		"Kacha.exe":    []byte("new-kacha-exe-v2-binary"),
		"app.txt":      []byte("version-1.6.0-application-payload"),
		"resource.txt": []byte("added-by-update"),
	})
	sig2 := signWithRealProbeKey(t, archive, "1.6.0")
	fx := newGiteaFixture(t, "1.6.0", archive, sig2)

	p := startProbeInstance(t, probeConfig{baseURL: fx.base()})
	// 预置历史缓存文件，验证 ready 后清理。
	seedUpdateCacheFiles(t, p.dataRoot, "kacha-setup-1.5.0-amd64.exe", "kacha-setup-1.5.0-amd64.exe.sig", "kacha-1.0.0-windows-amd64.tar.gz.part")

	if !p.enabled(t) {
		t.Fatalf("真实 mygo.Updater 在生产模式且安装目录可写时应 Enabled：meta=%v", p.probeMeta(t))
	}
	if !p.probeMeta(t)["framework_enabled"].(bool) {
		t.Fatal("框架 mygo.Updater.Enabled() 应为 true")
	}

	firstChunk := make(chan struct{})
	allowRest := make(chan struct{})
	fx.mu.Lock()
	fx.onArchive = func(w http.ResponseWriter, _ *http.Request) {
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
	}
	fx.mu.Unlock()

	p.check(t)
	<-firstChunk
	// 预下载中途必须处于 downloading、已写入 .part 且安装目录完全未被改动。
	var snap Snapshot
	waitForProbe(t, 10*time.Second, "探针进入 downloading 且已有进度", func() bool {
		snap = p.status(t)
		if readInstallFile(t, p.installDir, "app.txt") != "installed-1.5.0" {
			p.t.Fatalf("预下载阶段修改了安装目录 app.txt！")
		}
		return snap.Phase == PhaseDownloading && snap.Downloaded > 0 && snap.Downloaded < int64(len(archive))
	})
	if _, err := os.Stat(filepath.Join(p.dataRoot, "更新", "kacha-1.6.0-windows-amd64.tar.gz.part")); err != nil {
		t.Fatalf("预下载中途应存在 .part 临时文件：%v", err)
	}
	close(allowRest)

	waitForProbe(t, 20*time.Second, "探针到达 ready", func() bool {
		snap = p.status(t)
		if readInstallFile(t, p.installDir, "app.txt") != "installed-1.5.0" {
			p.t.Fatalf("预下载/ready 阶段修改了安装目录 app.txt！")
		}
		return snap.Phase == PhaseReady || snap.Phase == PhaseError
	})
	if snap.Phase != PhaseReady {
		t.Fatalf("期望到达 ready：snap=%+v stderr=%s", snap, p.stderr.String())
	}
	if !snap.Verified || !snap.Installable || snap.Version != "1.6.0" || snap.Downloaded != int64(len(archive)) {
		t.Fatalf("ready 快照字段不符：%+v", snap)
	}

	cachePath := filepath.Join(p.dataRoot, "更新", "kacha-1.6.0-windows-amd64.tar.gz")
	cachedBytes, err := os.ReadFile(cachePath)
	if err != nil || !bytes.Equal(cachedBytes, archive) {
		t.Fatalf("缓存归档未正确落在 <数据根>/更新/：err=%v", err)
	}
	// 历史缓存清理：只剩当前待装归档。
	entries, _ := os.ReadDir(filepath.Join(p.dataRoot, "更新"))
	if len(entries) != 1 || entries[0].Name() != "kacha-1.6.0-windows-amd64.tar.gz" {
		t.Fatalf("ready 后历史缓存未清理：%v", entries)
	}
	// ready 时仍不能产生 .mygo-previous（尚未替换）。
	if _, err := os.Stat(filepath.Join(p.installDir, ".mygo-previous")); !os.IsNotExist(err) {
		t.Fatal("ready 阶段就替换了安装目录")
	}

	// 安装阶段：远端归档服务改为 500（若 Install 重新联网下载必失败），同时核对归档请求计数不变。
	fx.mu.Lock()
	fx.onArchive = func(w http.ResponseWriter, r *http.Request) {
		http.Error(w, "must not download remotely on Install", http.StatusInternalServerError)
	}
	fx.mu.Unlock()
	_, archiveHitsBefore := fx.counts()

	ok, errText := p.install(t)
	if !ok {
		t.Fatalf("真实框架本地安装失败：%s stderr=%s", errText, p.stderr.String())
	}
	_, archiveHitsAfter := fx.counts()
	if archiveHitsAfter != archiveHitsBefore {
		t.Fatalf("Install 不应再从 HTTP 下载归档（必须经 SetSource.Open 读本地缓存），请求增加 %d", archiveHitsAfter-archiveHitsBefore)
	}

	// 真实框架原子替换生效 + 保留 .mygo-previous 回滚备份。
	if got := readInstallFile(t, p.installDir, "app.txt"); got != "version-1.6.0-application-payload" {
		t.Fatalf("安装目录 app.txt 未替换为新版内容：%q", got)
	}
	if got := readInstallFile(t, p.installDir, "Kacha.exe"); got != "new-kacha-exe-v2-binary" {
		t.Fatalf("安装目录 Kacha.exe 未原子替换：%q", got)
	}
	if got := readInstallFile(t, p.installDir, "resource.txt"); got != "added-by-update" {
		t.Fatalf("新资源文件未安装：%q", got)
	}
	if got := readInstallFile(t, p.installDir, ".mygo-previous/app.txt"); got != "installed-1.5.0" {
		t.Fatalf("框架未保留上一版本回滚备份 app.txt：%q", got)
	}
	if _, err := os.Stat(cachePath); !os.IsNotExist(err) {
		t.Fatal("安装成功后缓存归档未删除")
	}
	if got := p.relaunchCount(t); got != 1 {
		t.Fatalf("成功后 Relaunch 回调应触发 1 次，got %d", got)
	}
}

func TestRealMyGoUpdaterDevModeDisabledAligns(t *testing.T) {
	archive := makeTarGz(t, map[string][]byte{"app.txt": []byte("v2")})
	fx := newGiteaFixture(t, "1.6.0", archive, signWithRealProbeKey(t, archive, "1.6.0"))
	p := startProbeInstance(t, probeConfig{baseURL: fx.base(), devMode: true})

	if !p.probeMeta(t)["is_dev"].(bool) {
		t.Fatal("devMode 探针的 mygo.IsDev() 应为 true")
	}
	if p.probeMeta(t)["framework_enabled"].(bool) || p.enabled(t) {
		t.Fatal("开发模式下真实 mygo.Updater.Enabled() 与 Service.Enabled() 都必须为 false")
	}
	if s := p.status(t); s.Phase != PhaseDisabled {
		t.Fatalf("开发模式下 Status().Phase = %q, want disabled", s.Phase)
	}
	p.check(t)
	if mh, _ := fx.counts(); mh != 0 {
		t.Fatalf("不可用时 Check 不应请求清单，manifestHits=%d", mh)
	}
	if ok, _ := p.install(t); ok {
		t.Fatal("不可用时 Install 必须返回失败")
	}
}

func TestRealMyGoUpdaterNegativeChainRefusesReadyAndNeverReplaces(t *testing.T) {
	goodArchive := makeTarGz(t, map[string][]byte{"app.txt": []byte("genuine-signed-archive")})

	cases := map[string]struct {
		setup            func(fx *giteaFixture) (pubOverride string)
		checkErrContains string
	}{
		"tampered_archive": {setup: func(fx *giteaFixture) string {
			fx.archiveBody = append([]byte(nil), fx.archiveBody...)
			fx.archiveBody[len(fx.archiveBody)-3] ^= 0x40
			return ""
		}},
		"truncated_archive": {setup: func(fx *giteaFixture) string {
			fx.archiveBody = fx.archiveBody[:len(fx.archiveBody)/2]
			return ""
		}},
		"wrong_key_signature2": {setup: func(fx *giteaFixture) string {
			k := newTestKey(fx.t)
			fx.sig2 = k.signArchive(goodArchive, "1.6.0")
			return ""
		}},
		"missing_signature2": {setup: func(fx *giteaFixture) string {
			fx.omitSig2 = true
			return ""
		}, checkErrContains: "signature2"},
		"wrong_public_key_option": {setup: func(fx *giteaFixture) string {
			other := newTestKey(fx.t)
			return other.keyText()
		}},
		"wrong_from_declaration": {setup: func(fx *giteaFixture) string {
			fx.sig2 = realProbeSignStatement(fx.t, "app.kacha.desktop", "archive", "windows-amd64", "1.6.0", "1.5.0", goodArchive)
			return ""
		}},
		"wrong_target_declaration": {setup: func(fx *giteaFixture) string {
			fx.sig2 = realProbeSignStatement(fx.t, "app.kacha.desktop", "archive", "darwin-arm64", "1.6.0", "", goodArchive)
			return ""
		}},
		"space_padded_signature2": {setup: func(fx *giteaFixture) string {
			fx.sig2 = " " + fx.sig2 + " "
			return ""
		}},
	}

	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			fx := newGiteaFixture(t, "1.6.0", goodArchive, signWithRealProbeKey(t, goodArchive, "1.6.0"))
			fx.mu.Lock()
			pubOverride := tc.setup(fx)
			fx.mu.Unlock()

			p := startProbeInstance(t, probeConfig{baseURL: fx.base(), pubKeyOverride: pubOverride})
			p.check(t)
			var snap Snapshot
			waitForProbe(t, 15*time.Second, "到达 PhaseError", func() bool {
				snap = p.status(t)
				if snap.Phase == PhaseReady {
					t.Fatalf("%s 绝不可进入 ready", name)
				}
				return snap.Phase == PhaseError
			})
			if snap.Verified || snap.Installable || snap.Error == "" || snap.PageURL == "" {
				t.Fatalf("拒绝快照字段错误：%+v", snap)
			}
			if tc.checkErrContains != "" && !strings.Contains(snap.Error, tc.checkErrContains) {
				t.Fatalf("错误信息应包含 %q：%q", tc.checkErrContains, snap.Error)
			}
			if name == "missing_signature2" {
				if _, ah := fx.counts(); ah != 0 {
					t.Fatal("缺 signature2 应在框架 Check 阶段拒绝，不应下载归档")
				}
			}

			if ok, errText := p.install(t); ok || errText == "" {
				t.Fatalf("拒绝后 Install 必须返回明确错误：ok=%v err=%q", ok, errText)
			}
			if got := readInstallFile(t, p.installDir, "app.txt"); got != "installed-1.5.0" {
				t.Fatalf("安装目录被改动：app.txt=%q", got)
			}
			if _, err := os.Stat(filepath.Join(p.installDir, ".mygo-previous")); !os.IsNotExist(err) {
				t.Fatal("拒绝的更新不得启动替换（不应产生 .mygo-previous）")
			}
			if entries, err := os.ReadDir(filepath.Join(p.dataRoot, "更新")); err == nil {
				for _, e := range entries {
					t.Fatalf("失败后 <数据根>/更新/ 不应残留文件：%s", e.Name())
				}
			}
			if p.relaunchCount(t) != 0 {
				t.Fatal("拒绝的更新绝不能触发 Relaunch")
			}
		})
	}
}

func TestRealMyGoUpdaterLockedTargetFileRollsBackInPlaceAndRetries(t *testing.T) {
	if runtime.GOOS != "windows" {
		t.Skip("Windows 文件占用 Rename 失败语义")
	}
	archive := makeTarGz(t, map[string][]byte{
		"Kacha.exe":      []byte("exe-v2"),
		"aaa.txt":        []byte("new-aaa"),
		"app.txt":        []byte("new-app"),
		"zzz-locked.txt": []byte("new-locked"),
	})
	sig2 := signWithRealProbeKey(t, archive, "1.6.0")
	fx := newGiteaFixture(t, "1.6.0", archive, sig2)

	p := startProbeInstance(t, probeConfig{
		baseURL: fx.base(),
		initialFiles: map[string]string{
			"aaa.txt":        "old-aaa",
			"zzz-locked.txt": "old-locked",
		},
	})
	// 预下载阶段安装目录即使有文件被占用也能下载到 ready。
	p.postRaw("/lock", map[string]string{"name": "zzz-locked.txt"})
	p.check(t)
	if s := p.waitReadyOrError(t); s.Phase != PhaseReady {
		t.Fatalf("预下载应不受目标安装文件占用影响而到达 ready：%+v", s)
	}

	// 第一次 Install：zzz-locked.txt 被打开句柄锁住，框架原子替换中途失败并原地回退。
	ok, errText := p.install(t)
	if ok || errText == "" {
		t.Fatalf("文件占用时 Install 必须返回错误：ok=%v err=%q", ok, errText)
	}
	if p.relaunchCount(t) != 0 {
		t.Fatal("替换失败绝不能触发 Relaunch")
	}
	// 原地回退：已替换的 aaa.txt 与 app.txt 必须恢复旧字节。
	if got := readInstallFile(t, p.installDir, "aaa.txt"); got != "old-aaa" {
		t.Fatalf("替换失败后 aaa.txt 未原地回退：%q", got)
	}
	if got := readInstallFile(t, p.installDir, "app.txt"); got != "installed-1.5.0" {
		t.Fatalf("替换失败后 app.txt 未原地回退：%q", got)
	}
	if got := readInstallFile(t, p.installDir, "zzz-locked.txt"); got != "old-locked" {
		t.Fatalf("zzz-locked.txt 被改动：%q", got)
	}
	// 安装目录不留 .old- 残留文件。
	entries, _ := os.ReadDir(p.installDir)
	for _, e := range entries {
		if strings.Contains(e.Name(), ".old-") {
			t.Fatalf("原地回退后安装目录残留临时旧文件：%s", e.Name())
		}
	}
	snap := p.status(t)
	if snap.Phase != PhaseReady || !snap.Installable || snap.Error == "" || snap.PageURL == "" {
		t.Fatalf("本地缓存仍完好时应回到可重试状态并给出错误与手动下载入口：%+v", snap)
	}

	// 解除占用后重试成功并 Relaunch。
	p.postRaw("/unlock", map[string]string{})
	ok2, errText2 := p.install(t)
	if !ok2 {
		t.Fatalf("解除占用后重试 Install 必须成功：%s stderr=%s", errText2, p.stderr.String())
	}
	if got := readInstallFile(t, p.installDir, "aaa.txt"); got != "new-aaa" {
		t.Fatalf("重试后 aaa.txt = %q", got)
	}
	if got := readInstallFile(t, p.installDir, "app.txt"); got != "new-app" {
		t.Fatalf("重试后 app.txt = %q", got)
	}
	if got := p.relaunchCount(t); got != 1 {
		t.Fatalf("重试成功后 Relaunch 次数 = %d, want 1", got)
	}
}

func TestRealMyGoUpdaterRolledBackMarkerAndSkipBadVersion(t *testing.T) {
	archiveBad := makeTarGz(t, map[string][]byte{"app.txt": []byte("bad-1.6.0")})
	fx := newGiteaFixture(t, "1.6.0", archiveBad, signWithRealProbeKey(t, archiveBad, "1.6.0"))

	p := startProbeInstance(t, probeConfig{baseURL: fx.base(), markRolledBack: "1.6.0"})

	// 真实 mygo.Updater.RolledBack() 读取标记后应把标记改写为 "<ver>\ntold\n"。
	markerBytes, err := os.ReadFile(filepath.Join(p.userData, "mygo-rolled-back"))
	if err != nil || strings.TrimSpace(string(markerBytes)) != "1.6.0\ntold" {
		t.Fatalf("框架 RolledBack 标记未按框架格式更新为 told：%q err=%v", string(markerBytes), err)
	}

	// 脱敏诊断日志落盘且不含路径。
	var logData []byte
	waitForProbe(t, 5*time.Second, "回滚诊断日志异步落盘", func() bool {
		var readErr error
		logData, readErr = os.ReadFile(filepath.Join(p.dataRoot, "diagnostics.log.jsonl"))
		return readErr == nil && strings.Contains(string(logData), "1.6.0") && strings.Contains(strings.ToLower(string(logData)), "rollback")
	})
	home, _ := os.UserHomeDir()
	if home != "" && strings.Contains(string(logData), home) {
		t.Fatalf("诊断日志包含用户主目录路径：%s", string(logData))
	}

	snap := p.status(t)
	if !strings.Contains(snap.Error, "已自动恢复") || !strings.Contains(snap.Error, "1.6.0") {
		t.Fatalf("状态未提示已自动恢复到上一版本：%+v", snap)
	}

	// 服务器仍提供坏版本 1.6.0：框架 skipsUpdate 与本服务双重拦截，绝不再下载/安装。
	p.check(t)
	waitForProbe(t, 10*time.Second, "坏版本检查结束", func() bool {
		s := p.status(t)
		return s.Phase != PhaseChecking && s.Phase != PhaseDownloading
	})
	if _, ah := fx.counts(); ah != 0 {
		t.Fatalf("坏版本不得重新下载，archiveHits=%d", ah)
	}
	if s := p.status(t); s.Installable || s.Phase == PhaseReady {
		t.Fatalf("坏版本不得进入可安装：%+v", s)
	}
	if ok, _ := p.install(t); ok {
		t.Fatal("坏版本 Install 不得成功")
	}

	// 更高修复版 1.7.0 不被跳过，仍能正常下载到 ready。
	archiveFixed := makeTarGz(t, map[string][]byte{"app.txt": []byte("good-1.7.0")})
	fx.mu.Lock()
	fx.version = "1.7.0"
	fx.archiveBody = archiveFixed
	fx.size = int64(len(archiveFixed))
	fx.sig2 = signWithRealProbeKey(t, archiveFixed, "1.7.0")
	fx.mu.Unlock()
	p.check(t)
	s2 := p.waitReadyOrError(t)
	if s2.Phase != PhaseReady || s2.Version != "1.7.0" {
		t.Fatalf("坏版本之后的更高修复版 1.7.0 应能正常进入 ready：%+v", s2)
	}
}

func TestRealMyGoUpdaterLongTempStillInstallsAndRelaunches(t *testing.T) {
	archive := makeTarGz(t, map[string][]byte{"app.txt": []byte("long-temp-v2")})
	fx := newGiteaFixture(t, "1.6.0", archive, signWithRealProbeKey(t, archive, "1.6.0"))
	p := startProbeInstance(t, probeConfig{baseURL: fx.base(), longTemp: true})

	p.check(t)
	s := p.waitReadyOrError(t)
	if s.Phase != PhaseReady {
		t.Fatalf("长 TEMP 下预下载到 ready 失败：%+v stderr=%s", s, p.stderr.String())
	}
	ok, errText := p.install(t)
	if !ok {
		t.Fatalf("长 TEMP 下安装失败：%s", errText)
	}
	if p.relaunchCount(t) != 1 || readInstallFile(t, p.installDir, "app.txt") != "long-temp-v2" {
		t.Fatal("长 TEMP 下替换或 Relaunch 回调未生效")
	}
}

// TestRealMyGoUpdaterFirstStartCrashRollsBackWithoutLockConflict 端到端实证 AC7 真实多进程回滚交接：
// 新版探针（含完整 mygo.App.Run() + WhenReady 拿 MyGo 单实例锁、Windows named mutex、数据根写锁）
// 在首窗显示前硬崩溃 -> 再次启动进入 judgeUpdatedStart() 时零锁持有，自动恢复旧版 1.5.0、拉起恢复进程并 os.Exit(0)
// -> 恢复出的旧版 1.5.0 进程无锁冲突拿到全部三把锁，消费 RolledBack()、异步落盘脱敏诊断日志、跳过坏版并放行更高修复版。
func TestRealMyGoUpdaterFirstStartCrashRollsBackWithoutLockConflict(t *testing.T) {
	ensureRealProbeBuilt(t)
	v2ExeBytes, err := os.ReadFile(realProbeV2Exe)
	if err != nil {
		t.Fatalf("读取新版探针二进制失败：%v", err)
	}
	archiveV2 := makeTarGz(t, map[string][]byte{
		"Kacha.exe": v2ExeBytes,
		"app.txt":   []byte("installed-1.6.0-crashing"),
	})
	sigV2 := signWithRealProbeKey(t, archiveV2, "1.6.0")

	for _, tc := range []struct {
		name     string
		longTemp bool
	}{
		{name: "short_temp", longTemp: false},
		{name: "long_temp_no_8dot3", longTemp: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fx := newGiteaFixture(t, "1.6.0", archiveV2, sigV2)
			work := t.TempDir()
			installDir := filepath.Join(work, "install")
			dataRoot := filepath.Join(work, "data")
			userData := filepath.Join(work, "userdata")
			for _, d := range []string{installDir, dataRoot, userData} {
				if err := os.MkdirAll(d, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			installExe := filepath.Join(installDir, "Kacha.exe")
			if err := copyFileBytes(realProbeExe, installExe); err != nil {
				t.Fatalf("布置旧版 Kacha.exe 失败：%v", err)
			}
			if err := os.WriteFile(filepath.Join(installDir, "app.txt"), []byte("installed-1.5.0"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, ".mygo-files"), []byte("Kacha.exe\napp.txt\n"), 0o644); err != nil {
				t.Fatal(err)
			}

			urlFile := filepath.Join(work, "probe-url.json")
			crashMarker := filepath.Join(work, "crash-marker.json")
			uniqueID := fmt.Sprintf("kacha-rb-%s-%d", tc.name, time.Now().UnixNano())
			appName := "KachaProbe-" + uniqueID
			identifier := "app.kacha.probe." + uniqueID

			baseEnv := filterEnv(os.Environ(), "MYGO_ENV", "MYGO_DEV", "MYGO_GENERATE", "TEMP", "TMP", "TMPDIR")
			baseEnv = append(baseEnv,
				"MYGO_ENV=production",
				"PROBE_APP_RUN=1",
				"PROBE_APP_NAME="+appName,
				"PROBE_IDENTIFIER="+identifier,
				"PROBE_USERDATA="+userData,
				"PROBE_DATA_ROOT="+dataRoot,
				"PROBE_BASE_URL="+fx.base(),
				"PROBE_PUBKEY="+realProbePubB64,
				"PROBE_URL_FILE="+urlFile,
				"PROBE_CRASH_ON_VERSION=1.6.0",
				"PROBE_CRASH_MARKER="+crashMarker,
			)
			if tc.longTemp {
				segs := []string{work, "longtmp123"}
				for _, s := range []string{"a1111111", "b2222222", "c3333333", "d4444444", "e5555555", "f6666666", "g7777777", "h8888888", "i9999999", "j0000000", "k1111111", "l2222222"} {
					segs = append(segs, s)
				}
				lt := filepath.Join(segs...)
				if err := os.MkdirAll(lt, 0o755); err != nil {
					t.Fatal(err)
				}
				baseEnv = append(baseEnv, "TEMP="+lt, "TMP="+lt, "TMPDIR="+lt)
			} else {
				shortTmp := filepath.Join(work, "tmp")
				if err := os.MkdirAll(shortTmp, 0o755); err != nil {
					t.Fatal(err)
				}
				baseEnv = append(baseEnv, "TEMP="+shortTmp, "TMP="+shortTmp, "TMPDIR="+shortTmp)
			}

			httpClient := &http.Client{Timeout: 30 * time.Second, Transport: &http.Transport{Proxy: nil}}
			type probeURLInfo struct {
				URL     string `json:"url"`
				Version string `json:"version"`
				PID     int    `json:"pid"`
			}
			readURLFile := func() (probeURLInfo, bool) {
				b, err := os.ReadFile(urlFile)
				if err != nil {
					return probeURLInfo{}, false
				}
				var info probeURLInfo
				if err := json.Unmarshal(b, &info); err != nil || info.URL == "" {
					return probeURLInfo{}, false
				}
				return info, true
			}
			shutdownURL := func(info probeURLInfo) {
				if info.URL != "" {
					req, _ := http.NewRequest(http.MethodPost, info.URL+"/shutdown", nil)
					if resp, err := httpClient.Do(req); err == nil {
						_ = resp.Body.Close()
					}
				}
				if info.PID > 0 {
					if proc, err := os.FindProcess(info.PID); err == nil {
						time.Sleep(150 * time.Millisecond)
						_ = proc.Kill()
						_, _ = proc.Wait()
					}
				}
			}

			// 阶段 1：启动旧版 1.5.0（App.Run + WhenReady 拿三把锁），预下载并安装真实 1.6.0 崩溃探针。
			cmdV1 := exec.Command(installExe)
			cmdV1.Dir = installDir
			cmdV1.Env = baseEnv
			stderrV1 := &lockedStringBuffer{}
			cmdV1.Stderr = stderrV1
			if err := cmdV1.Start(); err != nil {
				t.Fatalf("启动旧版 1.5.0 失败：%v", err)
			}
			var v1WaitErr error
			v1Exited := make(chan struct{})
			go func() {
				v1WaitErr = cmdV1.Wait()
				close(v1Exited)
			}()
			t.Cleanup(func() {
				select {
				case <-v1Exited:
				default:
					_ = cmdV1.Process.Kill()
					select {
					case <-v1Exited:
					case <-time.After(5 * time.Second):
					}
				}
			})

			var v1Info probeURLInfo
			waitForProbe(t, 20*time.Second, "旧版 1.5.0 启动并发布控制端口", func() bool {
				var ok bool
				v1Info, ok = readURLFile()
				return ok
			})
			if v1Info.Version != "1.5.0" {
				t.Fatalf("阶段 1 版本 = %q, want 1.5.0 (stderr=%s)", v1Info.Version, stderrV1.String())
			}
			v1Client := &probeInstance{t: t, baseURL: v1Info.URL, client: httpClient, installDir: installDir, dataRoot: dataRoot, userData: userData, stderr: stderrV1}
			v1Client.check(t)
			if snap := v1Client.waitReadyOrError(t); snap.Phase != PhaseReady || snap.Version != "1.6.0" {
				t.Fatalf("旧版 1.5.0 预下载 1.6.0 失败：%+v stderr=%s", snap, stderrV1.String())
			}
			if ok, errText := v1Client.install(t); !ok {
				t.Fatalf("安装 1.6.0 失败：%s stderr=%s", errText, stderrV1.String())
			}
			if got := readInstallFile(t, installDir, "app.txt"); got != "installed-1.6.0-crashing" {
				t.Fatalf("安装后 app.txt 未切到 1.6.0：%q", got)
			}
			if got := readInstallFile(t, installDir, ".mygo-previous/app.txt"); got != "installed-1.5.0" {
				t.Fatalf("安装后未保留 1.5.0 备份：%q", got)
			}
			v1Client.postRaw("/shutdown", nil)
			select {
			case <-v1Exited:
				if v1WaitErr != nil {
					t.Fatalf("旧版 1.5.0 退出异常：%v stderr=%s", v1WaitErr, stderrV1.String())
				}
			case <-time.After(15 * time.Second):
				t.Fatalf("等待旧版 1.5.0 退出超时，stderr=%s", stderrV1.String())
			}

			// 阶段 2：启动已替换的新版 1.6.0 -> judgeUpdatedStart 标记 started -> WhenReady 首窗前硬崩溃(exit 42)。
			_ = os.Remove(urlFile)
			_ = os.Remove(crashMarker)
			cmdCrash := exec.Command(installExe)
			cmdCrash.Dir = installDir
			cmdCrash.Env = baseEnv
			stderrCrash := &lockedStringBuffer{}
			cmdCrash.Stderr = stderrCrash
			crashErr := cmdCrash.Run()
			var exitErr *exec.ExitError
			if !errors.As(crashErr, &exitErr) || exitErr.ExitCode() != 42 {
				t.Fatalf("新版 1.6.0 首启应以模拟崩溃退出码 42 结束，实际 err=%v stderr=%s", crashErr, stderrCrash.String())
			}
			if _, err := os.Stat(crashMarker); err != nil {
				t.Fatalf("新版 1.6.0 未按预期进入 WhenReady 崩溃点：%v stderr=%s", err, stderrCrash.String())
			}
			markBeforeRestore := readInstallFile(t, installDir, ".mygo-previous/update")
			if !strings.Contains(markBeforeRestore, "1.6.0") || !strings.Contains(markBeforeRestore, "started") {
				t.Fatalf("首启崩溃后 .mygo-previous/mark 应记录 started，实际：%q", markBeforeRestore)
			}

			// 阶段 3：崩后再次启动 Kacha.exe（仍是坏版 1.6.0）-> 启动准入分流到待回滚分支 ->
			// 零正式锁交接给框架 judgeUpdatedStart() 恢复 1.5.0、拉起恢复进程并 os.Exit(0)。
			_ = os.Remove(urlFile)
			var restoredInfo probeURLInfo
			trackedRestoredPID := 0
			t.Cleanup(func() { shutdownURL(restoredInfo) })

			cmdRecover := exec.Command(installExe)
			cmdRecover.Dir = installDir
			cmdRecover.Env = baseEnv
			stderrRecover := &lockedStringBuffer{}
			cmdRecover.Stderr = stderrRecover
			if err := cmdRecover.Run(); err != nil {
				t.Fatalf("坏版二次启动触发回滚应返回退出码 0，实际 err=%v stderr=%s", err, stderrRecover.String())
			}

			// 恢复出的旧版 1.5.0 进程必须零锁冲突通过 RequestSingleInstanceLock + named mutex + AcquireRootGuard 并发布控制口。
			// 一发现恢复孙进程 PID 立即登记到 trackedRestoredPID，保证后续任何断言失败都会 Kill + Wait 回收。
			waitForProbe(t, 20*time.Second, "恢复出来的旧版 1.5.0 进程无锁冲突就绪", func() bool {
				info, ok := readURLFile()
				if !ok || info.PID <= 0 {
					return false
				}
				restoredInfo = info
				if trackedRestoredPID == 0 {
					trackedRestoredPID = info.PID
					pid := info.PID
					t.Cleanup(func() {
						if proc, findErr := os.FindProcess(pid); findErr == nil {
							_ = proc.Kill()
							_, _ = proc.Wait()
						}
					})
				}
				return true
			})
			if restoredInfo.Version != "1.5.0" {
				t.Fatalf("恢复进程版本 = %q, want 1.5.0 (stderrRecover=%s)", restoredInfo.Version, stderrRecover.String())
			}
			if got := readInstallFile(t, installDir, "app.txt"); got != "installed-1.5.0" {
				t.Fatalf("恢复后安装目录 app.txt = %q, want installed-1.5.0", got)
			}
			if _, err := os.Stat(filepath.Join(installDir, ".mygo-previous")); !os.IsNotExist(err) {
				t.Fatalf("恢复完成后 .mygo-previous 应已移除：%v", err)
			}

			// 确认框架 mygo-rolled-back 已被消费改写为 "<ver>\ntold"。
			markerBytes, err := os.ReadFile(filepath.Join(userData, "mygo-rolled-back"))
			if err != nil || strings.TrimSpace(string(markerBytes)) != "1.6.0\ntold" {
				t.Fatalf("恢复进程未消费 mygo-rolled-back 标记：%q err=%v", string(markerBytes), err)
			}

			restoredClient := &probeInstance{t: t, baseURL: restoredInfo.URL, client: httpClient, installDir: installDir, dataRoot: dataRoot, userData: userData, stderr: stderrRecover}
			snap := restoredClient.status(t)
			if snap.Phase != PhaseError || !strings.Contains(snap.Error, "已自动恢复") || !strings.Contains(snap.Error, "1.6.0") || snap.PageURL == "" {
				t.Fatalf("恢复进程 Status 未立即提示回滚或缺少手动下载页：%+v", snap)
			}

			// 异步脱敏诊断日志落盘且不含用户主目录路径。
			var logData []byte
			waitForProbe(t, 5*time.Second, "恢复进程异步写入脱敏诊断日志", func() bool {
				var readErr error
				logData, readErr = os.ReadFile(filepath.Join(dataRoot, "diagnostics.log.jsonl"))
				return readErr == nil && strings.Contains(string(logData), "1.6.0") && strings.Contains(string(logData), "update_rollback")
			})
			home, _ := os.UserHomeDir()
			if home != "" && strings.Contains(string(logData), home) {
				t.Fatalf("诊断日志包含用户主目录路径：%s", string(logData))
			}

			// 服务器仍挂坏版 1.6.0：不得再下载、不得进入 ready、不得安装。
			_, hitsBefore := fx.counts()
			restoredClient.check(t)
			waitForProbe(t, 10*time.Second, "恢复进程检查坏版结束", func() bool {
				s := restoredClient.status(t)
				return s.Phase != PhaseChecking && s.Phase != PhaseDownloading
			})
			_, hitsAfter := fx.counts()
			if hitsAfter != hitsBefore {
				t.Fatalf("坏版 1.6.0 不得重新下载，archiveHits 增加 %d", hitsAfter-hitsBefore)
			}
			if s := restoredClient.status(t); s.Phase == PhaseReady || s.Installable {
				t.Fatalf("坏版 1.6.0 不得进入可安装状态：%+v", s)
			}
			if ok, _ := restoredClient.install(t); ok {
				t.Fatal("坏版 1.6.0 Install 不得成功")
			}

			// 发布更高修复版 1.7.0：恢复进程正常下载到 ready。
			archiveFixed := makeTarGz(t, map[string][]byte{"app.txt": []byte("fixed-1.7.0")})
			fx.mu.Lock()
			fx.version = "1.7.0"
			fx.archiveBody = archiveFixed
			fx.size = int64(len(archiveFixed))
			fx.sig2 = signWithRealProbeKey(t, archiveFixed, "1.7.0")
			fx.mu.Unlock()
			restoredClient.check(t)
			s2 := restoredClient.waitReadyOrError(t)
			if s2.Phase != PhaseReady || s2.Version != "1.7.0" || !s2.Installable {
				t.Fatalf("更高修复版 1.7.0 应正常进入 ready：%+v", s2)
			}

			// 干净关闭恢复进程并确认锁已释放（同一数据根可再次拿到写锁）。
			restoredClient.postRaw("/shutdown", nil)
			waitForProbe(t, 10*time.Second, "恢复进程退出并释放数据根写锁", func() bool {
				g, err := dataroot.AcquireRootGuard(dataRoot)
				if err != nil {
					return false
				}
				_ = g.Release()
				return true
			})
			restoredInfo = probeURLInfo{} // 已正常退出，Cleanup 无需再杀。
		})
	}
}

// lifecycleCmd 持有用 *os.File 承接标准输出的子进程：Wait 只等进程本体退出，
// 不会因派生子进程/WebView2 继承 stderr 管道写端而卡死。
type lifecycleCmd struct {
	cmd        *exec.Cmd
	stderrPath string
	files      []*os.File
	done       chan struct{}
	waitErr    error
}

func startLifecycleCmd(t *testing.T, exe, dir string, env []string) *lifecycleCmd {
	t.Helper()
	workTmp, err := os.MkdirTemp("", "kacha-proc-log-")
	if err != nil {
		t.Fatal(err)
	}
	stdoutF, err := os.OpenFile(filepath.Join(workTmp, "stdout.log"), os.O_CREATE|os.O_TRUNC|os.O_RDWR, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	stderrF, err := os.OpenFile(filepath.Join(workTmp, "stderr.log"), os.O_CREATE|os.O_TRUNC|os.O_RDWR, 0o644)
	if err != nil {
		t.Fatal(err)
	}
	cmd := exec.Command(exe)
	cmd.Dir = dir
	cmd.Env = env
	cmd.Stdout = stdoutF
	cmd.Stderr = stderrF
	if err := cmd.Start(); err != nil {
		_ = stdoutF.Close()
		_ = stderrF.Close()
		_ = os.RemoveAll(workTmp)
		t.Fatal(err)
	}
	lc := &lifecycleCmd{cmd: cmd, stderrPath: stderrF.Name(), files: []*os.File{stdoutF, stderrF}, done: make(chan struct{})}
	go func() {
		lc.waitErr = cmd.Wait()
		close(lc.done)
	}()
	t.Cleanup(func() {
		lc.killAndWait(5 * time.Second)
		for _, f := range lc.files {
			_ = f.Close()
		}
		_ = os.RemoveAll(workTmp)
	})
	return lc
}

func (lc *lifecycleCmd) stderrText() string {
	b, _ := os.ReadFile(lc.stderrPath)
	return string(b)
}

func (lc *lifecycleCmd) wait(timeout time.Duration) error {
	select {
	case <-lc.done:
		return lc.waitErr
	case <-time.After(timeout):
		return fmt.Errorf("timeout waiting for pid %d; stderr=%s", lc.cmd.Process.Pid, lc.stderrText())
	}
}

func (lc *lifecycleCmd) exitedNow() bool {
	select {
	case <-lc.done:
		return true
	default:
		return false
	}
}

func (lc *lifecycleCmd) killAndWait(timeout time.Duration) {
	if lc.exitedNow() {
		return
	}
	_ = lc.cmd.Process.Kill()
	select {
	case <-lc.done:
	case <-time.After(timeout):
	}
}

func seedPreviousBackupFixture(t *testing.T, installDir, oldVersion, newVersion string, oldExeBytes []byte, started bool) {
	t.Helper()
	prev := filepath.Join(installDir, ".mygo-previous")
	if err := os.MkdirAll(prev, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(prev, "Kacha.exe"), oldExeBytes, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(prev, "app.txt"), []byte("installed-"+oldVersion), 0o644); err != nil {
		t.Fatal(err)
	}
	mark := newVersion + "\nfrom " + oldVersion + "\n"
	if started {
		mark += "started\n"
	}
	if err := os.WriteFile(filepath.Join(prev, "update"), []byte(mark), 0o644); err != nil {
		t.Fatal(err)
	}
}

// TestRealMyGoUpdaterRejectedStartDoesNotConfirmFirstStart 验证正式准入在 App.Run() 前拒启时不触发首启标记：
// 在同身份占位（含无门历史 91d843a 风格及仅原生锁 854a679 风格）存在时，
// 带 .mygo-previous/update（started=false）的新版候选经生产准入直接退出 0，
// .mygo-previous/update 不含 started、未创建 started.lock、无 .mygo-previous.old-*、不改 shell-state.json；
// 占位退出后再启同一候选：不回滚、健康展示首窗并清除 .mygo-previous、无 mygo-rolled-back。
func TestRealMyGoUpdaterRejectedStartDoesNotConfirmFirstStart(t *testing.T) {
	ensureRealProbeBuilt(t)
	httpClient := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil}}

	for _, tc := range []struct {
		name          string
		longTemp      bool
		occupantStyle string
	}{
		{name: "short_temp_91d843a_native_and_mutex", longTemp: false, occupantStyle: "native-and-mutex"},
		{name: "short_temp_854a679_native_only", longTemp: false, occupantStyle: "native-only"},
		{name: "long_temp_no_8dot3_91d843a_native_and_mutex", longTemp: true, occupantStyle: "native-and-mutex"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			work := t.TempDir()
			installDir := filepath.Join(work, "candidate-install")
			userData := filepath.Join(work, "candidate-userdata")
			dataRoot := filepath.Join(work, "candidate-data")
			for _, d := range []string{installDir, userData, dataRoot} {
				if err := os.MkdirAll(d, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			candExe := filepath.Join(installDir, "Kacha.exe")
			if err := copyFileBytes(realProbeV2Exe, candExe); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, "app.txt"), []byte("installed-1.6.0"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, ".mygo-files"), []byte("Kacha.exe\napp.txt\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			const expectedMark = "1.6.0\nfrom 1.5.0\n"
			seedPreviousBackupFixture(t, installDir, "1.5.0", "1.6.0", mustReadFile(t, realProbeExe), false)

			statePath := dataroot.StatePath(userData)
			if err := dataroot.Remember(statePath, dataRoot, ""); err != nil {
				t.Fatal(err)
			}
			oldTime := time.Now().Add(-time.Hour).Truncate(time.Second)
			if err := os.Chtimes(statePath, oldTime, oldTime); err != nil {
				t.Fatal(err)
			}
			stateBefore := mustReadFile(t, statePath)
			stateInfoBefore, err := os.Stat(statePath)
			if err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(dataRoot, "sentinel.txt"), []byte("keep-me"), 0o644); err != nil {
				t.Fatal(err)
			}

			suffix := fmt.Sprint(time.Now().UnixNano())
			appName := "KachaReject-" + suffix
			identifier := "app.kacha.probe.reject." + suffix

			// 同身份占位进程（历史风格，不感知 startupgate）。
			occUserData := filepath.Join(work, "occ-userdata")
			occData := filepath.Join(work, "occ-data")
			occURL := filepath.Join(work, "occ-url.json")
			occEnv := probeBaseEnv(work, tc.longTemp,
				"PROBE_APP_RUN=1",
				"PROBE_APP_NAME="+appName,
				"PROBE_IDENTIFIER="+identifier,
				"PROBE_USERDATA="+occUserData,
				"PROBE_DATA_ROOT="+occData,
				"PROBE_BASE_URL=http://127.0.0.1:1",
				"PROBE_PUBKEY="+realProbePubB64,
				"PROBE_URL_FILE="+occURL,
				"PROBE_LEGACY_OCCUPANT="+tc.occupantStyle,
			)
			occInstallDir := filepath.Join(work, "occ-install")
			if err := os.MkdirAll(occInstallDir, 0o755); err != nil {
				t.Fatal(err)
			}
			occExe := filepath.Join(occInstallDir, "Kacha.exe")
			if err := copyFileBytes(realProbeExe, occExe); err != nil {
				t.Fatal(err)
			}
			occLc := startLifecycleCmd(t, occExe, occInstallDir, occEnv)
			waitForProbe(t, 20*time.Second, "占位实例发布控制端口", func() bool {
				_, err := os.Stat(occURL)
				return err == nil
			})
			occInfo := readProbeURLJSON(t, occURL)

			candURLFile := filepath.Join(work, "cand-url.json")
			candShownFile := filepath.Join(work, "cand-shown.json")
			candEnv := probeBaseEnv(work, tc.longTemp,
				"PROBE_APP_RUN=1",
				"PROBE_CREATE_WINDOW=1",
				"PROBE_APP_NAME="+appName,
				"PROBE_IDENTIFIER="+identifier,
				"PROBE_USERDATA="+userData,
				"PROBE_DATA_ROOT="+dataRoot,
				"PROBE_BASE_URL=http://127.0.0.1:1",
				"PROBE_PUBKEY="+realProbePubB64,
				"PROBE_URL_FILE="+candURLFile,
				"PROBE_WINDOW_SHOWN_FILE="+candShownFile,
			)
			candLc := startLifecycleCmd(t, candExe, installDir, candEnv)
			if err := candLc.wait(25 * time.Second); err != nil {
				t.Fatalf("被拒候选应在 25 秒内退出：%v stderr=%s", err, candLc.stderrText())
			}
			if candLc.waitErr != nil {
				t.Fatalf("被拒候选退出码应为 0，实际 err=%v stderr=%s", candLc.waitErr, candLc.stderrText())
			}
			if _, err := os.Stat(candURLFile); !os.IsNotExist(err) {
				t.Fatalf("被拒候选不应发布控制端口或建首窗：err=%v", err)
			}
			if got := readInstallFile(t, installDir, ".mygo-previous/update"); got != expectedMark {
				t.Fatalf("被拒候选不得改写 .mygo-previous/update（不得写 started）：got=%q want=%q", got, expectedMark)
			}
			if _, err := os.Stat(filepath.Join(installDir, ".mygo-previous", "started.lock")); !os.IsNotExist(err) {
				t.Fatalf("被拒候选不得创建 started.lock：err=%v", err)
			}
			assertNoPreviousOldDirs(t, installDir)

			stateAfter := mustReadFile(t, statePath)
			stateInfoAfter, err := os.Stat(statePath)
			if err != nil {
				t.Fatal(err)
			}
			if string(stateAfter) != string(stateBefore) || !stateInfoAfter.ModTime().Equal(stateInfoBefore.ModTime()) {
				t.Fatalf("被拒候选不得改写 shell-state.json")
			}
			if got := readInstallFile(t, dataRoot, "sentinel.txt"); got != "keep-me" {
				t.Fatalf("被拒候选不得触碰数据根文件：%q", got)
			}
			if entries, err := os.ReadDir(dataRoot); err != nil || len(entries) != 1 {
				t.Fatalf("被拒候选不得在数据根新增文件：entries=%v err=%v", entries, err)
			}

			// 关闭占位实例并确认其干净退出释放全部锁。
			occClient := &probeInstance{t: t, baseURL: occInfo.URL, client: httpClient, stderr: &lockedStringBuffer{}}
			occClient.postRaw("/shutdown", nil)
			if err := occLc.wait(15 * time.Second); err != nil || occLc.waitErr != nil {
				t.Fatalf("占位实例未正常退出：err=%v waitErr=%v stderr=%s", err, occLc.waitErr, occLc.stderrText())
			}

			// 占位退出后再启同一候选：不回滚、健康展示首窗并清除 .mygo-previous、无 mygo-rolled-back。
			cand2URL := filepath.Join(work, "cand-active-url.json")
			cand2Env := probeBaseEnv(work, tc.longTemp,
				"PROBE_APP_RUN=1",
				"PROBE_CREATE_WINDOW=1",
				"PROBE_APP_NAME="+appName,
				"PROBE_IDENTIFIER="+identifier,
				"PROBE_USERDATA="+userData,
				"PROBE_DATA_ROOT="+dataRoot,
				"PROBE_BASE_URL=http://127.0.0.1:1",
				"PROBE_PUBKEY="+realProbePubB64,
				"PROBE_URL_FILE="+cand2URL,
				"PROBE_WINDOW_SHOWN_FILE="+candShownFile,
			)
			_ = os.Remove(candShownFile)
			cand2Lc := startLifecycleCmd(t, candExe, installDir, cand2Env)
			waitForProbe(t, 30*time.Second, "占位释放后候选健康启动并展示首窗", func() bool {
				_, e1 := os.Stat(cand2URL)
				_, e2 := os.Stat(candShownFile)
				return e1 == nil && e2 == nil
			})
			cand2Info := readProbeURLJSON(t, cand2URL)
			if cand2Info.Version != "1.6.0" {
				t.Fatalf("再启同一候选应保持版本 1.6.0 而非回滚，实际=%+v", cand2Info)
			}
			cand2Client := &probeInstance{t: t, baseURL: cand2Info.URL, client: httpClient, stderr: &lockedStringBuffer{}}
			snap := cand2Client.status(t)
			if snap.Current != "1.6.0" || snap.Error != "" {
				t.Fatalf("再启候选应健康处于 1.6.0 且无错误：%+v", snap)
			}
			waitForProbe(t, 15*time.Second, ".mygo-previous 被首窗确认移除", func() bool {
				_, err := os.Stat(filepath.Join(installDir, ".mygo-previous"))
				return os.IsNotExist(err)
			})
			if got := readInstallFile(t, installDir, "app.txt"); got != "installed-1.6.0" {
				t.Fatalf("再启后安装目录版本被错误回滚：%q", got)
			}
			if _, err := os.Stat(filepath.Join(userData, "mygo-rolled-back")); !os.IsNotExist(err) {
				t.Fatalf("正常首启成功不应产生 mygo-rolled-back：err=%v", err)
			}
			cand2Client.postRaw("/shutdown", nil)
			if err := cand2Lc.wait(15 * time.Second); err != nil || cand2Lc.waitErr != nil {
				t.Fatalf("再启候选未正常退出：err=%v waitErr=%v stderr=%s", err, cand2Lc.waitErr, cand2Lc.stderrText())
			}
		})
	}
}

// TestRealMyGoUpdaterDevOccupiedSharedRootRejectsBeforeAdmissionAndRollback 验证开发版/正式版共享实际数据根保护：
// Kacha Dev 占用共享根时，带 started=false 的正式版候选在 App.Run() 前拒启退出 6，不写 started、不建/不改目录与状态文件；
// Kacha Dev 退出后再启正式版健康首启确认。
func TestRealMyGoUpdaterDevOccupiedSharedRootRejectsBeforeAdmissionAndRollback(t *testing.T) {
	ensureRealProbeBuilt(t)
	httpClient := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil}}

	for _, tc := range []struct {
		name     string
		longTemp bool
	}{
		{name: "short_temp", longTemp: false},
		{name: "long_temp_no_8dot3", longTemp: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			work := t.TempDir()
			installDir := filepath.Join(work, "prod-install")
			candUserData := filepath.Join(work, "prod-userdata")
			devUserData := filepath.Join(work, "dev-userdata")
			sharedRoot := filepath.Join(work, "shared-root")
			for _, d := range []string{installDir, candUserData, devUserData, sharedRoot} {
				if err := os.MkdirAll(d, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			candExe := filepath.Join(installDir, "Kacha.exe")
			if err := copyFileBytes(realProbeV2Exe, candExe); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, "app.txt"), []byte("installed-1.6.0"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, ".mygo-files"), []byte("Kacha.exe\napp.txt\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			const expectedMark = "1.6.0\nfrom 1.5.0\n"
			seedPreviousBackupFixture(t, installDir, "1.5.0", "1.6.0", mustReadFile(t, realProbeExe), false)
			if err := os.WriteFile(filepath.Join(sharedRoot, "sentinel.txt"), []byte("dev-owns"), 0o644); err != nil {
				t.Fatal(err)
			}

			suffix := fmt.Sprint(time.Now().UnixNano())
			devAppName := startupadmission.DevAppName + "-" + suffix
			devAppID := startupadmission.DevAppIdentifier + "." + suffix
			prodAppName := startupadmission.AppName + "-" + suffix
			prodAppID := startupadmission.AppIdentifier + "." + suffix
			// 1. 启动 Kacha Dev 持有共享数据根。
			devURL := filepath.Join(work, "dev-url.json")
			devEnv := probeBaseEnv(work, tc.longTemp,
				"PROBE_APP_RUN=1",
				"PROBE_APP_NAME="+devAppName,
				"PROBE_IDENTIFIER="+devAppID,
				"PROBE_USERDATA="+devUserData,
				"PROBE_DATA_ROOT="+sharedRoot,
				"PROBE_BASE_URL=http://127.0.0.1:1",
				"PROBE_PUBKEY="+realProbePubB64,
				"PROBE_URL_FILE="+devURL,
			)
			// 使用独立目录副本运行 Dev，避免与正式候选共用 exe 路径触发 RunningImageCurrent 误判。
			devInstall := filepath.Join(work, "dev-install")
			if err := os.MkdirAll(devInstall, 0o755); err != nil {
				t.Fatal(err)
			}
			devExe := filepath.Join(devInstall, "Kacha.exe")
			if err := copyFileBytes(realProbeExe, devExe); err != nil {
				t.Fatal(err)
			}
			devLc := startLifecycleCmd(t, devExe, devInstall, devEnv)
			waitForProbe(t, 20*time.Second, "Kacha Dev 启动并持有共享根", func() bool {
				_, err := os.Stat(devURL)
				return err == nil
			})
			devInfo := readProbeURLJSON(t, devURL)

			// 2. 正式版候选 shell-state.json 指向同一共享实际根。
			statePath := dataroot.StatePath(candUserData)
			if err := dataroot.Remember(statePath, sharedRoot, ""); err != nil {
				t.Fatal(err)
			}
			oldTime := time.Now().Add(-time.Hour).Truncate(time.Second)
			_ = os.Chtimes(statePath, oldTime, oldTime)
			stateBefore := mustReadFile(t, statePath)
			stateInfoBefore, err := os.Stat(statePath)
			if err != nil {
				t.Fatal(err)
			}

			candURL := filepath.Join(work, "prod-url.json")
			candEnv := probeBaseEnv(work, tc.longTemp,
				"PROBE_APP_RUN=1",
				"PROBE_CREATE_WINDOW=1",
				"PROBE_APP_NAME="+prodAppName,
				"PROBE_IDENTIFIER="+prodAppID,
				"PROBE_USERDATA="+candUserData,
				"PROBE_BASE_URL=http://127.0.0.1:1",
				"PROBE_PUBKEY="+realProbePubB64,
				"PROBE_URL_FILE="+candURL,
			)
			candLc := startLifecycleCmd(t, candExe, installDir, candEnv)
			waitErr := candLc.wait(20 * time.Second)
			if exitCode := exitCodeOf(waitErr); exitCode != 6 {
				t.Fatalf("共享根被占用时期望退出码 6，实际 exitCode=%d err=%v stderr=%s", exitCode, waitErr, candLc.stderrText())
			}
			if got := readInstallFile(t, installDir, ".mygo-previous/update"); got != expectedMark {
				t.Fatalf("拒启候选不得写 started：got=%q want=%q", got, expectedMark)
			}
			if _, err := os.Stat(filepath.Join(installDir, ".mygo-previous", "started.lock")); !os.IsNotExist(err) {
				t.Fatalf("拒启候选不得创建 started.lock：err=%v", err)
			}
			assertNoPreviousOldDirs(t, installDir)
			stateAfter := mustReadFile(t, statePath)
			stateInfoAfter, err := os.Stat(statePath)
			if err != nil {
				t.Fatal(err)
			}
			if string(stateAfter) != string(stateBefore) || !stateInfoAfter.ModTime().Equal(stateInfoBefore.ModTime()) {
				t.Fatalf("被拒候选不得修改 shell-state.json")
			}
			if _, err := os.Stat(filepath.Join(candUserData, "data")); !os.IsNotExist(err) {
				t.Fatalf("被拒候选不得创建默认目标数据根目录：err=%v", err)
			}
			if got := readInstallFile(t, sharedRoot, "sentinel.txt"); got != "dev-owns" {
				t.Fatalf("共享根 sentinel 不应被改动：%q", got)
			}

			// 3. 关闭 Kacha Dev 后再启正式版候选：健康首启确认。
			(&probeInstance{t: t, baseURL: devInfo.URL, client: httpClient}).postRaw("/shutdown", nil)
			if err := devLc.wait(15 * time.Second); err != nil || devLc.waitErr != nil {
				t.Fatalf("Kacha Dev 未正常退出：err=%v waitErr=%v stderr=%s", err, devLc.waitErr, devLc.stderrText())
			}

			candShown := filepath.Join(work, "prod-shown.json")
			cand2Env := append(append([]string(nil), candEnv...), "PROBE_WINDOW_SHOWN_FILE="+candShown)
			cand2Lc := startLifecycleCmd(t, candExe, installDir, cand2Env)
			waitForProbe(t, 30*time.Second, "Kacha Dev 释放根后正式版候选健康启动并展示首窗", func() bool {
				_, e1 := os.Stat(candURL)
				_, e2 := os.Stat(candShown)
				return e1 == nil && e2 == nil
			})
			candInfo := readProbeURLJSON(t, candURL)
			if candInfo.Version != "1.6.0" {
				t.Fatalf("正式版候选启动版本异常：%+v", candInfo)
			}
			candClient := &probeInstance{t: t, baseURL: candInfo.URL, client: httpClient, stderr: &lockedStringBuffer{}}
			waitForProbe(t, 15*time.Second, "正式版候选 .mygo-previous 已清除", func() bool {
				_, err := os.Stat(filepath.Join(installDir, ".mygo-previous"))
				return os.IsNotExist(err)
			})
			if _, err := os.Stat(filepath.Join(candUserData, "mygo-rolled-back")); !os.IsNotExist(err) {
				t.Fatalf("正式版正常首启后不应有 mygo-rolled-back：err=%v", err)
			}
			candClient.postRaw("/shutdown", nil)
			if err := cand2Lc.wait(15 * time.Second); err != nil || cand2Lc.waitErr != nil {
				t.Fatalf("正式版候选未正常退出：err=%v waitErr=%v stderr=%s", err, cand2Lc.waitErr, cand2Lc.stderrText())
			}
		})
	}
}

// TestRealMyGoUpdaterLegacyRestoredBinaryWithoutStartupGateHandoff 验证崩后恢复不认识 startupgate 的历史旧版：
// .mygo-previous 中放置无 startupgate、在 App.Run() 前无重试直拿原生锁 + 两把 named mutex 的 1.5.0 历史二进制模式，
// 覆盖单崩恢复与两坏版同时争门恢复：坏版退出 0、失效排队坏版命中 RunningImageCurrent 拦截退出 0、
// 历史恢复版零锁冲突就绪并消费 mygo-rolled-back，最后正常退出 0。
func TestRealMyGoUpdaterLegacyRestoredBinaryWithoutStartupGateHandoff(t *testing.T) {
	ensureRealProbeBuilt(t)
	httpClient := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil}}

	for _, scenario := range []string{"single_crash", "two_bad_queued"} {
		for _, tempMode := range []struct {
			name     string
			longTemp bool
		}{
			{name: "short_temp", longTemp: false},
			{name: "long_temp_no_8dot3", longTemp: true},
		} {
			t.Run(scenario+"/"+tempMode.name, func(t *testing.T) {
				work := t.TempDir()
				installDir := filepath.Join(work, "install")
				userData := filepath.Join(work, "userdata")
				dataRoot := filepath.Join(work, "data")
				for _, d := range []string{installDir, userData, dataRoot} {
					if err := os.MkdirAll(d, 0o755); err != nil {
						t.Fatal(err)
					}
				}
				candExe := filepath.Join(installDir, "Kacha.exe")
				if err := copyFileBytes(realProbeV2Exe, candExe); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(installDir, "app.txt"), []byte("installed-1.6.0-bad"), 0o644); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(installDir, ".mygo-files"), []byte("Kacha.exe\napp.txt\n"), 0o644); err != nil {
					t.Fatal(err)
				}
				seedPreviousBackupFixture(t, installDir, "1.5.0", "1.6.0", mustReadFile(t, realProbeExe), true)

				suffix := fmt.Sprint(time.Now().UnixNano())
				appName := "KachaLegacyRestore-" + suffix
				identifier := "app.kacha.probe.legacy." + suffix
				urlFile := filepath.Join(work, "active-url.json")
				shownFile := filepath.Join(work, "window-shown.json")

				extraBase := []string{
					"PROBE_APP_RUN=1",
					"PROBE_CREATE_WINDOW=1",
					"PROBE_APP_NAME=" + appName,
					"PROBE_IDENTIFIER=" + identifier,
					"PROBE_USERDATA=" + userData,
					"PROBE_DATA_ROOT=" + dataRoot,
					"PROBE_BASE_URL=http://127.0.0.1:1",
					"PROBE_PUBKEY=" + realProbePubB64,
					"PROBE_URL_FILE=" + urlFile,
					"PROBE_WINDOW_SHOWN_FILE=" + shownFile,
					// 只有恢复后真正运行在 1.5.0 的二进制才走无 startupgate、无重试的历史旧版生命周期。
					"PROBE_LEGACY_BEHAVIOR_VERSIONS=1.5.0",
				}

				var badPIDs []int
				if scenario == "single_crash" {
					lc := startLifecycleCmd(t, candExe, installDir, probeBaseEnv(work, tempMode.longTemp, extraBase...))
					if err := lc.wait(30 * time.Second); err != nil || lc.waitErr != nil {
						t.Fatalf("触发恢复的坏版进程应退出 0：err=%v waitErr=%v stderr=%s", err, lc.waitErr, lc.stderrText())
					}
					badPIDs = append(badPIDs, lc.cmd.Process.Pid)
				} else {
					holdGate, err := startupgate.Acquire(identifier, appName)
					if err != nil {
						t.Fatal(err)
					}
					defer holdGate.Release()

					p1Before := filepath.Join(work, "p1-before-gate")
					p2Before := filepath.Join(work, "p2-before-gate")
					p1Env := append(probeBaseEnv(work, tempMode.longTemp, extraBase...), "PROBE_BEFORE_GATE_FILE="+p1Before)
					p2Env := append(probeBaseEnv(work, tempMode.longTemp, extraBase...), "PROBE_BEFORE_GATE_FILE="+p2Before)
					p1 := startLifecycleCmd(t, candExe, installDir, p1Env)
					p2 := startLifecycleCmd(t, candExe, installDir, p2Env)
					waitForProbe(t, 15*time.Second, "两个坏版 1.6.0 均已抵达启动门前", func() bool {
						_, e1 := os.Stat(p1Before)
						_, e2 := os.Stat(p2Before)
						return e1 == nil && e2 == nil
					})
					time.Sleep(150 * time.Millisecond)
					holdGate.Release()

					for _, item := range []*lifecycleCmd{p1, p2} {
						if err := item.wait(30 * time.Second); err != nil || item.waitErr != nil {
							t.Fatalf("争门坏版应退出 0：err=%v waitErr=%v stderr=%s", err, item.waitErr, item.stderrText())
						}
						badPIDs = append(badPIDs, item.cmd.Process.Pid)
					}
					staleHits := 0
					for _, s := range []string{p1.stderrText(), p2.stderrText()} {
						if strings.Contains(s, "当前运行映像已被替换") {
							staleHits++
						}
					}
					if staleHits != 1 {
						t.Fatalf("两坏版争门应恰好有 1 个失效排队进程命中 RunningImageCurrent 拦截，实际命中 %d", staleHits)
					}
				}

				waitForProbe(t, 30*time.Second, "历史恢复版 1.5.0 零锁冲突就绪并展示首窗", func() bool {
					_, e1 := os.Stat(urlFile)
					_, e2 := os.Stat(shownFile)
					return e1 == nil && e2 == nil
				})
				restored := readProbeURLJSON(t, urlFile)
				// 一发现恢复孙进程 PID 立即注册 Kill + Wait 兜底回收。
				t.Cleanup(func() { killAndReapPID(restored.PID) })

				for _, bp := range badPIDs {
					if restored.PID == bp {
						t.Fatalf("恢复版 PID 不应是坏版进程 PID=%d（restored=%+v）", bp, restored)
					}
				}
				if restored.Version != "1.5.0" {
					t.Fatalf("恢复进程版本应为 1.5.0，实际=%+v", restored)
				}
				if got := readInstallFile(t, installDir, "app.txt"); got != "installed-1.5.0" {
					t.Fatalf("磁盘文件应恢复为 1.5.0，实际 app.txt=%q", got)
				}
				restoredClient := &probeInstance{t: t, baseURL: restored.URL, client: httpClient, stderr: &lockedStringBuffer{}}
				snap := restoredClient.status(t)
				if snap.Current != "1.5.0" || !strings.Contains(snap.Error, "已自动恢复") || !strings.Contains(snap.Error, "1.6.0") {
					t.Fatalf("历史恢复版应消费 RolledBack 并提示自动恢复：%+v", snap)
				}
				markerBytes, mErr := os.ReadFile(filepath.Join(userData, "mygo-rolled-back"))
				if mErr != nil || strings.TrimSpace(string(markerBytes)) != "1.6.0\ntold" {
					t.Fatalf("mygo-rolled-back 应更新为 told，实际=%q err=%v", string(markerBytes), mErr)
				}

				restoredClient.postRaw("/shutdown", nil)
				code, ok := waitDetachedExitCode(restored.PID, 15*time.Second)
				if !ok || code != 0 {
					t.Fatalf("历史恢复版应零锁冲突正常退出 0（退出 91/92/93 代表历史直拿锁冲突），实际 exited=%v code=%d", ok, code)
				}
			})
		}
	}
}

// TestRealMyGoUpdaterPendingRollbackBlockedWhenDevOccupiesSharedRoot 验证待回滚态遇到 Kacha Dev 占共享根时的拒启保护：
// 待回滚（started=true）分支不做正式锁持有，但在非持有探测阶段发现目标根 mutex 被 Kacha Dev 占用时，
// 立即释放启动门并拒启退出，不把历史旧版放进共享根；Kacha Dev 退出后同候选可正常恢复。
func TestRealMyGoUpdaterPendingRollbackBlockedWhenDevOccupiesSharedRoot(t *testing.T) {
	ensureRealProbeBuilt(t)
	httpClient := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil}}

	for _, tc := range []struct {
		name     string
		longTemp bool
	}{
		{name: "short_temp", longTemp: false},
		{name: "long_temp_no_8dot3", longTemp: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			work := t.TempDir()
			installDir := filepath.Join(work, "install")
			userData := filepath.Join(work, "prod-userdata")
			devUserData := filepath.Join(work, "dev-userdata")
			sharedRoot := filepath.Join(work, "shared-root")
			devInstall := filepath.Join(work, "dev-install")
			for _, d := range []string{installDir, userData, devUserData, sharedRoot, devInstall} {
				if err := os.MkdirAll(d, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			candExe := filepath.Join(installDir, "Kacha.exe")
			if err := copyFileBytes(realProbeV2Exe, candExe); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, "app.txt"), []byte("installed-1.6.0-bad"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, ".mygo-files"), []byte("Kacha.exe\napp.txt\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			seedPreviousBackupFixture(t, installDir, "1.5.0", "1.6.0", mustReadFile(t, realProbeExe), true)
			if err := os.WriteFile(filepath.Join(sharedRoot, "sentinel.txt"), []byte("dev-root"), 0o644); err != nil {
				t.Fatal(err)
			}

			devExe := filepath.Join(devInstall, "Kacha.exe")
			if err := copyFileBytes(realProbeExe, devExe); err != nil {
				t.Fatal(err)
			}
			suffix := fmt.Sprint(time.Now().UnixNano())
			appName := "KachaPRBlocked-" + suffix
			identifier := "app.kacha.probe.prb." + suffix
			devAppName := startupadmission.DevAppName + "-" + suffix
			devAppID := startupadmission.DevAppIdentifier + "." + suffix

			devURL := filepath.Join(work, "dev-url.json")
			devEnv := probeBaseEnv(work, tc.longTemp,
				"PROBE_APP_RUN=1",
				"PROBE_APP_NAME="+devAppName,
				"PROBE_IDENTIFIER="+devAppID,
				"PROBE_USERDATA="+devUserData,
				"PROBE_DATA_ROOT="+sharedRoot,
				"PROBE_BASE_URL=http://127.0.0.1:1",
				"PROBE_PUBKEY="+realProbePubB64,
				"PROBE_URL_FILE="+devURL,
			)
			devLc := startLifecycleCmd(t, devExe, devInstall, devEnv)
			waitForProbe(t, 20*time.Second, "Kacha Dev 持有共享根", func() bool {
				_, err := os.Stat(devURL)
				return err == nil
			})
			devInfo := readProbeURLJSON(t, devURL)

			candEnv := probeBaseEnv(work, tc.longTemp,
				"PROBE_APP_RUN=1",
				"PROBE_APP_NAME="+appName,
				"PROBE_IDENTIFIER="+identifier,
				"PROBE_USERDATA="+userData,
				"PROBE_DATA_ROOT="+sharedRoot,
				"PROBE_BASE_URL=http://127.0.0.1:1",
				"PROBE_PUBKEY="+realProbePubB64,
			)
			candLc := startLifecycleCmd(t, candExe, installDir, candEnv)
			waitErr := candLc.wait(20 * time.Second)
			if exitCode := exitCodeOf(waitErr); exitCode != 6 {
				t.Fatalf("待回滚态遇共享根占用期望退出码 6，实际 exitCode=%d err=%v stderr=%s", exitCode, waitErr, candLc.stderrText())
			}
			if got := readInstallFile(t, installDir, "app.txt"); got != "installed-1.6.0-bad" {
				t.Fatalf("拒启时不得把旧版文件覆盖到安装目录或数据根：app.txt=%q", got)
			}
			if !strings.Contains(readInstallFile(t, installDir, ".mygo-previous/update"), "started") {
				t.Fatal("拒启后 .mygo-previous/update 标记应保持不变（仍含 started）")
			}
			if got := readInstallFile(t, sharedRoot, "sentinel.txt"); got != "dev-root" {
				t.Fatalf("共享根不应被污染：%q", got)
			}

			// Kacha Dev 仍健康；关闭后同一候选能正常完成框架恢复。
			devSnap := (&probeInstance{t: t, baseURL: devInfo.URL, client: httpClient}).status(t)
			if devSnap.Current == "" {
				t.Fatalf("占用期间 Kacha Dev 应健康响应：%+v", devSnap)
			}
			(&probeInstance{t: t, baseURL: devInfo.URL, client: httpClient}).postRaw("/shutdown", nil)
			if err := devLc.wait(15 * time.Second); err != nil || devLc.waitErr != nil {
				t.Fatalf("Kacha Dev 未正常退出：err=%v waitErr=%v", err, devLc.waitErr)
			}

			rURL := filepath.Join(work, "restored-url.json")
			rEnv := append(candEnv, "PROBE_URL_FILE="+rURL)
			cand2 := startLifecycleCmd(t, candExe, installDir, rEnv)
			if err := cand2.wait(25 * time.Second); err != nil || cand2.waitErr != nil {
				t.Fatalf("根释放后候选应触发恢复并退出 0：err=%v waitErr=%v stderr=%s", err, cand2.waitErr, cand2.stderrText())
			}
			waitForProbe(t, 25*time.Second, "共享根释放后恢复出的 1.5.0 进程就绪", func() bool {
				_, err := os.Stat(rURL)
				return err == nil
			})
			restored := readProbeURLJSON(t, rURL)
			t.Cleanup(func() { killAndReapPID(restored.PID) })
			if restored.Version != "1.5.0" {
				t.Fatalf("恢复版本应为 1.5.0，实际=%+v", restored)
			}
			(&probeInstance{t: t, baseURL: restored.URL, client: httpClient}).postRaw("/shutdown", nil)
			_, _ = waitDetachedExitCode(restored.PID, 15*time.Second)
		})
	}
}

// TestRealMyGoUpdaterConcurrentFirstStartKeepsWindowConfirmationOwner 并发起跑两个同身份首启进程：
// 只有拿到单实例锁与数据根锁的进程能存活并展示首窗；被拒进程退出码 0；
// 最终 .mygo-previous 由真实存活首窗所有者的 window.OnShow(proveStart) 清除。
func TestRealMyGoUpdaterConcurrentFirstStartKeepsWindowConfirmationOwner(t *testing.T) {
	ensureRealProbeBuilt(t)
	httpClient := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil}}

	for round := 0; round < 3; round++ {
		t.Run(fmt.Sprintf("round-%d", round+1), func(t *testing.T) {
			work := t.TempDir()
			installDir := filepath.Join(work, "install")
			if err := os.MkdirAll(installDir, 0o755); err != nil {
				t.Fatal(err)
			}
			candExe := filepath.Join(installDir, "Kacha.exe")
			if err := copyFileBytes(realProbeV2Exe, candExe); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, "app.txt"), []byte("installed-1.6.0-unproven"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, ".mygo-files"), []byte("Kacha.exe\napp.txt\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			seedPreviousBackupFixture(t, installDir, "1.5.0", "1.6.0", mustReadFile(t, realProbeExe), false)

			suffix := fmt.Sprint(time.Now().UnixNano())
			urlFile := filepath.Join(work, "active-url.json")
			shownFile := filepath.Join(work, "window-shown.json")
			barrierFile := filepath.Join(work, "start-barrier")

			baseEnv := probeBaseEnv(work, false,
				"PROBE_APP_RUN=1",
				"PROBE_CREATE_WINDOW=1",
				"PROBE_APP_NAME=KachaRace-"+suffix,
				"PROBE_IDENTIFIER=app.kacha.race."+suffix,
				"PROBE_USERDATA="+filepath.Join(work, "userdata"),
				"PROBE_DATA_ROOT="+filepath.Join(work, "data"),
				"PROBE_BASE_URL=http://127.0.0.1:1",
				"PROBE_PUBKEY="+realProbePubB64,
				"PROBE_URL_FILE="+urlFile,
				"PROBE_WINDOW_SHOWN_FILE="+shownFile,
				"PROBE_START_BARRIER="+barrierFile,
			)

			lc1 := startLifecycleCmd(t, candExe, installDir, baseEnv)
			lc2 := startLifecycleCmd(t, candExe, installDir, baseEnv)
			if err := os.WriteFile(barrierFile, []byte("go"), 0o644); err != nil {
				t.Fatal(err)
			}

			waitForProbe(t, 45*time.Second, "并发首启产生唯一存活主实例", func() bool {
				_, err := os.Stat(urlFile)
				return err == nil
			})
			winnerInfo := readProbeURLJSON(t, urlFile)
			loser := lc1
			winner := lc2
			if winnerInfo.PID == lc1.cmd.Process.Pid {
				winner, loser = lc1, lc2
			}

			if err := loser.wait(15 * time.Second); err != nil {
				t.Fatalf("并发败者未在 15 秒内退出：%v (stderr=%s, winner stderr=%s)", err, loser.stderrText(), winner.stderrText())
			}
			if loser.waitErr != nil {
				t.Fatalf("并发败者退出码非 0：%v stderr=%s", loser.waitErr, loser.stderrText())
			}
			if winner.exitedNow() {
				t.Fatalf("主实例在展示首窗前后异常退出：%v stderr=%s", winner.waitErr, winner.stderrText())
			}

			waitForProbe(t, 45*time.Second, "主实例首窗 OnShow 写入标记且回滚备份被 proveStart 清理", func() bool {
				shownBytes, err := os.ReadFile(shownFile)
				if err != nil {
					return false
				}
				var shown struct {
					PID int `json:"pid"`
				}
				if json.Unmarshal(shownBytes, &shown) != nil || shown.PID != winnerInfo.PID {
					return false
				}
				if _, err := os.Stat(filepath.Join(installDir, ".mygo-previous")); !os.IsNotExist(err) {
					return false
				}
				entries, _ := os.ReadDir(installDir)
				for _, e := range entries {
					if strings.Contains(e.Name(), ".old-") {
						return false
					}
				}
				return true
			})

			snap := (&probeInstance{t: t, baseURL: winnerInfo.URL, client: httpClient, stderr: &lockedStringBuffer{}}).status(t)
			if snap.Current != "1.6.0" {
				t.Fatalf("存活主实例 current 版本异常：%+v", snap)
			}
			(&probeInstance{t: t, baseURL: winnerInfo.URL, client: httpClient}).postRaw("/shutdown", nil)
			if err := winner.wait(20 * time.Second); err != nil || winner.waitErr != nil {
				t.Fatalf("存活主实例未正常退出：err=%v waitErr=%v stderr=%s", err, winner.waitErr, winner.stderrText())
			}
		})
	}
}

// TestRealMyGoUpdaterNewStartWaitsForExitingPredecessor 验证前任进程退出尾段交接：
// 短 TEMP 下前任 socket 已关闭但原生 singleInstance.lock 仍持有时，新实例等待前任退出后再接管；
// 长 TEMP 下前任已在 OnQuit 中释放 named mutex 与根写锁但仍在完成剩余 OnQuit 回调时，新实例可直接接管已释放锁并健康启动。
func TestRealMyGoUpdaterNewStartWaitsForExitingPredecessor(t *testing.T) {
	ensureRealProbeBuilt(t)
	httpClient := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil}}

	for _, tc := range []struct {
		name     string
		longTemp bool
	}{
		{name: "short_temp_native_lock_waits_until_predecessor_exits", longTemp: false},
		{name: "long_temp_starts_after_root_lock_released_in_onquit", longTemp: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			work := t.TempDir()
			pDir := filepath.Join(work, "p")
			qDir := filepath.Join(work, "q")
			for _, d := range []string{pDir, qDir} {
				if err := os.MkdirAll(d, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			pExe := filepath.Join(pDir, "Kacha.exe")
			qExe := filepath.Join(qDir, "Kacha.exe")
			if err := copyFileBytes(realProbeExe, pExe); err != nil {
				t.Fatal(err)
			}
			if err := copyFileBytes(realProbeExe, qExe); err != nil {
				t.Fatal(err)
			}

			suffix := fmt.Sprint(time.Now().UnixNano())
			qbDir := filepath.Join(work, "quit-barrier")
			if err := os.MkdirAll(qbDir, 0o755); err != nil {
				t.Fatal(err)
			}
			sharedBase := probeBaseEnv(work, tc.longTemp,
				"PROBE_APP_RUN=1",
				"PROBE_APP_NAME=KachaExit-"+suffix,
				"PROBE_IDENTIFIER=app.kacha.exit."+suffix,
				"PROBE_USERDATA="+filepath.Join(work, "userdata-shared"),
				"PROBE_DATA_ROOT="+filepath.Join(work, "data"),
				"PROBE_BASE_URL=http://127.0.0.1:1",
				"PROBE_PUBKEY="+realProbePubB64,
			)

			pURL := filepath.Join(work, "p-url.json")
			pEnv := append(append([]string(nil), sharedBase...), "PROBE_URL_FILE="+pURL, "PROBE_QUIT_BARRIER_DIR="+qbDir)
			pLc := startLifecycleCmd(t, pExe, pDir, pEnv)
			waitForProbe(t, 20*time.Second, "P 启动并发布控制端口", func() bool {
				_, err := os.Stat(pURL)
				return err == nil
			})

			pInfo := readProbeURLJSON(t, pURL)
			pClient := &probeInstance{t: t, baseURL: pInfo.URL, client: httpClient}
			pClient.postRaw("/shutdown", nil)
			waitForProbe(t, 15*time.Second, "P 进入 OnQuit 屏障（进程尚未退出）", func() bool {
				_, err := os.Stat(filepath.Join(qbDir, "quit-barrier-entered"))
				return err == nil
			})

			qURL := filepath.Join(work, "q-url.json")
			qEnv := append(append([]string(nil), sharedBase...), "PROBE_URL_FILE="+qURL)
			qLc := startLifecycleCmd(t, qExe, qDir, qEnv)
			select {
			case <-qLc.done:
				t.Fatalf("交接阶段 Q 异常退出（%v）：stderr=%s", qLc.waitErr, qLc.stderrText())
			case <-time.After(500 * time.Millisecond):
			}

			// 前任仍在 OnQuit 屏障未退出时，原生 singleInstance.lock 尚未释放，Q 应处于等待态而非提前取得控制口或报错退出。
			if _, err := os.Stat(qURL); !os.IsNotExist(err) {
				t.Fatalf("前任进程未退出时 Q 不应已取得控制口：err=%v", err)
			}
			if err := os.WriteFile(filepath.Join(qbDir, "quit-barrier-release"), []byte("go"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := pLc.wait(15 * time.Second); err != nil || pLc.waitErr != nil {
				t.Fatalf("前任退出异常：err=%v waitErr=%v stderr=%s", err, pLc.waitErr, pLc.stderrText())
			}

			waitForProbe(t, 20*time.Second, "交接完成后 Q 正常启动", func() bool {
				_, err := os.Stat(qURL)
				return err == nil
			})
			qInfo := readProbeURLJSON(t, qURL)
			qClient := &probeInstance{t: t, baseURL: qInfo.URL, client: httpClient}
			qClient.postRaw("/shutdown", nil)
			if err := qLc.wait(15 * time.Second); err != nil || qLc.waitErr != nil {
				t.Fatalf("Q 未能正常退出：err=%v waitErr=%v stderr=%s", err, qLc.waitErr, qLc.stderrText())
			}
		})
	}
}

// TestRealMyGoUpdaterStaleBadCandidateCannotUsurpRestoredVersionAfterRollback 验证 Major ①：
// 坏版 1.6.0 首启崩溃后，两个已载入坏版映像的进程 P1、P2 同时等待同身份启动门；
// 先拿门者进入待回滚分支（零正式锁交接给框架恢复），另一个早已载入内存的坏版进程即便抢在恢复版 R 前拿到启动门，
// 也必须识别运行映像已失效并立即退出 0，绝不得取得正式实例锁/数据根锁或消费回滚标记。
func TestRealMyGoUpdaterStaleBadCandidateCannotUsurpRestoredVersionAfterRollback(t *testing.T) {
	ensureRealProbeBuilt(t)
	httpClient := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil}}

	for _, tc := range []struct {
		name     string
		longTemp bool
	}{
		{name: "short_temp", longTemp: false},
		{name: "long_temp_no_8dot3", longTemp: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			work := t.TempDir()
			installDir := filepath.Join(work, "install")
			userData := filepath.Join(work, "userdata")
			dataRoot := filepath.Join(work, "data")
			for _, d := range []string{installDir, userData, dataRoot} {
				if err := os.MkdirAll(d, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			candExe := filepath.Join(installDir, "Kacha.exe")
			if err := copyFileBytes(realProbeV2Exe, candExe); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, "app.txt"), []byte("installed-1.6.0-crashed"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, ".mygo-files"), []byte("Kacha.exe\napp.txt\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			seedPreviousBackupFixture(t, installDir, "1.5.0", "1.6.0", mustReadFile(t, realProbeExe), true)

			suffix := fmt.Sprint(time.Now().UnixNano())
			appName := "KachaStale-" + suffix
			identifier := "app.kacha.probe.stale." + suffix
			urlFile := filepath.Join(work, "active-url.json")
			shownFile := filepath.Join(work, "window-shown.json")
			p1Before := filepath.Join(work, "p1-before-gate")
			p2Before := filepath.Join(work, "p2-before-gate")

			baseEnv := probeBaseEnv(work, tc.longTemp,
				"PROBE_APP_RUN=1",
				"PROBE_CREATE_WINDOW=1",
				"PROBE_APP_NAME="+appName,
				"PROBE_IDENTIFIER="+identifier,
				"PROBE_USERDATA="+userData,
				"PROBE_DATA_ROOT="+dataRoot,
				"PROBE_BASE_URL=http://127.0.0.1:1",
				"PROBE_PUBKEY="+realProbePubB64,
				"PROBE_URL_FILE="+urlFile,
				"PROBE_WINDOW_SHOWN_FILE="+shownFile,
			)

			holdGate, err := startupgate.Acquire(identifier, appName)
			if err != nil {
				t.Fatal(err)
			}
			defer holdGate.Release()

			p1Env := append(append([]string(nil), baseEnv...), "PROBE_BEFORE_GATE_FILE="+p1Before)
			p2Env := append(append([]string(nil), baseEnv...), "PROBE_BEFORE_GATE_FILE="+p2Before)
			p1 := startLifecycleCmd(t, candExe, installDir, p1Env)
			p2 := startLifecycleCmd(t, candExe, installDir, p2Env)

			waitForProbe(t, 15*time.Second, "两个坏版 1.6.0 进程均已抵达启动门前", func() bool {
				_, e1 := os.Stat(p1Before)
				_, e2 := os.Stat(p2Before)
				return e1 == nil && e2 == nil
			})
			time.Sleep(150 * time.Millisecond)
			holdGate.Release()

			if err := p1.wait(25 * time.Second); err != nil || p1.waitErr != nil {
				t.Fatalf("坏版进程 P1 应退出 0：err=%v waitErr=%v stderr=%s", err, p1.waitErr, p1.stderrText())
			}
			if err := p2.wait(25 * time.Second); err != nil || p2.waitErr != nil {
				t.Fatalf("坏版进程 P2 应退出 0：err=%v waitErr=%v stderr=%s", err, p2.waitErr, p2.stderrText())
			}
			staleHits := 0
			for _, s := range []string{p1.stderrText(), p2.stderrText()} {
				if strings.Contains(s, "当前运行映像已被替换") {
					staleHits++
				}
			}
			if staleHits != 1 {
				t.Fatalf("预期恰好一个坏版进程命中 RunningImageCurrent 失效拦截日志，实际 %d\nP1 stderr=%s\nP2 stderr=%s", staleHits, p1.stderrText(), p2.stderrText())
			}

			waitForProbe(t, 30*time.Second, "恢复出来的 1.5.0 进程发布控制端口并展示首窗", func() bool {
				_, e1 := os.Stat(urlFile)
				_, e2 := os.Stat(shownFile)
				return e1 == nil && e2 == nil
			})

			active := readProbeURLJSON(t, urlFile)
			t.Cleanup(func() { killAndReapPID(active.PID) })
			if active.PID == p1.cmd.Process.Pid || active.PID == p2.cmd.Process.Pid {
				t.Fatalf("已失效的坏版候选进程竟抢占了正式实例锁：active=%+v p1=%d p2=%d", active, p1.cmd.Process.Pid, p2.cmd.Process.Pid)
			}
			if active.Version != "1.5.0" {
				t.Fatalf("唯一存活进程版本应为恢复版 1.5.0，实际=%+v", active)
			}
			if got := readInstallFile(t, installDir, "app.txt"); got != "installed-1.5.0" {
				t.Fatalf("磁盘安装目录应已恢复为 1.5.0，实际 app.txt=%q", got)
			}

			restoredClient := &probeInstance{t: t, baseURL: active.URL, client: httpClient, stderr: &lockedStringBuffer{}}
			snap := restoredClient.status(t)
			if snap.Current != "1.5.0" || !strings.Contains(snap.Error, "已自动恢复") || !strings.Contains(snap.Error, "1.6.0") {
				t.Fatalf("恢复版 1.5.0 应完整消费回滚标记并报告已自动恢复 1.6.0，实际=%+v", snap)
			}
			restoredClient.postRaw("/shutdown", nil)
		})
	}
}

// TestRealMyGoUpdaterStartupGateCoversFirstWindowConfirmation 加固验证 Major ②：
// - B 必须先写 before-gate 握手文件，测试确认 B 已抵达门前后再验证 A 持门期间 B 未进门；
// - B 若在拿到门后进入 App.Run() 的 WhenReady，第一时间记录当下 .mygo-previous 是否已移走（不在 B 退出后事后查）；
// 同时持续监控 A 建窗前不被并发启动触发回滚，确认后 B 再进入并按被拒二次实例退出 0。
func TestRealMyGoUpdaterStartupGateCoversFirstWindowConfirmation(t *testing.T) {
	ensureRealProbeBuilt(t)
	httpClient := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil}}

	for _, tc := range []struct {
		name     string
		longTemp bool
	}{
		{name: "short_temp", longTemp: false},
		{name: "long_temp_no_8dot3", longTemp: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			work := t.TempDir()
			installDir := filepath.Join(work, "install")
			userData := filepath.Join(work, "userdata")
			dataRoot := filepath.Join(work, "data")
			bwDir := filepath.Join(work, "before-window")
			for _, d := range []string{installDir, userData, dataRoot, bwDir} {
				if err := os.MkdirAll(d, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			candExe := filepath.Join(installDir, "Kacha.exe")
			if err := copyFileBytes(realProbeV2Exe, candExe); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, "app.txt"), []byte("installed-1.6.0-unproven"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, ".mygo-files"), []byte("Kacha.exe\napp.txt\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			seedPreviousBackupFixture(t, installDir, "1.5.0", "1.6.0", mustReadFile(t, realProbeExe), false)

			suffix := fmt.Sprint(time.Now().UnixNano())
			appName := "KachaWinGate-" + suffix
			identifier := "app.kacha.wingate." + suffix
			aURLFile := filepath.Join(work, "a-url.json")
			aShownFile := filepath.Join(work, "a-shown.json")
			bBeforeGate := filepath.Join(work, "b-before-gate")
			bEntryObserve := filepath.Join(work, "b-entry-observe.json")

			baseEnv := probeBaseEnv(work, tc.longTemp,
				"PROBE_APP_RUN=1",
				"PROBE_CREATE_WINDOW=1",
				"PROBE_APP_NAME="+appName,
				"PROBE_IDENTIFIER="+identifier,
				"PROBE_USERDATA="+userData,
				"PROBE_DATA_ROOT="+dataRoot,
				"PROBE_BASE_URL=http://127.0.0.1:1",
				"PROBE_PUBKEY="+realProbePubB64,
			)

			aEnv := append(append([]string(nil), baseEnv...),
				"PROBE_URL_FILE="+aURLFile,
				"PROBE_WINDOW_SHOWN_FILE="+aShownFile,
				"PROBE_BEFORE_WINDOW_BARRIER_DIR="+bwDir,
			)
			aLc := startLifecycleCmd(t, candExe, installDir, aEnv)
			waitForProbe(t, 20*time.Second, "主候选 A 拿到实例锁与根锁并停在建窗前屏障", func() bool {
				_, err := os.Stat(filepath.Join(bwDir, "before-window-entered"))
				return err == nil
			})

			// 启动 B，并等待 B 写出 before-gate 握手文件后才断言它未穿过启动门（避免把「B 尚未启动」误判为「B 被门挡住」）。
			bEnv := append(append([]string(nil), baseEnv...),
				"PROBE_URL_FILE="+filepath.Join(work, "b-url.json"),
				"PROBE_BEFORE_GATE_FILE="+bBeforeGate,
				"PROBE_ENTRY_OBSERVE_FILE="+bEntryObserve,
			)
			bLc := startLifecycleCmd(t, candExe, installDir, bEnv)
			waitForProbe(t, 15*time.Second, "B 写出 before-gate 握手文件确认已抵达启动门前", func() bool {
				_, err := os.Stat(bBeforeGate)
				return err == nil
			})

			// 持续监控 A 建窗确认期间不被回滚（一旦中间态被覆盖或 mygo-rolled-back 出现即记录）。
			rollbackObserved := make(chan string, 4)
			stopMonitor := make(chan struct{})
			go func() {
				ticker := time.NewTicker(10 * time.Millisecond)
				defer ticker.Stop()
				for {
					select {
					case <-stopMonitor:
						return
					case <-ticker.C:
						if data, err := os.ReadFile(filepath.Join(installDir, "app.txt")); err == nil && strings.Contains(string(data), "1.5.0") {
							select {
							case rollbackObserved <- "app.txt rolled back to 1.5.0":
							default:
							}
						}
						if _, err := os.Stat(filepath.Join(userData, "mygo-rolled-back")); err == nil {
							select {
							case rollbackObserved <- "mygo-rolled-back created":
							default:
							}
						}
					}
				}
			}()

			select {
			case <-bLc.done:
				close(stopMonitor)
				t.Fatalf("B 已确认抵达门前，但 A 尚未完成首窗确认时 B 已穿过启动门并退出（%v）：stderr=%s", bLc.waitErr, bLc.stderrText())
			case <-time.After(500 * time.Millisecond):
			}
			if _, err := os.Stat(bEntryObserve); !os.IsNotExist(err) {
				close(stopMonitor)
				t.Fatalf("A 持门建窗前 B 不应已进入 App.Run() WhenReady，但观察到 entry-observe：%v", err)
			}
			select {
			case msg := <-rollbackObserved:
				close(stopMonitor)
				t.Fatalf("A 首窗确认前监测到并发回滚：%s", msg)
			default:
			}
			close(stopMonitor)

			// 放行 A 建窗：NewWindow 同步 Show -> proveStart/confirmUpdate 移走 .mygo-previous -> OnReady 返回后释放启动门。
			if err := os.WriteFile(filepath.Join(bwDir, "allow-window"), []byte("go"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := bLc.wait(25 * time.Second); err != nil || bLc.waitErr != nil {
				t.Fatalf("A 首窗确认释放启动门后，B 应按被拒二次启动退出 0：err=%v waitErr=%v stderr=%s", err, bLc.waitErr, bLc.stderrText())
			}
			// 若 B 曾进入 WhenReady（例如回归成 App.Run 后才拒启），它进入当下记录的 prev_exists 必须为 false（已移走）。
			if raw, err := os.ReadFile(bEntryObserve); err == nil {
				var obs struct {
					PrevExists bool `json:"prev_exists"`
				}
				if json.Unmarshal(raw, &obs) != nil || obs.PrevExists {
					t.Fatalf("B 进入 App.Run() 当下观察到 .mygo-previous 尚未移走（提前放门或确认未完成）：%s", string(raw))
				}
			}

			waitForProbe(t, 20*time.Second, "A 完成首窗展示且 .mygo-previous 已移走", func() bool {
				if _, err := os.Stat(aShownFile); err != nil {
					return false
				}
				_, prevErr := os.Stat(filepath.Join(installDir, ".mygo-previous"))
				return os.IsNotExist(prevErr)
			})
			if got := readInstallFile(t, installDir, "app.txt"); got != "installed-1.6.0-unproven" {
				t.Fatalf("首窗确认期间不得被并发启动提前回滚，实际 app.txt=%q", got)
			}
			if _, err := os.Stat(filepath.Join(userData, "mygo-rolled-back")); !os.IsNotExist(err) {
				t.Fatalf("首窗正常确认后不应产生 mygo-rolled-back 标记：err=%v", err)
			}
			aInfo := readProbeURLJSON(t, aURLFile)
			snap := (&probeInstance{t: t, baseURL: aInfo.URL, client: httpClient, stderr: &lockedStringBuffer{}}).status(t)
			if snap.Current != "1.6.0" || snap.Error != "" {
				t.Fatalf("主候选 A 应稳定留在 1.6.0 且无误回滚：%+v", snap)
			}
			(&probeInstance{t: t, baseURL: aInfo.URL, client: httpClient}).postRaw("/shutdown", nil)
			if err := aLc.wait(15 * time.Second); err != nil || aLc.waitErr != nil {
				t.Fatalf("A 未能正常退出：err=%v waitErr=%v stderr=%s", err, aLc.waitErr, aLc.stderrText())
			}
		})
	}
}

func (p *probeInstance) postRawNoFatal(path string, body any) {
	var reader io.Reader
	if body != nil {
		b, _ := json.Marshal(body)
		reader = bytes.NewReader(b)
	}
	req, err := http.NewRequest(http.MethodPost, p.baseURL+path, reader)
	if err != nil {
		return
	}
	resp, err := p.client.Do(req)
	if err == nil && resp != nil {
		_ = resp.Body.Close()
	}
}

func mustReadFile(t *testing.T, path string) []byte {
	t.Helper()
	b, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	return b
}

func readProbeURLJSON(t *testing.T, path string) struct {
	URL     string `json:"url"`
	Version string `json:"version"`
	PID     int    `json:"pid"`
} {
	t.Helper()
	var out struct {
		URL     string `json:"url"`
		Version string `json:"version"`
		PID     int    `json:"pid"`
	}
	var lastErr error
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		b, err := os.ReadFile(path)
		if err != nil {
			lastErr = err
			time.Sleep(15 * time.Millisecond)
			continue
		}
		if err := json.Unmarshal(b, &out); err != nil {
			lastErr = err
			time.Sleep(15 * time.Millisecond)
			continue
		}
		return out
	}
	t.Fatalf("读取并解析 %s 失败：%v", path, lastErr)
	return out
}

func probeBaseEnv(work string, longTemp bool, extra ...string) []string {
	filtered := filterEnv(os.Environ(),
		"MYGO_ENV", "MYGO_DEV", "MYGO_GENERATE",
		"TEMP", "TMP", "TMPDIR",
	)
	// 同时剔除父测试环境可能残留的 PROBE_*，保证 extra 是唯一来源。
	out := make([]string, 0, len(filtered)+len(extra)+6)
	for _, kv := range filtered {
		if strings.HasPrefix(kv, "PROBE_") {
			continue
		}
		out = append(out, kv)
	}
	out = append(out, "MYGO_ENV=production")
	if longTemp {
		segs := []string{work, "longtmp123"}
		for _, s := range []string{"a1111111", "b2222222", "c3333333", "d4444444", "e5555555", "f6666666", "g7777777", "h8888888", "i9999999", "j0000000", "k1111111", "l2222222"} {
			segs = append(segs, s)
		}
		lt := filepath.Join(segs...)
		_ = os.MkdirAll(lt, 0o755)
		out = append(out, "TEMP="+lt, "TMP="+lt, "TMPDIR="+lt)
	} else {
		shortTmp := filepath.Join(work, "tmp")
		_ = os.MkdirAll(shortTmp, 0o755)
		out = append(out, "TEMP="+shortTmp, "TMP="+shortTmp, "TMPDIR="+shortTmp)
	}
	return append(out, extra...)
}

func assertNoPreviousOldDirs(t *testing.T, installDir string) {
	t.Helper()
	entries, err := os.ReadDir(installDir)
	if err != nil {
		t.Fatal(err)
	}
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".mygo-previous.old-") {
			t.Fatalf("不应存在 .mygo-previous.old-* 目录：%s", e.Name())
		}
	}
}

func exitCodeOf(err error) int {
	if err == nil {
		return 0
	}
	var ee *exec.ExitError
	if errors.As(err, &ee) {
		return ee.ExitCode()
	}
	return -1
}

func killAndReapPID(pid int) {
	if pid <= 0 {
		return
	}
	p, err := os.FindProcess(pid)
	if err != nil {
		return
	}
	_ = p.Kill()
	_, _ = p.Wait()
}

func waitDetachedExitCode(pid int, timeout time.Duration) (int, bool) {
	p, err := os.FindProcess(pid)
	if err != nil {
		return -1, false
	}
	ch := make(chan int, 1)
	go func() {
		ps, waitErr := p.Wait()
		if waitErr != nil {
			ch <- -999
			return
		}
		ch <- ps.ExitCode()
	}()
	select {
	case code := <-ch:
		return code, true
	case <-time.After(timeout):
		return -1, false
	}
}
