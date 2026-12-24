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
			mutexName := `Local\` + uniqueID

			baseEnv := filterEnv(os.Environ(), "MYGO_ENV", "MYGO_DEV", "MYGO_GENERATE", "TEMP", "TMP", "TMPDIR")
			baseEnv = append(baseEnv,
				"MYGO_ENV=production",
				"PROBE_APP_RUN=1",
				"PROBE_APP_NAME="+appName,
				"PROBE_MUTEX_NAME="+mutexName,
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

			// 阶段 3：崩后再次启动 Kacha.exe（仍是坏版 1.6.0）-> judgeUpdatedStart() 在零锁持有时恢复 1.5.0、拉起恢复进程并 os.Exit(0)。
			_ = os.Remove(urlFile)
			var restoredInfo probeURLInfo
			t.Cleanup(func() {
				if restoredInfo.URL == "" {
					if info, ok := readURLFile(); ok {
						restoredInfo = info
					}
				}
				shutdownURL(restoredInfo)
			})

			cmdRecover := exec.Command(installExe)
			cmdRecover.Dir = installDir
			cmdRecover.Env = baseEnv
			stderrRecover := &lockedStringBuffer{}
			cmdRecover.Stderr = stderrRecover
			if err := cmdRecover.Run(); err != nil {
				t.Fatalf("坏版二次启动触发回滚应返回退出码 0，实际 err=%v stderr=%s", err, stderrRecover.String())
			}

			// 恢复出的旧版 1.5.0 进程必须零锁冲突通过 RequestSingleInstanceLock + named mutex + AcquireRootGuard 并发布控制口。
			waitForProbe(t, 20*time.Second, "恢复出来的旧版 1.5.0 进程无锁冲突就绪", func() bool {
				var ok bool
				restoredInfo, ok = readURLFile()
				return ok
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

// TestRealMyGoUpdaterRejectedStartDoesNotConfirmFirstStart 验证：
// A 在 judgeUpdatedStart 中持有 started.lock（标记已写 started），但在 WhenReady 被已有实例 P 拒绝后，
// 通过不触发 quit hook 的退出离开，绝不调用 proveStart 删除回滚副本；
// 随后释放 P 后再次启动，框架能按「首启未证实」正常恢复上一版本。
func TestRealMyGoUpdaterRejectedStartDoesNotConfirmFirstStart(t *testing.T) {
	ensureRealProbeBuilt(t)
	work := t.TempDir()
	installDir := filepath.Join(work, "candidate-install")
	occupantDir := filepath.Join(work, "occupant-install")
	userData := filepath.Join(work, "userdata-candidate")
	dataRoot := filepath.Join(work, "data-candidate")
	for _, d := range []string{installDir, occupantDir, userData, dataRoot} {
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

	// 占位实例 P：与 A 相同身份（PROBE_APP_NAME + named mutex）但在独立安装目录、独立用户数据目录，运行 1.5.0。
	occupantExe := filepath.Join(occupantDir, "Kacha.exe")
	if err := copyFileBytes(realProbeExe, occupantExe); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(occupantDir, "app.txt"), []byte("installed-1.5.0"), 0o644); err != nil {
		t.Fatal(err)
	}

	suffix := fmt.Sprint(time.Now().UnixNano())
	uniqueName := "KachaGateP-" + suffix
	uniqueMutex := `Local\kacha-gate-p-` + suffix
	envBase := filterEnv(os.Environ(), "MYGO_ENV", "MYGO_DEV", "MYGO_GENERATE", "PROBE_URL_FILE", "PROBE_DATA_ROOT", "PROBE_USERDATA")
	envBase = append(envBase,
		"MYGO_ENV=production",
		"PROBE_APP_RUN=1",
		"PROBE_APP_NAME="+uniqueName,
		"PROBE_MUTEX_NAME="+uniqueMutex,
		"PROBE_BASE_URL=http://127.0.0.1:1",
		"PROBE_PUBKEY="+realProbePubB64,
	)

	pURLFile := filepath.Join(work, "p-url.json")
	pEnv := append(append([]string(nil), envBase...), "PROBE_USERDATA="+filepath.Join(work, "userdata-p"), "PROBE_DATA_ROOT="+filepath.Join(work, "data-p"), "PROBE_URL_FILE="+pURLFile)
	pLc := startLifecycleCmd(t, occupantExe, occupantDir, pEnv)
	waitForProbe(t, 20*time.Second, "占位实例 P 发布控制端口", func() bool {
		_, err := os.Stat(pURLFile)
		return err == nil
	})

	// A（候选 1.6.0）启动：judgeUpdatedStart 写 started 并拿 started.lock -> WhenReady 被 P 拒 -> 必须退出 0 且不确认更新。
	aURLFile := filepath.Join(work, "a-url.json")
	aEnv := append(append([]string(nil), envBase...), "PROBE_USERDATA="+userData, "PROBE_DATA_ROOT="+dataRoot, "PROBE_URL_FILE="+aURLFile)
	aLc := startLifecycleCmd(t, candExe, installDir, aEnv)
	if err := aLc.wait(25 * time.Second); err != nil {
		t.Fatalf("被拒的 A 应在 25 秒内正常退出：%v stderr=%s", err, aLc.stderrText())
	}
	if aLc.waitErr != nil {
		t.Fatalf("被拒启动 A 退出码应为 0，实际 err=%v stderr=%s", aLc.waitErr, aLc.stderrText())
	}
	if _, err := os.Stat(aURLFile); !os.IsNotExist(err) {
		t.Fatalf("被拒启动 A 不应进入主界面创建窗口或发布控制口：err=%v", err)
	}

	prevDir := filepath.Join(installDir, ".mygo-previous")
	if got := readInstallFile(t, installDir, ".mygo-previous/app.txt"); got != "installed-1.5.0" {
		t.Fatalf("被拒启动后回滚备份 app.txt 被改动：%q", got)
	}
	markContent := readInstallFile(t, installDir, ".mygo-previous/update")
	if !strings.Contains(markContent, "started") {
		t.Fatalf("测试前置失败：A 应已在 judgeUpdatedStart 中写入 started 标记，实际 mark=%q", markContent)
	}
	entries, _ := os.ReadDir(installDir)
	for _, e := range entries {
		if strings.HasPrefix(e.Name(), ".mygo-previous.old-") {
			t.Fatalf("被拒启动 A 竟执行了 confirmUpdate（发现 %s 残留）", e.Name())
		}
	}
	if _, err := os.Stat(prevDir); err != nil {
		t.Fatalf("被拒启动 A 删除了 .mygo-previous 回滚目录：%v", err)
	}

	// 干净关闭 P，释放所有实例锁与数据根锁。
	pInfo := readProbeURLJSON(t, pURLFile)
	pClient := &probeInstance{t: t, baseURL: pInfo.URL, client: &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil}}, stderr: &lockedStringBuffer{}}
	pClient.postRaw("/shutdown", nil)
	if err := pLc.wait(15 * time.Second); err != nil {
		t.Fatalf("P 未正常退出：%v", err)
	}

	// 再次启动候选 1.6.0：started 标记已在且 started.lock 已被 OS 释放 -> 框架判定首启未证实并自动恢复 1.5.0。
	restoreURLFile := filepath.Join(work, "restored-url.json")
	rEnv := append(append([]string(nil), envBase...), "PROBE_USERDATA="+userData, "PROBE_DATA_ROOT="+dataRoot, "PROBE_URL_FILE="+restoreURLFile)
	rLc := startLifecycleCmd(t, candExe, installDir, rEnv)
	if err := rLc.wait(25 * time.Second); err != nil {
		t.Fatalf("未证实版本的二次启动应在恢复后退出 0，实际：%v stderr=%s", err, rLc.stderrText())
	}
	waitForProbe(t, 20*time.Second, "恢复出来的 1.5.0 进程发布控制口", func() bool {
		_, err := os.Stat(restoreURLFile)
		return err == nil
	})
	if got := readInstallFile(t, installDir, "app.txt"); got != "installed-1.5.0" {
		t.Fatalf("恢复后安装目录 app.txt = %q，期望 installed-1.5.0", got)
	}
	restoredInfo := readProbeURLJSON(t, restoreURLFile)
	restoredClient := &probeInstance{t: t, baseURL: restoredInfo.URL, client: &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil}}, stderr: &lockedStringBuffer{}}
	t.Cleanup(func() {
		restoredClient.postRawNoFatal("/shutdown", nil)
		if restoredInfo.PID > 0 {
			if p, findErr := os.FindProcess(restoredInfo.PID); findErr == nil {
				_ = p.Kill()
			}
		}
	})
	restoredClient.postRaw("/shutdown", nil)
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
	if err := json.Unmarshal(mustReadFile(t, path), &out); err != nil {
		t.Fatalf("解析 %s 失败：%v", path, err)
	}
	return out
}

// TestRealMyGoUpdaterConcurrentFirstStartKeepsWindowConfirmationOwner 并发起跑两个同身份首启进程：
// 只有拿到单实例锁与数据根锁的进程能存活并展示首窗；被拒进程退出码 0 且不写首窗确认标记；
// 最终 .mygo-previous 由真实存活首窗所有者的 window.OnShow(proveStart) 清除，证明确认所有者没有丢失。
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

			baseEnv := filterEnv(os.Environ(), "MYGO_ENV", "MYGO_DEV", "MYGO_GENERATE")
			baseEnv = append(baseEnv,
				"MYGO_ENV=production",
				"PROBE_APP_RUN=1",
				"PROBE_CREATE_WINDOW=1",
				"PROBE_APP_NAME=KachaRace-"+suffix,
				"PROBE_MUTEX_NAME="+`Local\kacha-race-`+suffix,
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
			// 对齐起跑屏障：两个进程均已启动并在屏障前等待后，原子发布起跑文件。
			if err := os.WriteFile(barrierFile, []byte("go"), 0o644); err != nil {
				t.Fatal(err)
			}

			waitForProbe(t, 45*time.Second, "并发首启产生唯一存活主实例", func() bool {
				_, err := os.Stat(urlFile)
				return err == nil
			})
			winnerInfo := readProbeURLJSON(t, urlFile)
			if winnerInfo.PID != lc1.cmd.Process.Pid && winnerInfo.PID != lc2.cmd.Process.Pid {
				t.Fatalf("存活的 URL 文件 PID=%d 不属于本轮两个启动进程之一", winnerInfo.PID)
			}
			loser := lc1
			winner := lc2
			if winnerInfo.PID == lc1.cmd.Process.Pid {
				winner, loser = lc1, lc2
			}

			// 被拒的另一个进程必须已退出且退出码为 0（App.Exit(0)，不触发 OnQuit proveStart）。
			if err := loser.wait(15 * time.Second); err != nil {
				t.Fatalf("并发败者未在 15 秒内退出：%v (stderr=%s, winner stderr=%s)", err, loser.stderrText(), winner.stderrText())
			}
			if loser.waitErr != nil {
				t.Fatalf("并发败者退出码非 0：%v stderr=%s", loser.waitErr, loser.stderrText())
			}
			if winner.exitedNow() {
				t.Fatalf("主实例在展示首窗前后异常退出：%v stderr=%s", winner.waitErr, winner.stderrText())
			}

			// 等待主实例首窗 OnShow -> 框架 proveStart 清理回滚目录（异步删除完成前等待 .mygo-previous 与 .old- 都消失）。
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

			// 首窗确认完成后主实例依然健康响应状态接口。
			snap := (&probeInstance{t: t, baseURL: winnerInfo.URL, client: httpClient, stderr: &lockedStringBuffer{}}).status(t)
			if snap.Current != "1.6.0" {
				t.Fatalf("存活主实例 current 版本异常：%+v", snap)
			}

			// 干净关闭存活主实例（此时 proveStart 已确认完成，OnQuit 不会二次回滚）。
			(&probeInstance{t: t, baseURL: winnerInfo.URL, client: httpClient}).postRaw("/shutdown", nil)
			if err := winner.wait(20 * time.Second); err != nil || winner.waitErr != nil {
				t.Fatalf("存活主实例未正常退出：err=%v waitErr=%v stderr=%s", err, winner.waitErr, winner.stderrText())
			}
		})
	}
}

// TestRealMyGoUpdaterNewStartWaitsForExitingPredecessor 验证前任进程仍在退出（卡在 OnQuit 屏障、尚未释放实例锁）时：
// 新实例先等在启动门 / 框架单实例锁之外，不抢数据根、不建首窗；前任完成退出后新实例再接管并健康启动。
func TestRealMyGoUpdaterNewStartWaitsForExitingPredecessor(t *testing.T) {
	ensureRealProbeBuilt(t)
	httpClient := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil}}

	for _, tc := range []struct {
		name     string
		longTemp bool
	}{
		{name: "short_temp_native_lock_waits", longTemp: false},
		{name: "long_temp_root_guard_retry_waits", longTemp: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			work := t.TempDir()
			pDir := filepath.Join(work, "p")
			qDir := filepath.Join(work, "q")
			dataRoot := filepath.Join(work, "data")
			qbDir := filepath.Join(work, "quit-barrier")
			for _, d := range []string{pDir, qDir, dataRoot, qbDir} {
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
			sharedBase := filterEnv(os.Environ(), "MYGO_ENV", "MYGO_DEV", "MYGO_GENERATE", "TEMP", "TMP", "TMPDIR")
			sharedBase = append(sharedBase,
				"MYGO_ENV=production",
				"PROBE_APP_RUN=1",
				"PROBE_APP_NAME=KachaExit-"+suffix,
				"PROBE_MUTEX_NAME="+`Local\kacha-exit-`+suffix,
				"PROBE_USERDATA="+filepath.Join(work, "userdata-shared"),
				"PROBE_DATA_ROOT="+dataRoot,
				"PROBE_BASE_URL=http://127.0.0.1:1",
				"PROBE_PUBKEY="+realProbePubB64,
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
				sharedBase = append(sharedBase, "TEMP="+lt, "TMP="+lt, "TMPDIR="+lt)
			} else {
				shortTmp := filepath.Join(work, "tmp")
				if err := os.MkdirAll(shortTmp, 0o755); err != nil {
					t.Fatal(err)
				}
				sharedBase = append(sharedBase, "TEMP="+shortTmp, "TMP="+shortTmp, "TMPDIR="+shortTmp)
			}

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
			waitForProbe(t, 15*time.Second, "P 进入 OnQuit 退出屏障（根写锁尚未释放、进程未退出）", func() bool {
				_, err := os.Stat(filepath.Join(qbDir, "quit-barrier-entered"))
				return err == nil
			})

			// 前任仍在退出时启动 Q：在确定性的 500ms 观察窗口内，Q 绝不能发布主实例控制口，且不能异常退出。
			qURL := filepath.Join(work, "q-url.json")
			qEnv := append(append([]string(nil), sharedBase...), "PROBE_URL_FILE="+qURL)
			qLc := startLifecycleCmd(t, qExe, qDir, qEnv)
			select {
			case <-qLc.done:
				t.Fatalf("前任尚未退出完成时 Q 提前退出（%v），应等待交接：stderr=%s", qLc.waitErr, qLc.stderrText())
			case <-time.After(500 * time.Millisecond):
			}
			if _, err := os.Stat(qURL); !os.IsNotExist(err) {
				t.Fatalf("前任仍在退出时 Q 不应已取得锁并发布主实例控制口：err=%v", err)
			}

			// 放行前任退出：前任干净退出后，Q 才取得实例锁与数据根锁并启动。
			if err := os.WriteFile(filepath.Join(qbDir, "quit-barrier-release"), []byte("go"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := pLc.wait(15 * time.Second); err != nil || pLc.waitErr != nil {
				t.Fatalf("前任退出异常：err=%v waitErr=%v stderr=%s", err, pLc.waitErr, pLc.stderrText())
			}
			waitForProbe(t, 20*time.Second, "前任退出后 Q 正常取得锁并启动", func() bool {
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
// 先拿门者触发框架真实恢复（把 1.6.0 挪走、放回 1.5.0、写 mygo-rolled-back、拉起恢复版 R 并退出），
// 另一个早已载入内存的坏版进程即便抢在恢复版 R 前拿到启动门，也必须识别运行映像已失效并立即退出，
// 绝不得取得正式实例锁/数据根锁或消费回滚标记；最终唯一存活并展示首窗的是恢复出来的 1.5.0（R）。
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
			// started=true 且无进程持有 started.lock：模拟坏版 1.6.0 首启在首窗前硬崩溃后的磁盘状态。
			seedPreviousBackupFixture(t, installDir, "1.5.0", "1.6.0", mustReadFile(t, realProbeExe), true)

			suffix := fmt.Sprint(time.Now().UnixNano())
			appName := "KachaStale-" + suffix
			urlFile := filepath.Join(work, "active-url.json")
			shownFile := filepath.Join(work, "window-shown.json")
			p1Before := filepath.Join(work, "p1-before-gate")
			p2Before := filepath.Join(work, "p2-before-gate")
			staleExit := filepath.Join(work, "stale-exit")

			baseEnv := filterEnv(os.Environ(), "MYGO_ENV", "MYGO_DEV", "MYGO_GENERATE", "TEMP", "TMP", "TMPDIR",
				"PROBE_BEFORE_GATE_FILE", "PROBE_AFTER_GATE_FILE", "PROBE_BEFORE_WINDOW_BARRIER_DIR", "PROBE_STALE_EXIT_FILE")
			baseEnv = append(baseEnv,
				"MYGO_ENV=production",
				"PROBE_APP_RUN=1",
				"PROBE_CREATE_WINDOW=1",
				"PROBE_APP_NAME="+appName,
				"PROBE_MUTEX_NAME="+`Local\kacha-stale-`+suffix,
				"PROBE_USERDATA="+userData,
				"PROBE_DATA_ROOT="+dataRoot,
				"PROBE_BASE_URL=http://127.0.0.1:1",
				"PROBE_PUBKEY="+realProbePubB64,
				"PROBE_URL_FILE="+urlFile,
				"PROBE_WINDOW_SHOWN_FILE="+shownFile,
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

			// 测试先占住同身份启动门，确保 P1、P2 都从磁盘载入坏版 1.6.0 并同时排队等待启动门。
			holdGate, err := startupgate.Acquire(appName, appName)
			if err != nil {
				t.Fatal(err)
			}
			defer holdGate.Release()

			p1Env := append(append([]string(nil), baseEnv...), "PROBE_BEFORE_GATE_FILE="+p1Before, "PROBE_STALE_EXIT_FILE="+staleExit)
			p2Env := append(append([]string(nil), baseEnv...), "PROBE_BEFORE_GATE_FILE="+p2Before, "PROBE_STALE_EXIT_FILE="+staleExit)
			p1 := startLifecycleCmd(t, candExe, installDir, p1Env)
			p2 := startLifecycleCmd(t, candExe, installDir, p2Env)

			waitForProbe(t, 15*time.Second, "两个坏版 1.6.0 进程均已载入映像并排队等待启动门", func() bool {
				_, e1 := os.Stat(p1Before)
				_, e2 := os.Stat(p2Before)
				return e1 == nil && e2 == nil
			})
			// 留一小段时间让两个进程都进入 WaitForSingleObject 等待队列。
			time.Sleep(150 * time.Millisecond)
			holdGate.Release()

			// 两个坏版进程都必须以退出码 0 退出（首个触发恢复后退出，第二个识别映像已失效后直接退出）。
			if err := p1.wait(25 * time.Second); err != nil || p1.waitErr != nil {
				t.Fatalf("坏版进程 P1 应退出 0：err=%v waitErr=%v stderr=%s", err, p1.waitErr, p1.stderrText())
			}
			if err := p2.wait(25 * time.Second); err != nil || p2.waitErr != nil {
				t.Fatalf("坏版进程 P2 应退出 0：err=%v waitErr=%v stderr=%s", err, p2.waitErr, p2.stderrText())
			}
			// 确认其中一个排队的坏版进程确实命中了 RunningImageCurrent 失效拦截（而非依赖偶发调度顺序）。
			if staleBytes, sErr := os.ReadFile(staleExit); sErr != nil {
				t.Fatalf("预期第二个已载入坏版进程命中失效映像拦截，但未见 %s：%v", staleExit, sErr)
			} else if pidStr := strings.TrimSpace(string(staleBytes)); pidStr != fmt.Sprint(p1.cmd.Process.Pid) && pidStr != fmt.Sprint(p2.cmd.Process.Pid) {
				t.Fatalf("stale-exit 记录的 PID %q 不属于两个坏版进程之一（%d / %d）", pidStr, p1.cmd.Process.Pid, p2.cmd.Process.Pid)
			}

			waitForProbe(t, 30*time.Second, "恢复出来的 1.5.0 进程发布控制端口并展示首窗", func() bool {
				_, e1 := os.Stat(urlFile)
				_, e2 := os.Stat(shownFile)
				return e1 == nil && e2 == nil
			})

			active := readProbeURLJSON(t, urlFile)
			t.Cleanup(func() {
				(&probeInstance{t: t, baseURL: active.URL, client: httpClient}).postRawNoFatal("/shutdown", nil)
				if active.PID > 0 {
					if p, findErr := os.FindProcess(active.PID); findErr == nil {
						_ = p.Kill()
					}
				}
			})
			if active.PID == p1.cmd.Process.Pid || active.PID == p2.cmd.Process.Pid {
				t.Fatalf("已失效的坏版候选进程竟抢占了正式实例锁：active=%+v p1=%d p2=%d", active, p1.cmd.Process.Pid, p2.cmd.Process.Pid)
			}
			if active.Version != "1.5.0" {
				t.Fatalf("唯一存活进程版本应为恢复版 1.5.0，实际=%+v", active)
			}
			if got := readInstallFile(t, installDir, "app.txt"); got != "installed-1.5.0" {
				t.Fatalf("磁盘安装目录应已恢复为 1.5.0，实际 app.txt=%q", got)
			}

			snap := (&probeInstance{t: t, baseURL: active.URL, client: httpClient, stderr: &lockedStringBuffer{}}).status(t)
			if snap.Current != "1.5.0" || !strings.Contains(snap.Error, "已自动恢复") || !strings.Contains(snap.Error, "1.6.0") {
				t.Fatalf("恢复版 1.5.0 应完整消费回滚标记并报告已自动恢复 1.6.0，实际=%+v", snap)
			}
			markerBytes, mErr := os.ReadFile(filepath.Join(userData, "mygo-rolled-back"))
			if mErr != nil || strings.TrimSpace(string(markerBytes)) != "1.6.0\ntold" {
				t.Fatalf("恢复版 1.5.0 应把 mygo-rolled-back 更新为 told，实际=%q err=%v", string(markerBytes), mErr)
			}
			(&probeInstance{t: t, baseURL: active.URL, client: httpClient}).postRaw("/shutdown", nil)
		})
	}
}

// TestRealMyGoUpdaterStartupGateCoversFirstWindowConfirmation 验证 Major ②：
// 候选新版 A 在首窗真正展示并由框架 proveStart/confirmUpdate 移走 .mygo-previous 之前，
// 必须持续持有同身份启动门；另一同身份启动 B 必须被挡在 App.Run()（judgeUpdatedStart）之外，
// 不得在 A 关闭 started.lock 与移走 .mygo-previous 之间闯入并提前触发回滚；
// A 展示首窗确认后放行启动门，B 才进入并按常规二次实例被拒绝退出 0。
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
			aURLFile := filepath.Join(work, "a-url.json")
			aShownFile := filepath.Join(work, "a-shown.json")
			bAfterGate := filepath.Join(work, "b-after-gate")

			baseEnv := filterEnv(os.Environ(), "MYGO_ENV", "MYGO_DEV", "MYGO_GENERATE", "TEMP", "TMP", "TMPDIR",
				"PROBE_BEFORE_GATE_FILE", "PROBE_AFTER_GATE_FILE", "PROBE_BEFORE_WINDOW_BARRIER_DIR")
			baseEnv = append(baseEnv,
				"MYGO_ENV=production",
				"PROBE_APP_RUN=1",
				"PROBE_CREATE_WINDOW=1",
				"PROBE_APP_NAME="+appName,
				"PROBE_MUTEX_NAME="+`Local\kacha-wingate-`+suffix,
				"PROBE_USERDATA="+userData,
				"PROBE_DATA_ROOT="+dataRoot,
				"PROBE_BASE_URL=http://127.0.0.1:1",
				"PROBE_PUBKEY="+realProbePubB64,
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

			// A 尚未建窗/未完成首窗 confirmUpdate：此时启动同身份第二进程 B，B 必须被启动门挡在 App.Run() 之外。
			bEnv := append(append([]string(nil), baseEnv...),
				"PROBE_URL_FILE="+filepath.Join(work, "b-url.json"),
				"PROBE_AFTER_GATE_FILE="+bAfterGate,
			)
			bLc := startLifecycleCmd(t, candExe, installDir, bEnv)
			select {
			case <-bLc.done:
				t.Fatalf("主候选 A 尚未完成首窗确认时 B 已穿过启动门并退出（%v）：stderr=%s", bLc.waitErr, bLc.stderrText())
			case <-time.After(500 * time.Millisecond):
			}
			if _, err := os.Stat(bAfterGate); !os.IsNotExist(err) {
				t.Fatalf("主候选 A 尚未展示首窗并移走 .mygo-previous 时，启动门已被提前释放导致 B 提前进入 App.Run()")
			}

			// 放行 A 建窗：NewWindow 同步 Show -> proveStart/confirmUpdate 移走 .mygo-previous -> 释放启动门。
			if err := os.WriteFile(filepath.Join(bwDir, "allow-window"), []byte("go"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := bLc.wait(25 * time.Second); err != nil || bLc.waitErr != nil {
				t.Fatalf("A 首窗确认释放启动门后，B 应按被拒二次启动退出 0：err=%v waitErr=%v stderr=%s", err, bLc.waitErr, bLc.stderrText())
			}
			if _, err := os.Stat(bAfterGate); err != nil {
				t.Fatalf("B 应在 A 释放启动门后才进入 App.Run()：%v", err)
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
