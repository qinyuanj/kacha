package updateservice

import (
	"context"
	"crypto/sha256"
	"errors"
	"fmt"
	"math/rand"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/diagnostics"
	"github.com/qinyuanj/kacha/desktop/internal/moveroot"
)

func (s *Service) isCheckingForTest() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.checking
}

func seedUpdateCacheFiles(t *testing.T, root string, names ...string) {
	t.Helper()
	dir := filepath.Join(root, "更新")
	if err := os.MkdirAll(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	for _, name := range names {
		if err := os.WriteFile(filepath.Join(dir, name), []byte("old-cache-"+name), 0o644); err != nil {
			t.Fatal(err)
		}
	}
}

func dirFileNames(t *testing.T, dir string) []string {
	t.Helper()
	entries, err := os.ReadDir(dir)
	if err != nil {
		t.Fatalf("ReadDir(%s): %v", dir, err)
	}
	names := make([]string, 0, len(entries))
	for _, e := range entries {
		names = append(names, e.Name())
	}
	return names
}

func TestEnabledAlignsWithBackendAndSupportsOptionInjection(t *testing.T) {
	key := newTestKey(t)
	archive := makeTarGz(t, map[string][]byte{"app.txt": []byte("v2")})
	fx := newGiteaFixture(t, "1.6.0", archive, key.signArchive(archive, "1.6.0"))

	// 1. 默认跟随后端 Enabled（生产即 mygo.Updater.Enabled()）。
	b1 := newTestBackend("1.5.0", key.pub)
	s1 := New(Options{Current: "1.5.0", Root: t.TempDir(), BaseURL: fx.base(), PublicKey: key.keyText(), Backend: b1})
	if !s1.Enabled() {
		t.Fatal("后端 Enabled 为 true 且有内置公钥时 Service.Enabled 应为 true")
	}
	b1.mu.Lock()
	b1.enabled = false
	b1.mu.Unlock()
	if s1.Enabled() {
		t.Fatal("后端 Enabled 变 false 时 Service.Enabled 必须随之变 false")
	}
	if s1.Status().Phase != PhaseDisabled {
		t.Fatalf("不可用时 Status().Phase = %q，want disabled", s1.Status().Phase)
	}
	s1.Check()
	if s1.Status().Phase != PhaseDisabled {
		t.Fatal("不可用状态下 Check 不得启动")
	}
	if err := s1.Install(); err == nil {
		t.Fatal("不可用状态下 Install 必须返回错误")
	}
	if mh, ah := fx.counts(); mh != 0 || ah != 0 {
		t.Fatalf("不可用状态下不应发出 HTTP 请求，manifest=%d archive=%d", mh, ah)
	}

	// 2. 选项注入 Enabled（覆盖 MYGO_GENERATE / 单测无需打包环境的场景）。
	b2 := newTestBackend("1.5.0", key.pub)
	b2.enabled = false
	s2 := New(Options{
		Current: "1.5.0", Root: t.TempDir(), BaseURL: fx.base(), PublicKey: key.keyText(),
		Backend: b2, Enabled: func() bool { return true },
	})
	if !s2.Enabled() {
		t.Fatal("注入 Enabled=true 时即使后端打包环境不可用也应可用")
	}
	s2.Check()
	snap := waitPhase(t, s2, PhaseReady)
	if snap.Version != "1.6.0" || !snap.Verified || !snap.Installable {
		t.Fatalf("注入 Enabled 后应完整走通到 ready：%+v", snap)
	}

	// 3. 公钥无效时仍必须关闭更新（即便 Enabled 回调说 true）。
	b3 := newTestBackend("1.5.0", key.pub)
	s3 := New(Options{Current: "1.5.0", Root: t.TempDir(), BaseURL: fx.base(), PublicKey: "bad-base64", Backend: b3, Enabled: func() bool { return true }})
	if s3.Enabled() {
		t.Fatal("内置公钥不可用时更新不得开启")
	}
	if s3.Status().Phase != PhaseDisabled {
		t.Fatalf("公钥不可用时 phase = %q，want disabled", s3.Status().Phase)
	}
}

func TestCheckStreamsPartWithLiveProgressMergesChecksAndLandsAtomically(t *testing.T) {
	key := newTestKey(t)
	raw := make([]byte, 256*1024)
	_, _ = rand.New(rand.NewSource(42)).Read(raw)
	archive := makeTarGz(t, map[string][]byte{"resources/payload.bin": raw, "app.txt": []byte("version-2")})
	fx := newGiteaFixture(t, "1.6.0", archive, key.signArchive(archive, "1.6.0"))

	firstChunkSent := make(chan struct{})
	allowRest := make(chan struct{})
	fx.mu.Lock()
	fx.onArchive = func(w http.ResponseWriter, r *http.Request) {
		half := len(archive) / 2
		_, _ = w.Write(archive[:half])
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		close(firstChunkSent)
		select {
		case <-allowRest:
		case <-time.After(5 * time.Second):
		}
		_, _ = w.Write(archive[half:])
	}
	fx.mu.Unlock()

	root := t.TempDir()
	seedUpdateCacheFiles(t, root,
		"kacha-setup-1.5.0-amd64.exe",
		"kacha-setup-1.5.0-amd64.exe.sig",
		"kacha-1.4.0-windows-amd64.tar.gz",
		"kacha-1.5.5-windows-amd64.tar.gz.part",
		"user-unrelated-note.txt",
	)
	// 安装目录哨兵：预下载到 ready 全程不得触碰安装目录。
	installDir := t.TempDir()
	if err := os.WriteFile(filepath.Join(installDir, "Kacha.exe"), []byte("installed-v1"), 0o755); err != nil {
		t.Fatal(err)
	}

	b := newTestBackend("1.5.0", key.pub)
	svc := New(Options{Current: "1.5.0", Root: root, BaseURL: fx.base(), PublicKey: key.keyText(), Backend: b})

	svc.Check()
	<-firstChunkSent
	waitFor(t, 3*time.Second, "下载进度推进且处于 downloading", func() bool {
		s := svc.Status()
		return s.Phase == PhaseDownloading && s.Downloaded > 0 && s.Downloaded < int64(len(archive))
	})
	snapMid := svc.Status()
	if snapMid.Total != int64(len(archive)) || snapMid.Verified || snapMid.Installable {
		t.Fatalf("下载中快照不符合契约：%+v", snapMid)
	}
	cacheDir := filepath.Join(root, "更新")
	if _, err := os.Stat(filepath.Join(cacheDir, "kacha-1.6.0-windows-amd64.tar.gz.part")); err != nil {
		t.Fatalf("下载中必须存在 .part 临时文件：%v", err)
	}
	if _, err := os.Stat(filepath.Join(cacheDir, "kacha-1.6.0-windows-amd64.tar.gz")); !os.IsNotExist(err) {
		t.Fatal("验签完成前不得落盘正式归档文件名")
	}

	// 下载途中并发调用 Check 必须被合并，不能重启下载。
	var wg sync.WaitGroup
	for i := 0; i < 8; i++ {
		wg.Add(1)
		go func() { defer wg.Done(); svc.Check() }()
	}
	wg.Wait()
	mhDuring, _ := fx.counts()
	if mhDuring != 1 {
		t.Fatalf("下载中重复 Check 必须合并，manifestHits = %d, want 1", mhDuring)
	}

	close(allowRest)
	snap := waitPhase(t, svc, PhaseReady)
	if !snap.Verified || !snap.Installable || snap.Phase != PhaseReady {
		t.Fatalf("ready 快照 verified/installable 必须为 true：%+v", snap)
	}
	if snap.Version != "1.6.0" || snap.Current != "1.5.0" || snap.Downloaded != int64(len(archive)) || snap.Total != int64(len(archive)) {
		t.Fatalf("ready 快照版本与进度字段不符：%+v", snap)
	}
	wantPage := fx.base() + "/qinyuanj/kacha-cd/releases/tag/v1.6.0"
	if snap.PageURL != wantPage || snap.Error != "" || snap.Notes == "" {
		t.Fatalf("ready 页面地址或错误字段不符：%+v（want page %s）", snap, wantPage)
	}

	names := dirFileNames(t, cacheDir)
	if len(names) != 2 || names[0] != "kacha-1.6.0-windows-amd64.tar.gz" || names[1] != "user-unrelated-note.txt" {
		t.Fatalf("验签完成后应只清理已知历史更新产物并保留无关用户文件；实际 = %v", names)
	}
	gotBytes, err := os.ReadFile(filepath.Join(cacheDir, "kacha-1.6.0-windows-amd64.tar.gz"))
	if err != nil || string(gotBytes) != string(archive) {
		t.Fatalf("落盘缓存归档字节不符：err=%v len=%d", err, len(gotBytes))
	}
	sentinel, _ := os.ReadFile(filepath.Join(installDir, "Kacha.exe"))
	if string(sentinel) != "installed-v1" {
		t.Fatal("预下载阶段绝不可触碰安装目录")
	}

}

func TestCheckRejectsTamperTruncationWrongFieldsAndNeverInstalls(t *testing.T) {
	goodArchive := makeTarGz(t, map[string][]byte{"app.txt": []byte("v2-payload-content"), "extra.dat": []byte("0123456789abcdef")})
	s := sha256.Sum256(goodArchive)
	goodSumHex := fmt.Sprintf("%x", s[:])

	type mutation struct {
		apply func(fx *giteaFixture, key *testKey, other *testKey, opts *Options)
		retry bool
	}
	cases := map[string]mutation{
		"tampered_archive_same_size": {apply: func(fx *giteaFixture, _, _ *testKey, _ *Options) {
			b := append([]byte(nil), fx.archiveBody...)
			b[len(b)/2] ^= 0x80
			fx.archiveBody = b
		}, retry: true},
		"truncated_archive": {apply: func(fx *giteaFixture, _, _ *testKey, _ *Options) {
			fx.archiveBody = fx.archiveBody[:len(fx.archiveBody)-11]
		}, retry: true},
		"overlong_archive": {apply: func(fx *giteaFixture, _, _ *testKey, _ *Options) {
			fx.archiveBody = append(append([]byte(nil), fx.archiveBody...), 0x01, 0x02)
		}, retry: true},
		"manifest_size_one_byte_less": {apply: func(fx *giteaFixture, _, _ *testKey, _ *Options) {
			fx.size = int64(len(fx.archiveBody)) - 1
		}, retry: true},
		"signature_by_wrong_key": {apply: func(fx *giteaFixture, _, other *testKey, _ *Options) {
			fx.sig2 = other.signArchive(goodArchive, "1.6.0")
		}, retry: true},
		"missing_signature2": {apply: func(fx *giteaFixture, _, _ *testKey, _ *Options) {
			fx.omitSig2 = true
		}, retry: true},
		"space_padded_signature2": {apply: func(fx *giteaFixture, _, _ *testKey, _ *Options) {
			fx.sig2 = " " + fx.sig2 + " "
		}, retry: true},
		"wrong_app_declaration": {apply: func(fx *giteaFixture, key, _ *testKey, _ *Options) {
			fx.sig2 = key.signLiteral("other.app", "archive", "windows-amd64", "1.6.0", "", goodSumHex)
		}, retry: true},
		"wrong_kind_declaration": {apply: func(fx *giteaFixture, key, _ *testKey, _ *Options) {
			fx.sig2 = key.signLiteral("app.kacha.desktop", "delta", "windows-amd64", "1.6.0", "", goodSumHex)
		}, retry: true},
		"wrong_target_declaration": {apply: func(fx *giteaFixture, key, _ *testKey, _ *Options) {
			fx.sig2 = key.signLiteral("app.kacha.desktop", "archive", "linux-amd64", "1.6.0", "", goodSumHex)
		}, retry: true},
		"wrong_version_declaration": {apply: func(fx *giteaFixture, key, _ *testKey, _ *Options) {
			fx.sig2 = key.signLiteral("app.kacha.desktop", "archive", "windows-amd64", "9.9.9", "", goodSumHex)
		}, retry: true},
		"non_empty_from_declaration": {apply: func(fx *giteaFixture, key, _ *testKey, _ *Options) {
			fx.sig2 = key.signLiteral("app.kacha.desktop", "archive", "windows-amd64", "1.6.0", "1.5.0", goodSumHex)
		}, retry: true},
		"wrong_pubkey_in_options": {apply: func(_ *giteaFixture, _, other *testKey, opts *Options) {
			opts.PublicKey = other.keyText()
		}, retry: false},
		"manifest_http_500": {apply: func(fx *giteaFixture, _, _ *testKey, _ *Options) {
			fx.manifestCode = http.StatusInternalServerError
		}, retry: true},
	}

	for name, mc := range cases {
		t.Run(name, func(t *testing.T) {
			key := newTestKey(t)
			other := newTestKey(t)
			fx := newGiteaFixture(t, "1.6.0", goodArchive, key.signArchive(goodArchive, "1.6.0"))
			root := t.TempDir()
			opts := Options{Current: "1.5.0", Root: root, BaseURL: fx.base(), PublicKey: key.keyText()}
			fx.mu.Lock()
			mc.apply(fx, key, other, &opts)
			fx.mu.Unlock()

			b := newTestBackend("1.5.0", key.pub)
			rel := 0
			opts.Backend = b
			opts.Relaunch = func() { rel++ }
			svc := New(opts)

			svc.Check()
			snap := waitPhaseNeverReady(t, svc, PhaseError, 5*time.Second)
			if snap.Verified || snap.Installable || snap.Error == "" || snap.PageURL == "" {
				t.Fatalf("拒绝后快照必须不可装、有错误原因与手动下载入口：%+v", snap)
			}
			cacheDir := filepath.Join(root, "更新")
			if entries, err := os.ReadDir(cacheDir); err == nil {
				for _, e := range entries {
					if strings.HasSuffix(e.Name(), ".part") || e.Name() == "kacha-1.6.0-windows-amd64.tar.gz" {
						t.Fatalf("失败残留了临时或未验签归档文件：%s", e.Name())
					}
				}
			}
			if err := svc.Install(); err == nil {
				t.Fatal("未进入 ready 时 Install 必须返回错误")
			}
			b.mu.Lock()
			ic := b.installCalls
			b.mu.Unlock()
			if ic != 0 || rel != 0 {
				t.Fatalf("拒绝的更新绝不能启动替换或重启：installCalls=%d relaunch=%d", ic, rel)
			}

			if mc.retry {
				fx.mu.Lock()
				fx.manifestCode = http.StatusOK
				fx.archiveBody = goodArchive
				fx.size = int64(len(goodArchive))
				fx.omitSig2 = false
				fx.sig2 = key.signArchive(goodArchive, "1.6.0")
				fx.mu.Unlock()
				svc.Check()
				retrySnap := waitPhase(t, svc, PhaseReady, PhaseError)
				if retrySnap.Phase != PhaseReady {
					t.Fatalf("修复源数据后重试应进入 ready：%+v", retrySnap)
				}
			}
		})
	}
}

func TestCheckRejectsMalformedVersionBeforeCacheOrArchiveRequest(t *testing.T) {
	for _, version := range []string{"2.0", "2.0.0-beta.1", "2.00.0", " 2.0.0"} {
		t.Run(version, func(t *testing.T) {
			key := newTestKey(t)
			archive := makeTarGz(t, map[string][]byte{"app.txt": []byte("test release")})
			fx := newGiteaFixture(t, version, archive, key.signArchive(archive, version))
			root := t.TempDir()
			svc := New(Options{Current: "1.5.0", Root: root, BaseURL: fx.base(), PublicKey: key.keyText(), Backend: newTestBackend("1.5.0", key.pub)})
			svc.Check()
			snap := waitPhase(t, svc, PhaseError, PhaseReady, PhaseUpToDate)
			_, hits := fx.counts()
			if snap.Phase != PhaseError || snap.Version != "" || hits != 0 || len(dirFileNames(t, root)) != 0 {
				t.Fatalf("malformed release must be rejected before use: %+v archive hits=%d", snap, hits)
			}
		})
	}
}

func TestInstallRefusesBeforeReadyAndReverifiesCacheOnDisk(t *testing.T) {
	key := newTestKey(t)
	archive := makeTarGz(t, map[string][]byte{"app.txt": []byte("v2-bytes")})
	fx := newGiteaFixture(t, "1.6.0", archive, key.signArchive(archive, "1.6.0"))
	root := t.TempDir()
	b := newTestBackend("1.5.0", key.pub)
	rel := 0
	svc := New(Options{
		Current: "1.5.0", Root: root, BaseURL: fx.base(), PublicKey: key.keyText(), Backend: b,
		Relaunch: func() { rel++ },
	})

	if err := svc.Install(); err == nil {
		t.Fatal("未 ready 时 Install 必须拒绝")
	}

	svc.Check()
	waitPhase(t, svc, PhaseReady)
	cacheFile := filepath.Join(root, "更新", "kacha-1.6.0-windows-amd64.tar.gz")
	// 篡改本地缓存文件（同字节数、内容不同）：Install 前复核必须发现且绝不启动框架替换。
	if err := os.WriteFile(cacheFile, []byte(strings.Repeat("X", len(archive))), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := svc.Install(); err == nil {
		t.Fatal("缓存被篡改后 Install 必须失败")
	}
	if rel != 0 {
		t.Fatal("复核失败绝不能触发 Relaunch")
	}
	b.mu.Lock()
	ic := b.installCalls
	b.mu.Unlock()
	if ic != 0 {
		t.Fatalf("缓存复核失败绝不能调用框架替换，installCalls=%d", ic)
	}
	snap := svc.Status()
	if snap.Installable || snap.Verified || snap.Error == "" {
		t.Fatalf("缓存损坏后快照必须撤销可装并给出原因：%+v", snap)
	}
}

func TestInstallReadsLocalCacheCleansAndRelaunchesOnce(t *testing.T) {
	key := newTestKey(t)
	archive := makeTarGz(t, map[string][]byte{"app.txt": []byte("installed-new-content")})
	fx := newGiteaFixture(t, "1.6.0", archive, key.signArchive(archive, "1.6.0"))
	root := t.TempDir()
	b := newTestBackend("1.5.0", key.pub)
	var order []string
	rel := 0
	svc := New(Options{
		Current: "1.5.0", Root: root, BaseURL: fx.base(), PublicKey: key.keyText(), Backend: b,
		Relaunch: func() { rel++; order = append(order, "relaunch") },
	})
	b.installHook = func(_ context.Context, _ []byte) error {
		order = append(order, "install")
		return nil
	}

	svc.Check()
	waitPhase(t, svc, PhaseReady)
	// 关掉远端服务器：Install 必须只从本地缓存经 SetSource.Open 读取（若尝试远端下载必失败）。
	fx.server.Close()

	if err := svc.Install(); err != nil {
		t.Fatalf("ready 后 Install 必须成功（应走本地缓存）：%v", err)
	}
	if rel != 1 || len(order) != 2 || order[0] != "install" || order[1] != "relaunch" {
		t.Fatalf("必须先完成替换再重启且只重启一次：order=%v rel=%d", order, rel)
	}
	if string(b.lastInstallData) != string(archive) {
		t.Fatal("框架替换读到的字节不是本地已验签缓存归档")
	}
	names := dirFileNames(t, filepath.Join(root, "更新"))
	if len(names) != 0 {
		t.Fatalf("安装成功后应清理缓存归档，剩余文件 = %v", names)
	}
}

func TestInstallFailureReturnsErrorStaysRetryableWithoutRelaunchThenRetries(t *testing.T) {
	key := newTestKey(t)
	archive := makeTarGz(t, map[string][]byte{"app.txt": []byte("new-binary")})
	fx := newGiteaFixture(t, "1.6.0", archive, key.signArchive(archive, "1.6.0"))
	root := t.TempDir()
	b := newTestBackend("1.5.0", key.pub)
	rel := 0
	svc := New(Options{
		Current: "1.5.0", Root: root, BaseURL: fx.base(), PublicKey: key.keyText(), Backend: b,
		Relaunch: func() { rel++ },
	})
	svc.Check()
	waitPhase(t, svc, PhaseReady)

	b.installHook = func(_ context.Context, _ []byte) error {
		return errors.New("rename Kacha.exe: 另一个程序正在使用此文件，进程无法访问 (文件占用/权限拒绝)")
	}
	err := svc.Install()
	if err == nil || !strings.Contains(err.Error(), "正在使用此文件") {
		t.Fatalf("替换失败必须原样返回带原因的错误，got %v", err)
	}
	if rel != 0 {
		t.Fatal("替换失败绝不能调用 Relaunch")
	}
	snap := svc.Status()
	if snap.Phase != PhaseReady || !snap.Installable || !snap.Verified || snap.Error == "" || snap.PageURL == "" {
		t.Fatalf("失败但本地缓存完好时应回到可重试状态并保留错误原因与手动下载页：%+v", snap)
	}

	// 解除占用后重试成功。
	b.installHook = nil
	if err := svc.Install(); err != nil {
		t.Fatalf("重试 Install 应成功：%v", err)
	}
	if rel != 1 {
		t.Fatalf("成功重试后必须触发 Relaunch 一次，rel=%d", rel)
	}
}

func TestRollbackAtStartupLogsRedactedShowsPromptAndSkipsBadVersion(t *testing.T) {
	root := t.TempDir()
	roots := dataroot.NewRoots(root)
	diag := diagnostics.NewFollowing("1.5.0", roots, func() []string { return nil })

	key := newTestKey(t)
	archive := makeTarGz(t, map[string][]byte{"app.txt": []byte("v2")})
	fx := newGiteaFixture(t, "1.6.0", archive, key.signArchive(archive, "1.6.0"))
	b := newTestBackend("1.5.0", key.pub)

	svc := New(Options{
		Current: "1.5.0", Root: root, RootFunc: roots.Current, BaseURL: fx.base(),
		PublicKey: key.keyText(), Backend: b, Log: diag.Log,
		RolledBack: func() string { return "1.6.0" },
	})

	// 1. 脱敏诊断日志写入数据根日志文件。
	logPath := filepath.Join(root, "diagnostics.log.jsonl")
	var logBytes []byte
	waitFor(t, 3*time.Second, "异步回滚诊断日志落盘", func() bool {
		var err error
		logBytes, err = os.ReadFile(logPath)
		return err == nil && strings.Contains(string(logBytes), "1.6.0")
	})
	if !strings.Contains(string(logBytes), "1.6.0") || !strings.Contains(strings.ToLower(string(logBytes)), "rollback") {
		t.Fatalf("诊断日志应记录回滚与坏版本号：%s", string(logBytes))
	}
	home, _ := os.UserHomeDir()
	if home != "" && strings.Contains(string(logBytes), home) {
		t.Fatalf("诊断日志不得包含用户主目录等隐私路径：%s", string(logBytes))
	}

	// 2. 更新状态明确提示已自动恢复到上一版本，并说明跳过该版本。
	snap := svc.Status()
	if !strings.Contains(snap.Error, "已自动恢复") || !strings.Contains(snap.Error, "1.6.0") {
		t.Fatalf("Status 必须明确提示已自动恢复到上一版本并跳过坏版本：%+v", snap)
	}

	// 3. 后续 Check 遇到同一坏版本不再下载/安装。
	svc.Check()
	waitFor(t, 3*time.Second, "跳过坏版本后检查结束", func() bool { return !svc.isCheckingForTest() })
	if _, ah := fx.counts(); ah != 0 {
		t.Fatalf("坏版本 1.6.0 不得再次下载，archiveHits = %d", ah)
	}
	if err := svc.Install(); err == nil {
		t.Fatal("坏版本不得安装")
	}
	if s := svc.Status(); !strings.Contains(s.Error, "1.6.0") {
		t.Fatalf("Check 后仍应保留回滚与跳过提示：%+v", s)
	}

	// 4. 跳过只针对坏版本：服务器出现更高修复版 1.6.1 时可以正常下载到 ready。
	archive2 := makeTarGz(t, map[string][]byte{"app.txt": []byte("v2-fixed")})
	fx.mu.Lock()
	fx.version = "1.6.1"
	fx.archiveBody = archive2
	fx.size = int64(len(archive2))
	fx.sig2 = key.signArchive(archive2, "1.6.1")
	fx.mu.Unlock()
	svc.Check()
	s2 := waitPhase(t, svc, PhaseReady)
	if s2.Version != "1.6.1" || !s2.Installable {
		t.Fatalf("更高的新版本 1.6.1 应能正常下载到 ready：%+v", s2)
	}
}

func TestObserveRolledBackUpdatesStatusWithoutBlockingOnDiagnosticLog(t *testing.T) {
	key := newTestKey(t)
	logStarted := make(chan struct{})
	releaseLog := make(chan struct{})
	t.Cleanup(func() { close(releaseLog) })

	svc := New(Options{
		Current:       "1.5.0",
		Root:          t.TempDir(),
		PublicKey:     key.keyText(),
		Backend:       newTestBackend("1.5.0", key.pub),
		DeferRollback: true,
		RolledBack:    func() string { return "1.6.0" },
		Log: func(_ string, _ map[string]string) {
			close(logStarted)
			<-releaseLog
		},
	})
	if snap := svc.Status(); snap.Phase != PhaseIdle {
		t.Fatalf("DeferRollback=true 构造阶段不应消费回滚标记：%+v", snap)
	}

	done := make(chan struct{})
	go func() {
		ObserveRolledBack(svc)
		close(done)
	}()
	select {
	case <-done:
	case <-time.After(2 * time.Second):
		t.Fatal("ObserveRolledBack 同步等待了诊断落盘日志，阻塞了首窗关键路径")
	}
	if snap := svc.Status(); snap.Phase != PhaseError || !strings.Contains(snap.Error, "1.6.0") {
		t.Fatalf("ObserveRolledBack 返回后 Status 应立即显示回滚提示：%+v", snap)
	}
	select {
	case <-logStarted:
	case <-time.After(2 * time.Second):
		t.Fatal("异步诊断日志未触发")
	}
}

func TestUpToDateDoesNotDownloadAndCleansHistoricalCache(t *testing.T) {
	key := newTestKey(t)
	archive := makeTarGz(t, map[string][]byte{"app.txt": []byte("same")})

	for _, offered := range []string{"1.5.0", "1.4.9"} {
		t.Run("offered_"+offered, func(t *testing.T) {
			fx := newGiteaFixture(t, offered, archive, key.signArchive(archive, offered))
			root := t.TempDir()
			seedUpdateCacheFiles(t, root,
				"kacha-setup-1.4.0-amd64.exe",
				"kacha-setup-1.4.0-amd64.exe.sig",
				"kacha-1.3.0-windows-amd64.tar.gz",
				"kacha-1.5.0-windows-amd64.tar.gz.part",
			)
			svc := New(Options{
				Current: "1.5.0", Root: root, BaseURL: fx.base(), PublicKey: key.keyText(),
				Backend: newTestBackend("1.5.0", key.pub),
			})
			svc.Check()
			snap := waitPhase(t, svc, PhaseUpToDate)
			if snap.Verified || snap.Installable || snap.Downloaded != 0 {
				t.Fatalf("up_to_date 不应有下载或可装标记：%+v", snap)
			}
			if _, ah := fx.counts(); ah != 0 {
				t.Fatalf("已是最新或版本更旧时不得下载归档，archiveHits=%d", ah)
			}
			if names := dirFileNames(t, filepath.Join(root, "更新")); len(names) != 0 {
				t.Fatalf("检查为已是最新后应清理全部历史更新缓存文件，剩余 = %v", names)
			}
		})
	}
}

func TestReadyCacheFollowsDataRootMigrationIntoNewRoot(t *testing.T) {
	key := newTestKey(t)
	archive := makeTarGz(t, map[string][]byte{"app.txt": []byte("migrated-install-payload")})
	fx := newGiteaFixture(t, "1.6.0", archive, key.signArchive(archive, "1.6.0"))

	baseDir := t.TempDir()
	oldRoot := filepath.Join(baseDir, "old-root")
	if err := os.MkdirAll(oldRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	newRoot := filepath.Join(baseDir, "new-root")
	statePath := filepath.Join(baseDir, "shell-state.json")

	var mu sync.Mutex
	currentRoot := oldRoot

	b := newTestBackend("1.5.0", key.pub)
	svc := New(Options{
		Current: "1.5.0", RootFunc: func() string { mu.Lock(); defer mu.Unlock(); return currentRoot },
		BaseURL: fx.base(), PublicKey: key.keyText(), Backend: b,
	})

	svc.Check()
	waitPhase(t, svc, PhaseReady)

	// 真实数据根迁移（复制校验后切换），ready 阶段不被拦截。
	report, err := moveroot.Migrate(oldRoot, newRoot, statePath, nil)
	if err != nil {
		t.Fatalf("ready 状态下迁移数据根必须成功：%v", err)
	}
	mu.Lock()
	currentRoot = report.Target
	mu.Unlock()

	// 破坏旧数据根里的缓存归档：若服务误读旧根路径，Install 的完整性复核必然失败！
	if err := os.WriteFile(filepath.Join(oldRoot, "更新", "kacha-1.6.0-windows-amd64.tar.gz"), []byte("broken-old-root"), 0o644); err != nil {
		t.Fatal(err)
	}

	if err := svc.Install(); err != nil {
		t.Fatalf("迁移完成后必须直接在新根中继续 Install 成功：%v", err)
	}
	if string(b.lastInstallData) != string(archive) {
		t.Fatal("Install 使用的缓存字节不是迁移到新根的已验签归档")
	}
	if names := dirFileNames(t, filepath.Join(newRoot, "更新")); len(names) != 0 {
		t.Fatalf("新根中的缓存归档安装后应清理：%v", names)
	}
}

func TestOfflineCheckFailsCleanlyWithoutInstalling(t *testing.T) {
	key := newTestKey(t)
	archive := makeTarGz(t, map[string][]byte{"app.txt": []byte("v2")})
	fx := newGiteaFixture(t, "1.6.0", archive, key.signArchive(archive, "1.6.0"))
	base := fx.base()
	fx.server.Close()

	svc := New(Options{
		Current: "1.5.0", Root: t.TempDir(), BaseURL: base, PublicKey: key.keyText(),
		Backend: newTestBackend("1.5.0", key.pub),
	})
	svc.Check()
	snap := waitPhaseNeverReady(t, svc, PhaseError, 5*time.Second)
	if snap.Error == "" || snap.Installable {
		t.Fatalf("离线检查失败应有原因且不可装：%+v", snap)
	}
	if err := svc.Install(); err == nil {
		t.Fatal("离线失败后不得安装")
	}
}

func TestDevCurrentVersionReachesReadyWithoutPanic(t *testing.T) {
	key := newTestKey(t)
	archive := makeTarGz(t, map[string][]byte{"app.txt": []byte("first-real-release")})
	fx := newGiteaFixture(t, "0.1.0", archive, key.signArchive(archive, "0.1.0"))
	b := newTestBackend("dev", key.pub)
	b.skipVersionCompare = true
	svc := New(Options{
		Current: "dev", Root: t.TempDir(), BaseURL: fx.base(), PublicKey: key.keyText(), Backend: b,
		Enabled: func() bool { return true },
	})
	svc.Check()
	snap := waitPhase(t, svc, PhaseReady)
	if snap.Version != "0.1.0" || !snap.Installable {
		t.Fatalf("dev 当前版本下应能完成下载与原子落盘：%+v", snap)
	}
}
