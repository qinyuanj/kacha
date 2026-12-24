//go:build windows

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	"github.com/egoist/mygo"
	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/storage"
)

const (
	testSingleInstanceHelperEnv = "KACHA_TEST_SINGLE_INSTANCE_HELPER"
	testSingleInstanceModeEnv   = "KACHA_TEST_SI_MODE"
	testSingleInstanceAppEnv    = "KACHA_TEST_SI_APP"
	testSingleInstanceIDEnv     = "KACHA_TEST_SI_ID"
	testSingleInstanceReadyEnv  = "KACHA_TEST_SI_READY"
	testSingleInstanceActEnv    = "KACHA_TEST_SI_ACTIVATED"
	testSingleInstanceQuitEnv   = "KACHA_TEST_SI_TRIGGER_QUIT"
	testSingleInstanceFiredEnv  = "KACHA_TEST_SI_QUIT_FIRED"
	testSingleInstanceExitEnv   = "KACHA_TEST_SI_ALLOW_EXIT"
	testSingleInstanceDataEnv   = "KACHA_TEST_SI_DATA_OPENED"
)

const testSubprocessTimeout = 60 * time.Second

// lockedBuffer 保护 os/exec 后台复制协程写入的 stderr，避免父进程在子进程 Wait 前读取产生数据竞态。
type lockedBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *lockedBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *lockedBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

// helperProcess 用 close(done) 广播子进程退出，waitErr 在 close 前写入；
// 多个等待方与 Cleanup 可重复观察，不会因 channel 被消费一次而空等。
type helperProcess struct {
	done    chan struct{}
	waitErr error
}

// startHelperProcess 启动带独立 deadline 的子进程并统一注册 kill + Wait 回收，防止回归时挂死测试。
func startHelperProcess(t *testing.T, exe string, args []string, env []string, stderr *lockedBuffer) *helperProcess {
	t.Helper()
	ctx, cancel := context.WithTimeout(context.Background(), testSubprocessTimeout)
	cmd := exec.CommandContext(ctx, exe, args...)
	cmd.Env = env
	cmd.Stderr = stderr
	if err := cmd.Start(); err != nil {
		cancel()
		t.Fatalf("start helper failed: %v", err)
	}
	p := &helperProcess{done: make(chan struct{})}
	go func() {
		p.waitErr = cmd.Wait()
		close(p.done)
	}()
	t.Cleanup(func() {
		cancel()
		select {
		case <-p.done:
		case <-time.After(10 * time.Second):
		}
	})
	return p
}

// runHelperProcess 同步运行带独立 deadline 的子进程直至退出回收。
func runHelperProcess(exe string, args []string, env []string, stderr *lockedBuffer) error {
	return runHelperProcessInDir(exe, "", args, env, stderr)
}

func runHelperProcessInDir(exe, dir string, args []string, env []string, stderr *lockedBuffer) error {
	ctx, cancel := context.WithTimeout(context.Background(), testSubprocessTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, args...)
	if dir != "" {
		cmd.Dir = dir
	}
	cmd.Env = env
	cmd.Stderr = stderr
	return cmd.Run()
}

func TestMain(m *testing.M) {
	if os.Getenv(testSingleInstanceHelperEnv) == "1" {
		os.Exit(runSingleInstanceSubprocessHelper())
	}
	os.Exit(m.Run())
}

func runSingleInstanceSubprocessHelper() int {
	mode := os.Getenv(testSingleInstanceModeEnv)
	name := os.Getenv(testSingleInstanceAppEnv)
	identifier := os.Getenv(testSingleInstanceIDEnv)
	readyFile := os.Getenv(testSingleInstanceReadyEnv)
	activatedFile := os.Getenv(testSingleInstanceActEnv)
	triggerQuitFile := os.Getenv(testSingleInstanceQuitEnv)
	quitFiredFile := os.Getenv(testSingleInstanceFiredEnv)
	allowExitFile := os.Getenv(testSingleInstanceExitEnv)
	dataOpenedFile := os.Getenv(testSingleInstanceDataEnv)

	mygo.App.SetName(name)
	guard, acquired, guardErr := acquireSingleInstanceGuard(identifier, mygo.App.Name())
	if guardErr != nil {
		log.Printf("helper identity mutex failed: %v", guardErr)
		return 5
	}
	if !acquired {
		return 0
	}
	defer func() {
		_ = guard.Release()
	}()

	// 与 main 启动一致：先解析实际数据根并取得实际根跨进程写锁，再允许打开数据根。
	root, stateFile, rootGuard, rootErr := acquireStartupDataRoot()
	if rootErr != nil {
		log.Printf("helper data root lock failed: %v", rootErr)
		return 6
	}
	// MYGO_GENERATE 下与 main 走同一协议/服务绑定路径，再调 mygo.App.Run() 实际写出 TS 绑定文件。
	if os.Getenv("MYGO_GENERATE") != "" {
		roots := dataroot.NewRoots(root)
		roots.AttachGuard(rootGuard)
		if err := bindDesktopServices(root, stateFile, roots); err != nil {
			log.Printf("helper generate bindDesktopServices failed: %v", err)
			return 7
		}
		if mygo.Theme.Source() != mygo.ThemeSystem {
			log.Printf("helper generate unexpectedly modified theme source: %q", mygo.Theme.Source())
			return 9
		}
		if err := mygo.App.Run(); err != nil {
			log.Printf("helper generate App.Run failed: %v", err)
			return 8
		}
		return 0
	}
	mygo.App.OnQuit(func() {
		_ = rootGuard.Release()
	})
	defer func() {
		_ = rootGuard.Release()
	}()

	// 只有取得身份锁与实际数据根锁后才模拟打开数据根（标记原子发布）。
	if dataOpenedFile != "" {
		if err := writeTestMarker(dataOpenedFile, "opened"); err != nil {
			log.Printf("helper write data marker failed: %v", err)
			return 2
		}
	}

	if mode == "once" {
		mygo.App.WhenReady(func() {
			if readyFile != "" {
				_ = writeTestMarker(readyFile, "ready")
			}
			mygo.App.Quit()
		})
		if err := mygo.App.Run(); err != nil {
			log.Printf("helper App.Run failed: %v", err)
			return 3
		}
		return 0
	}

	if activatedFile != "" {
		mygo.App.OnSecondInstance(func(args []string, _ string) {
			_ = writeTestMarker(activatedFile, strings.Join(args, "\n"))
			if mode == "short-primary" {
				mygo.App.Quit()
			}
		})
	}

	if quitFiredFile != "" {
		// 注册在 acquireSingleInstanceGuard 之后：当此处执行时，named mutex 应已在退出回调中释放。
		mygo.App.OnQuit(func() {
			_ = writeTestMarker(quitFiredFile, "quit-fired")
			if allowExitFile != "" {
				// 兜底超时仅防测试崩溃后永久悬挂；父进程清理会写 allowExit，且会显式断言首实例在放行前未退出。
				deadline := time.Now().Add(45 * time.Second)
				for time.Now().Before(deadline) {
					if _, err := os.Stat(allowExitFile); err == nil {
						return
					}
					time.Sleep(20 * time.Millisecond)
				}
			}
		})
	}

	mygo.App.WhenReady(func() {
		if readyFile != "" {
			_ = writeTestMarker(readyFile, "ready")
		}
		if triggerQuitFile != "" {
			go func() {
				deadline := time.Now().Add(20 * time.Second)
				for time.Now().Before(deadline) {
					if _, err := os.Stat(triggerQuitFile); err == nil {
						mygo.App.Quit()
						return
					}
					time.Sleep(20 * time.Millisecond)
				}
				mygo.App.Quit()
			}()
		}
	})

	if err := mygo.App.Run(); err != nil {
		log.Printf("helper App.Run failed: %v", err)
		return 4
	}
	return 0
}

// writeTestMarker 先写临时文件再原子改名发布：Stat 到目标路径时内容必然完整，
// 消除「Stat 到已创建但尚未写完的文件，ReadFile 读到空/半截内容」的发布竞态。
func writeTestMarker(path, content string) error {
	if path == "" {
		return nil
	}
	tmp, err := os.CreateTemp(filepath.Dir(path), ".marker-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	defer os.Remove(tmpName)
	if _, err := tmp.WriteString(content); err != nil {
		_ = tmp.Close()
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	return os.Rename(tmpName, path)
}

func testShortPathWin(dir string) string {
	p, err := syscall.UTF16PtrFromString(dir)
	if err != nil {
		return ""
	}
	buf := make([]uint16, syscall.MAX_PATH)
	for {
		n, err := syscall.GetShortPathName(p, &buf[0], uint32(len(buf)))
		if err != nil || n == 0 {
			return ""
		}
		if int(n) < len(buf) {
			return syscall.UTF16ToString(buf[:n])
		}
		buf = make([]uint16, n)
	}
}

func mygoSocketFileName(name string) string {
	sum := sha256.Sum256([]byte(name))
	return "mygo--1-" + hex.EncodeToString(sum[:6]) + ".sock"
}

func buildIsolatedEnv(tempDir, localAppData, appData string, extra map[string]string) []string {
	overrides := map[string]string{
		"TEMP":                      tempDir,
		"TMP":                       tempDir,
		"LOCALAPPDATA":              localAppData,
		"APPDATA":                   appData,
		testSingleInstanceHelperEnv: "1",
		"MYGO_GENERATE":             "",
	}
	for k, v := range extra {
		overrides[k] = v
	}
	var env []string
	for _, entry := range os.Environ() {
		key, _, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		skip := false
		for ovKey := range overrides {
			if strings.EqualFold(key, ovKey) {
				skip = true
				break
			}
		}
		if !skip {
			env = append(env, entry)
		}
	}
	for k, v := range overrides {
		if v == "" && k == "MYGO_GENERATE" {
			continue
		}
		env = append(env, k+"="+v)
	}
	return env
}

func waitForFile(t *testing.T, path string, timeout time.Duration, p *helperProcess, stderr *lockedBuffer) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		select {
		case <-p.done:
			// 子进程刚写完标记即退出时，done 触发后再 Stat 复查一次。
			if _, err := os.Stat(path); err == nil {
				return
			}
			t.Fatalf("子进程提前退出 (%v)，等待文件 %s 失败；stderr:\n%s", p.waitErr, path, stderr.String())
		default:
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("等待文件 %s 超时 (%v)；stderr:\n%s", path, timeout, stderr.String())
}

func waitForStderr(t *testing.T, stderr *lockedBuffer, substr string, timeout time.Duration, p *helperProcess) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if strings.Contains(stderr.String(), substr) {
			return
		}
		select {
		case <-p.done:
			if strings.Contains(stderr.String(), substr) {
				return
			}
			t.Fatalf("子进程在输出预期日志 %q 前退出 (%v)；stderr:\n%s", substr, p.waitErr, stderr.String())
		default:
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("等待 stderr 包含 %q 超时 (%v)，实际 stderr:\n%s", substr, timeout, stderr.String())
}

func TestSingleInstanceIdentitySeparatesDevAndProd(t *testing.T) {
	cases := []struct {
		bundledName string
		wantID      string
		wantName    string
		wantMutex   string
	}{
		// 正式版与 mygo build -debug（打包名均为 "Kacha"）及未打包运行时（如 exe 名 "desktop"）都归既定正式互斥量。
		{"Kacha", "app.kacha.desktop", "Kacha", `Local\kacha-single-instance-7c3f6f5d5ce460f7`},
		{"desktop", "app.kacha.desktop", "Kacha", `Local\kacha-single-instance-7c3f6f5d5ce460f7`},
		// mygo dev 开发版保持独立标识与名称。
		{"Kacha Dev", "app.kacha.desktop.dev", "Kacha Dev", `Local\kacha-single-instance-9f26a6463ffa5d35`},
	}
	for _, tc := range cases {
		t.Run(tc.bundledName, func(t *testing.T) {
			gotID, gotName := singleInstanceIdentity(tc.bundledName)
			if gotID != tc.wantID || gotName != tc.wantName {
				t.Fatalf("singleInstanceIdentity(%q) = (%q, %q), want (%q, %q)", tc.bundledName, gotID, gotName, tc.wantID, tc.wantName)
			}
			if gotMutex := singleInstanceMutexName(gotID, gotName); gotMutex != tc.wantMutex {
				t.Fatalf("mutex = %q, want %q", gotMutex, tc.wantMutex)
			}
		})
	}
}

func TestResolveAppIdentityKeepsDevNameAndIsolatesUserData(t *testing.T) {
	origName := mygo.App.Name()
	t.Cleanup(func() { mygo.App.SetName(origName) })
	appData := t.TempDir()
	t.Setenv("APPDATA", appData)

	mygo.App.SetName("Kacha")
	prodID, prodName := resolveAppIdentity()
	if prodID != "app.kacha.desktop" || prodName != "Kacha" || mygo.App.Name() != "Kacha" {
		t.Fatalf("prod resolve = (%q, %q), App.Name=%q", prodID, prodName, mygo.App.Name())
	}
	prodUserData, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		t.Fatal(err)
	}
	if prodUserData != filepath.Join(appData, "Kacha") {
		t.Fatalf("prod PathUserData = %q, want %q", prodUserData, filepath.Join(appData, "Kacha"))
	}

	// 未打包运行时 App.Name() 为可执行文件名（如 "desktop"），必须 SetName 回正式名 "Kacha"。
	mygo.App.SetName("desktop")
	fallbackID, fallbackName := resolveAppIdentity()
	if fallbackID != "app.kacha.desktop" || fallbackName != "Kacha" || mygo.App.Name() != "Kacha" {
		t.Fatalf("unbundled resolve = (%q, %q), App.Name=%q, want fallback SetName to Kacha", fallbackID, fallbackName, mygo.App.Name())
	}
	fallbackUserData, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		t.Fatal(err)
	}
	if fallbackUserData != prodUserData {
		t.Fatalf("unbundled fallback PathUserData = %q, want prod %q", fallbackUserData, prodUserData)
	}

	mygo.App.SetName("Kacha Dev")
	devID, devName := resolveAppIdentity()
	if devID != "app.kacha.desktop.dev" || devName != "Kacha Dev" || mygo.App.Name() != "Kacha Dev" {
		t.Fatalf("dev resolve = (%q, %q), App.Name=%q; SetName must not overwrite dev back to Kacha", devID, devName, mygo.App.Name())
	}
	devUserData, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		t.Fatal(err)
	}
	if devUserData != filepath.Join(appData, "Kacha Dev") || devUserData == prodUserData {
		t.Fatalf("dev PathUserData = %q, prod = %q", devUserData, prodUserData)
	}
}

func TestSingleInstanceDevAndProdMutexCoexist(t *testing.T) {
	// OS 级双互斥量共存测试只使用本次运行独有的测试标识，绝不触碰真实产品或开发互斥量。
	safeTestName := strings.NewReplacer("/", "-", " ", "-").Replace(t.Name())
	nonce := fmt.Sprintf("%s-%d-%d", safeTestName, os.Getpid(), time.Now().UnixNano())
	prodMutex := singleInstanceMutexName("app.kacha.test.coexist.prod."+nonce, "KachaTestProd-"+nonce)
	devMutex := singleInstanceMutexName("app.kacha.test.coexist.dev."+nonce, "KachaTestDev-"+nonce)
	if prodMutex == devMutex {
		t.Fatalf("synthetic prod/dev mutex collided: %q", prodMutex)
	}

	// 实测第一把测试互斥量持有时，另一把仍可取得；同一把再次申请则报告已存在，证明互斥语义真实有效。
	dropProd, existsProd, err := acquirePlatformSingleInstanceMutex(prodMutex)
	if err != nil || existsProd || dropProd == nil {
		t.Fatalf("acquire prod mutex failed: exists=%v err=%v", existsProd, err)
	}
	defer func() { _ = dropProd() }()
	if _, existsAgain, err := acquirePlatformSingleInstanceMutex(prodMutex); err != nil || !existsAgain {
		t.Fatalf("same test mutex while held = (exists=%v, err=%v), want exists=true", existsAgain, err)
	}
	dropDev, existsDev, err := acquirePlatformSingleInstanceMutex(devMutex)
	if err != nil || existsDev || dropDev == nil {
		t.Fatalf("dev mutex blocked while prod held: exists=%v err=%v", existsDev, err)
	}
	_ = dropDev()
}

func TestSingleInstanceMutexIdempotentRelease(t *testing.T) {
	name := singleInstanceMutexName("app.kacha.test.idempotent", fmt.Sprintf("probe-%d", time.Now().UnixNano()))
	drop1, exists1, err1 := acquirePlatformSingleInstanceMutex(name)
	if err1 != nil || exists1 || drop1 == nil {
		t.Fatalf("first acquire = (drop=%v, exists=%v, err=%v), want acquired", drop1 != nil, exists1, err1)
	}
	guard1 := &singleInstanceGuard{drop: drop1}
	defer func() { _ = guard1.Release() }()

	_, exists2, err2 := acquirePlatformSingleInstanceMutex(name)
	if err2 != nil || !exists2 {
		t.Fatalf("second acquire while held = (exists=%v, err=%v), want alreadyExists=true", exists2, err2)
	}

	if err := guard1.Release(); err != nil {
		t.Fatalf("first Release failed: %v", err)
	}
	if err := guard1.Release(); err != nil {
		t.Fatalf("second idempotent Release failed: %v", err)
	}

	drop3, exists3, err3 := acquirePlatformSingleInstanceMutex(name)
	if err3 != nil || exists3 || drop3 == nil {
		t.Fatalf("acquire after Release = (drop=%v, exists=%v, err=%v), want acquired", drop3 != nil, exists3, err3)
	}
	_ = drop3()
}

func TestSingleInstanceShortPathActivatesExistingWindowCallback(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	shortBase, err := os.MkdirTemp("", "ks*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortBase) })

	testName := fmt.Sprintf("KachaSI%d", time.Now().UnixNano()%1_000_000)
	testID := fmt.Sprintf("app.kacha.test.short.%d", time.Now().UnixNano())
	sockName := mygoSocketFileName(testName)
	sockPath := filepath.Join(shortBase, sockName)
	if len(sockPath) >= 100 {
		shortResolved := testShortPathWin(shortBase)
		if shortResolved == "" || len(filepath.Join(shortResolved, sockName)) >= 100 {
			t.Fatalf("短路径前置条件不满足：%q (len=%d)", sockPath, len(sockPath))
		}
	}

	coordDir := t.TempDir()
	ready1 := filepath.Join(coordDir, "ready1")
	activated := filepath.Join(coordDir, "activated")
	data1 := filepath.Join(coordDir, "data1")
	data2 := filepath.Join(coordDir, "data2")
	ready3 := filepath.Join(coordDir, "ready3")

	stderr1 := &lockedBuffer{}
	done1 := startHelperProcess(t, exe, nil, buildIsolatedEnv(shortBase, shortBase, coordDir, map[string]string{
		testSingleInstanceModeEnv:  "short-primary",
		testSingleInstanceAppEnv:   testName,
		testSingleInstanceIDEnv:    testID,
		testSingleInstanceReadyEnv: ready1,
		testSingleInstanceActEnv:   activated,
		testSingleInstanceDataEnv:  data1,
	}), stderr1)

	waitForFile(t, ready1, 15*time.Second, done1, stderr1)

	// 第二实例在短路径下应经 MyGo 原生单实例转发，触发已有实例激活回调且不打开数据根。
	stderr2 := &lockedBuffer{}
	if err := runHelperProcess(exe, []string{"--activate-probe"}, buildIsolatedEnv(shortBase, shortBase, coordDir, map[string]string{
		testSingleInstanceModeEnv: "once",
		testSingleInstanceAppEnv:  testName,
		testSingleInstanceIDEnv:   testID,
		testSingleInstanceDataEnv: data2,
	}), stderr2); err != nil {
		t.Fatalf("second instance exited with error: %v\nstderr:\n%s", err, stderr2.String())
	}
	if _, err := os.Stat(data2); !os.IsNotExist(err) {
		t.Fatalf("短路径第二实例不应打开数据根，但检测到标记文件 %s", data2)
	}
	if strings.Contains(stderr2.String(), "单实例互斥量") {
		t.Fatalf("短路径第二实例应由原生单实例转发，不应落入 named mutex 拦截：%s", stderr2.String())
	}

	waitForFile(t, activated, 15*time.Second, done1, stderr1)
	actBytes, err := os.ReadFile(activated)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(actBytes), "--activate-probe") {
		t.Fatalf("OnSecondInstance 回调未收到第二实例参数，实际 %q", string(actBytes))
	}

	select {
	case <-done1.done:
		if done1.waitErr != nil {
			t.Fatalf("primary exited with error: %v\nstderr:\n%s", done1.waitErr, stderr1.String())
		}
	case <-time.After(15 * time.Second):
		t.Fatalf("primary did not exit after quit; stderr:\n%s", stderr1.String())
	}

	// 第一实例退出释放锁后，新实例应可正常启动。
	stderr3 := &lockedBuffer{}
	if err := runHelperProcess(exe, nil, buildIsolatedEnv(shortBase, shortBase, coordDir, map[string]string{
		testSingleInstanceModeEnv:  "once",
		testSingleInstanceAppEnv:   testName,
		testSingleInstanceIDEnv:    testID,
		testSingleInstanceReadyEnv: ready3,
	}), stderr3); err != nil {
		t.Fatalf("third instance after quit failed: %v\nstderr:\n%s", err, stderr3.String())
	}
	if _, err := os.Stat(ready3); err != nil {
		t.Fatalf("退出后新实例未能正常进入 ready: %v\nstderr:\n%s", err, stderr3.String())
	}
}

func TestSingleInstanceLongTempBlockedByNamedMutexAndReleasedOnQuit(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	// 每段目录均为 8 字符纯 ASCII（本身就是合法 8.3 短名），保证 GetShortPathName 无法缩短路径，
	// 使完整 socket 路径与 8.3 路径都确定 >= 100 字节，稳定触发 MyGo beta.15 fail-open。
	coordDir := t.TempDir()
	segments := []string{"a1111111", "b2222222", "c3333333", "d4444444", "e5555555", "f6666666", "g7777777", "h8888888", "i9999999", "j0000000"}
	longTemp := filepath.Join(append([]string{coordDir, "t1234567"}, segments...)...)
	longLocal := filepath.Join(append([]string{coordDir, "l1234567"}, segments...)...)
	if err := os.MkdirAll(longTemp, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.MkdirAll(longLocal, 0o755); err != nil {
		t.Fatal(err)
	}

	testName := fmt.Sprintf("KachaLong%d", time.Now().UnixNano()%1_000_000)
	testID := fmt.Sprintf("app.kacha.test.long.%d", time.Now().UnixNano())
	sockName := mygoSocketFileName(testName)
	for label, dir := range map[string]string{"longTemp": longTemp, "longLocal": longLocal} {
		fullSock := filepath.Join(dir, sockName)
		if len(fullSock) < 100 {
			t.Fatalf("%s socket 路径必须 >= 100 字节，实际 %d (%q)", label, len(fullSock), fullSock)
		}
		if sp := testShortPathWin(dir); sp != "" && len(filepath.Join(sp, sockName)) < 100 {
			t.Fatalf("%s 存在短于 100 字节的 8.3 短路径：%q -> %q", label, dir, sp)
		}
	}

	ready1 := filepath.Join(coordDir, "ready1")
	data1 := filepath.Join(coordDir, "data1")
	data2 := filepath.Join(coordDir, "data2")
	triggerQuit := filepath.Join(coordDir, "trigger-quit")
	quitFired := filepath.Join(coordDir, "quit-fired")
	allowExit := filepath.Join(coordDir, "allow-exit")
	ready3 := filepath.Join(coordDir, "ready3")
	data3 := filepath.Join(coordDir, "data3")

	stderr1 := &lockedBuffer{}
	done1 := startHelperProcess(t, exe, nil, buildIsolatedEnv(longTemp, longLocal, coordDir, map[string]string{
		testSingleInstanceModeEnv:  "long-primary",
		testSingleInstanceAppEnv:   testName,
		testSingleInstanceIDEnv:    testID,
		testSingleInstanceReadyEnv: ready1,
		testSingleInstanceDataEnv:  data1,
		testSingleInstanceQuitEnv:  triggerQuit,
		testSingleInstanceFiredEnv: quitFired,
		testSingleInstanceExitEnv:  allowExit,
	}), stderr1)
	t.Cleanup(func() {
		_ = writeTestMarker(allowExit, "cleanup")
	})

	waitForFile(t, ready1, 15*time.Second, done1, stderr1)
	waitForStderr(t, stderr1, "runs without the single instance lock", 10*time.Second, done1)

	// 同版第二实例在长 TEMP 下会经历 MyGo fail-open，必须被 Kacha named mutex 拦截并记录诊断日志、且不打开数据根。
	stderr2 := &lockedBuffer{}
	if err := runHelperProcess(exe, nil, buildIsolatedEnv(longTemp, longLocal, coordDir, map[string]string{
		testSingleInstanceModeEnv: "once",
		testSingleInstanceAppEnv:  testName,
		testSingleInstanceIDEnv:   testID,
		testSingleInstanceDataEnv: data2,
	}), stderr2); err != nil {
		t.Fatalf("long-temp second instance exited with error: %v\nstderr:\n%s", err, stderr2.String())
	}
	if _, err := os.Stat(data2); !os.IsNotExist(err) {
		t.Fatalf("长 TEMP 第二实例被 named mutex 拦截后不应打开数据根，但检测到 %s", data2)
	}
	wantMutex := singleInstanceMutexName(testID, testName)
	if !strings.Contains(stderr2.String(), wantMutex) {
		t.Fatalf("长 TEMP 第二实例被拦截时应记录互斥量诊断日志 %q，实际 stderr:\n%s", wantMutex, stderr2.String())
	}

	// 触发第一实例退出回调：在其 OnQuit 释放互斥量后、进程彻底结束前（模拟 Relaunch 交接窗口），
	// 新实例已能立即取得 named mutex 并正常启动。
	if err := writeTestMarker(triggerQuit, "quit"); err != nil {
		t.Fatal(err)
	}
	waitForFile(t, quitFired, 15*time.Second, done1, stderr1)

	stderr3 := &lockedBuffer{}
	done3 := startHelperProcess(t, exe, nil, buildIsolatedEnv(longTemp, longLocal, coordDir, map[string]string{
		testSingleInstanceModeEnv:  "once",
		testSingleInstanceAppEnv:   testName,
		testSingleInstanceIDEnv:    testID,
		testSingleInstanceReadyEnv: ready3,
		testSingleInstanceDataEnv:  data3,
	}), stderr3)
	waitForFile(t, ready3, 15*time.Second, done3, stderr3)

	// 严格证明锁是在首实例 OnQuit 回调内提前释放，而非首实例退出后由 OS 回收句柄：
	// 在写 allowExit 放行首实例退出之前，首实例必须仍未退出，且新实例已拿到互斥量进入 ready。
	select {
	case <-done1.done:
		t.Fatalf("首实例在 OnQuit 屏障放行前已退出 (%v)，互斥量可能由 OS 回收而非 OnQuit 释放；stderr:\n%s", done1.waitErr, stderr1.String())
	default:
	}
	if _, err := os.Stat(data3); err != nil {
		t.Fatalf("退出回调释放锁后新实例未正常初始化数据根: %v\nstderr:\n%s", err, stderr3.String())
	}

	if err := writeTestMarker(allowExit, "go"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done3.done:
		if done3.waitErr != nil {
			t.Fatalf("relaunch instance exited with error: %v\nstderr:\n%s", done3.waitErr, stderr3.String())
		}
	case <-time.After(15 * time.Second):
		t.Fatalf("relaunch instance did not exit in time; stderr:\n%s", stderr3.String())
	}
	select {
	case <-done1.done:
		if done1.waitErr != nil {
			t.Fatalf("long-temp primary exited with error: %v\nstderr:\n%s", done1.waitErr, stderr1.String())
		}
	case <-time.After(15 * time.Second):
		t.Fatalf("long-temp primary did not exit after allowExit; stderr:\n%s", stderr1.String())
	}
}

func TestSingleInstanceIdentityMutexFailsClosed(t *testing.T) {
	const name = `Local\kacha-test-mutex-failclosed`
	if g, acquired, err := acquireIdentityMutex(name, func(string) (func() error, bool, error) {
		return nil, false, errors.New("simulated CreateMutex failure")
	}); err == nil || acquired || g != nil {
		t.Fatalf("unknown mutex error must fail closed: g=%v acquired=%v err=%v", g, acquired, err)
	}
	if g, acquired, err := acquireIdentityMutex(name, func(string) (func() error, bool, error) {
		return nil, false, nil
	}); err == nil || acquired || g != nil {
		t.Fatalf("nil drop handle without error must fail closed: g=%v acquired=%v err=%v", g, acquired, err)
	}
	if g, acquired, err := acquireIdentityMutex(name, func(string) (func() error, bool, error) {
		return nil, true, nil
	}); err != nil || acquired || g != nil {
		t.Fatalf("alreadyExists should be clean non-acquired duplicate: g=%v acquired=%v err=%v", g, acquired, err)
	}
	dropped := 0
	g, acquired, err := acquireIdentityMutex(name, func(string) (func() error, bool, error) {
		return func() error { dropped++; return nil }, false, nil
	})
	if err != nil || !acquired || g == nil {
		t.Fatalf("successful acquire = (%v, %v, %v)", g, acquired, err)
	}
	_ = g.Release()
	_ = g.Release()
	if dropped != 1 {
		t.Fatalf("guard Release must drop handle once, got %d", dropped)
	}
}

func TestProdMigrateIntoDevDefaultRootBlocksLaterDevStartup(t *testing.T) {
	prodSrc := t.TempDir()
	if err := os.WriteFile(filepath.Join(prodSrc, "board.json"), []byte(`{"prod":true}`), 0o644); err != nil {
		t.Fatal(err)
	}
	roots := dataroot.NewRoots(prodSrc)
	prodGuard, err := dataroot.AcquireRootGuard(prodSrc)
	if err != nil {
		t.Fatal(err)
	}
	roots.AttachGuard(prodGuard)
	t.Cleanup(func() { _ = roots.ReleaseGuard() })
	prodState := filepath.Join(t.TempDir(), "shell-state.json")
	svc := storage.NewWithBusy(roots, prodState, nil)

	// 尚不存在的开发默认数据根（%AppData%\Kacha Dev\data 的等价隔离临时路径）。
	devAppData := t.TempDir()
	devDefaultRoot := filepath.Join(devAppData, "Kacha Dev", "data")
	if _, err := os.Stat(devDefaultRoot); !os.IsNotExist(err) {
		t.Fatalf("dev default root must not exist yet: %v", err)
	}

	// 正式版迁移到尚不存在的开发默认根并切换。
	o := svc.Move(devDefaultRoot)
	if !o.OK || roots.Current() != devDefaultRoot {
		t.Fatalf("prod Move into dev default root = %+v, current=%q", o, roots.Current())
	}

	// 后启动的开发版按自身数据根只读解析到同一 devDefaultRoot：取得实际根写锁时必须被拦截且不建状态文件。
	devState := dataroot.StatePath(filepath.Join(devAppData, "Kacha Dev"))
	devPlan, err := dataroot.Plan(devState, devDefaultRoot)
	if err != nil || devPlan.Root != devDefaultRoot {
		t.Fatalf("dev Plan = %+v, %v", devPlan, err)
	}
	if _, err := dataroot.AcquireRootGuard(devPlan.Root); !errors.Is(err, dataroot.ErrRootOccupied) {
		t.Fatalf("dev startup must be blocked from writing prod-occupied root, err=%v", err)
	}
	if _, statErr := os.Stat(devState); !os.IsNotExist(statErr) {
		t.Fatalf("被拒启动前不应写入开发版 shell-state.json: %v", statErr)
	}
}

func TestDifferentIdentitiesSharingActualRootAreMutuallyExcluded(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	shortTemp, err := os.MkdirTemp("", "kr*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortTemp) })

	appDataA := t.TempDir()
	appDataB := t.TempDir()
	nonce := time.Now().UnixNano()
	nameA := fmt.Sprintf("KachaRootA%d", nonce%1_000_000)
	nameB := fmt.Sprintf("KachaRootB%d", nonce%1_000_000)
	idA := fmt.Sprintf("app.kacha.test.rootA.%d", nonce)
	idB := fmt.Sprintf("app.kacha.test.rootB.%d", nonce)

	sharedRoot := filepath.Join(appDataA, nameA, "data") // A 的默认实际数据根
	if err := os.MkdirAll(sharedRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(sharedRoot, "sentinel.txt")
	if err := os.WriteFile(sentinel, []byte("untouched"), 0o644); err != nil {
		t.Fatal(err)
	}

	// B 的不同身份 shell-state.json 显式指向同一个实际根（如迁移或自定义路径重合）。
	stateB := dataroot.StatePath(filepath.Join(appDataB, nameB))
	if err := dataroot.Remember(stateB, sharedRoot, ""); err != nil {
		t.Fatal(err)
	}
	oldStateTime := time.Now().Add(-2 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(stateB, oldStateTime, oldStateTime); err != nil {
		t.Fatal(err)
	}
	stateBBefore, err := os.ReadFile(stateB)
	if err != nil {
		t.Fatal(err)
	}
	stateBInfoBefore, err := os.Stat(stateB)
	if err != nil {
		t.Fatal(err)
	}

	coord := t.TempDir()
	ready1 := filepath.Join(coord, "ready1")
	data1 := filepath.Join(coord, "data1")
	triggerQuit := filepath.Join(coord, "trigger-quit")
	quitFired := filepath.Join(coord, "quit-fired")
	allowExit := filepath.Join(coord, "allow-exit")

	stderr1 := &lockedBuffer{}
	done1 := startHelperProcess(t, exe, nil, buildIsolatedEnv(shortTemp, shortTemp, appDataA, map[string]string{
		testSingleInstanceModeEnv:  "root-hold",
		testSingleInstanceAppEnv:   nameA,
		testSingleInstanceIDEnv:    idA,
		testSingleInstanceReadyEnv: ready1,
		testSingleInstanceDataEnv:  data1,
		testSingleInstanceQuitEnv:  triggerQuit,
		testSingleInstanceFiredEnv: quitFired,
		testSingleInstanceExitEnv:  allowExit,
	}), stderr1)
	t.Cleanup(func() { _ = writeTestMarker(allowExit, "cleanup") })
	waitForFile(t, ready1, 15*time.Second, done1, stderr1)
	waitForFile(t, data1, 15*time.Second, done1, stderr1)

	// B 持不同身份（原生锁与身份 mutex 均独立可通过），但解析到同一实际根，必须在打开数据根前明确失败。
	data2 := filepath.Join(coord, "data2")
	stderr2 := &lockedBuffer{}
	err = runHelperProcess(exe, []string{"--cross-identity-root"}, buildIsolatedEnv(shortTemp, shortTemp, appDataB, map[string]string{
		testSingleInstanceModeEnv: "once",
		testSingleInstanceAppEnv:  nameB,
		testSingleInstanceIDEnv:   idB,
		testSingleInstanceDataEnv: data2,
	}), stderr2)
	if err == nil {
		t.Fatalf("B sharing A's effective root must fail non-zero; stderr:\n%s", stderr2.String())
	}
	if _, statErr := os.Stat(data2); !os.IsNotExist(statErr) {
		t.Fatalf("B 被实际根锁拦截后不应打开数据根: %v", statErr)
	}
	if !strings.Contains(stderr2.String(), "helper data root lock failed") {
		t.Fatalf("B 应记录实际根占用诊断日志，实际 stderr:\n%s", stderr2.String())
	}
	if got, readErr := os.ReadFile(sentinel); readErr != nil || string(got) != "untouched" {
		t.Fatalf("shared root sentinel modified: %q %v", got, readErr)
	}
	stateBAfter, err := os.ReadFile(stateB)
	if err != nil {
		t.Fatal(err)
	}
	stateBInfoAfter, err := os.Stat(stateB)
	if err != nil {
		t.Fatal(err)
	}
	if !bytes.Equal(stateBAfter, stateBBefore) || !stateBInfoAfter.ModTime().Equal(stateBInfoBefore.ModTime()) {
		t.Fatalf("被拒启动不得改写或等字节重写 shell-state.json：bytesEqual=%v mtime=%v vs %v",
			bytes.Equal(stateBAfter, stateBBefore), stateBInfoAfter.ModTime(), stateBInfoBefore.ModTime())
	}

	// A 退出后实际根锁释放，B 可正常启动同一实际根。
	if err := writeTestMarker(triggerQuit, "quit"); err != nil {
		t.Fatal(err)
	}
	waitForFile(t, quitFired, 15*time.Second, done1, stderr1)
	if err := writeTestMarker(allowExit, "go"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done1.done:
		if done1.waitErr != nil {
			t.Fatalf("A exited with error: %v", done1.waitErr)
		}
	case <-time.After(15 * time.Second):
		t.Fatalf("A did not exit in time; stderr:\n%s", stderr1.String())
	}

	data3 := filepath.Join(coord, "data3")
	ready3 := filepath.Join(coord, "ready3")
	stderr3 := &lockedBuffer{}
	if err := runHelperProcess(exe, nil, buildIsolatedEnv(shortTemp, shortTemp, appDataB, map[string]string{
		testSingleInstanceModeEnv:  "once",
		testSingleInstanceAppEnv:   nameB,
		testSingleInstanceIDEnv:    idB,
		testSingleInstanceDataEnv:  data3,
		testSingleInstanceReadyEnv: ready3,
	}), stderr3); err != nil {
		t.Fatalf("B after A quit should acquire released root and start: %v\nstderr:\n%s", err, stderr3.String())
	}
	if _, err := os.Stat(data3); err != nil {
		t.Fatalf("B ready marker missing: %v", err)
	}
}

func TestMyGoGenerateBypassesOccupiedRootWithoutTouchingData(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	shortTemp, err := os.MkdirTemp("", "kg*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortTemp) })

	appDataA := t.TempDir()
	appDataB := t.TempDir()
	nonce := time.Now().UnixNano()
	nameA := fmt.Sprintf("KachaGenA%d", nonce%1_000_000)
	nameB := fmt.Sprintf("KachaGenB%d", nonce%1_000_000)
	idA := fmt.Sprintf("app.kacha.test.genA.%d", nonce)
	idB := fmt.Sprintf("app.kacha.test.genB.%d", nonce)

	sharedRoot := filepath.Join(appDataA, nameA, "data")
	if err := os.MkdirAll(sharedRoot, 0o755); err != nil {
		t.Fatal(err)
	}
	sentinel := filepath.Join(sharedRoot, "sentinel.txt")
	if err := writeTestMarker(sentinel, "untouched"); err != nil {
		t.Fatal(err)
	}

	userDataB := filepath.Join(appDataB, nameB)
	stateB := dataroot.StatePath(userDataB)
	if err := dataroot.Remember(stateB, sharedRoot, ""); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Now().Add(-2 * time.Hour).Truncate(time.Second)
	if err := os.Chtimes(stateB, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	stateBefore, err := os.ReadFile(stateB)
	if err != nil {
		t.Fatal(err)
	}
	stateInfoBefore, err := os.Stat(stateB)
	if err != nil {
		t.Fatal(err)
	}
	entriesBefore, err := os.ReadDir(userDataB)
	if err != nil {
		t.Fatal(err)
	}

	// 进程 A（常规运行）持有 sharedRoot 的实际根写锁。
	coord := t.TempDir()
	ready1 := filepath.Join(coord, "ready1")
	data1 := filepath.Join(coord, "data1")
	triggerQuit := filepath.Join(coord, "trigger-quit")
	quitFired := filepath.Join(coord, "quit-fired")
	allowExit := filepath.Join(coord, "allow-exit")
	stderr1 := &lockedBuffer{}
	done1 := startHelperProcess(t, exe, nil, buildIsolatedEnv(shortTemp, shortTemp, appDataA, map[string]string{
		testSingleInstanceModeEnv:  "root-hold",
		testSingleInstanceAppEnv:   nameA,
		testSingleInstanceIDEnv:    idA,
		testSingleInstanceReadyEnv: ready1,
		testSingleInstanceDataEnv:  data1,
		testSingleInstanceQuitEnv:  triggerQuit,
		testSingleInstanceFiredEnv: quitFired,
		testSingleInstanceExitEnv:  allowExit,
	}), stderr1)
	t.Cleanup(func() { _ = writeTestMarker(allowExit, "cleanup") })
	waitForFile(t, ready1, 15*time.Second, done1, stderr1)
	waitForFile(t, data1, 15*time.Second, done1, stderr1)

	// 进程 B 在 MYGO_GENERATE 模式下启动（模拟 mygo dev 在停旧 Kacha Dev 前生成绑定）：
	// 即使 A 正持有同一实际根，B 也必须顺利写完 TS 绑定退出，且不创建/改写数据根或 shell-state.json。
	genOut := filepath.Join(coord, "generated-bindings.ts")
	stderrGen := &lockedBuffer{}
	if err := runHelperProcess(exe, nil, buildIsolatedEnv(shortTemp, shortTemp, appDataB, map[string]string{
		testSingleInstanceModeEnv: "once",
		testSingleInstanceAppEnv:  nameB,
		testSingleInstanceIDEnv:   idB,
		"MYGO_GENERATE":           genOut,
	}), stderrGen); err != nil {
		t.Fatalf("MYGO_GENERATE 进程在 A 持有同一根锁时必须成功生成绑定退出，实际失败: %v\nstderr:\n%s", err, stderrGen.String())
	}
	if genBytes, readErr := os.ReadFile(genOut); readErr != nil || len(genBytes) == 0 {
		t.Fatalf("MYGO_GENERATE 应实际写出非空 TS 绑定文件 %s: size=%d err=%v", genOut, len(genBytes), readErr)
	}
	if got, readErr := os.ReadFile(sentinel); readErr != nil || string(got) != "untouched" {
		t.Fatalf("generate 不应改写数据根内容: %q, %v", got, readErr)
	}
	sharedEntries, err := os.ReadDir(sharedRoot)
	if err != nil || len(sharedEntries) != 1 || sharedEntries[0].Name() != "sentinel.txt" {
		t.Fatalf("generate 不应在数据根新增文件，entries=%v err=%v", sharedEntries, err)
	}
	stateAfter, err := os.ReadFile(stateB)
	if err != nil || !bytes.Equal(stateAfter, stateBefore) {
		t.Fatalf("generate 不得改写 shell-state.json: before=%q after=%q err=%v", stateBefore, stateAfter, err)
	}
	stateInfoAfter, err := os.Stat(stateB)
	if err != nil {
		t.Fatal(err)
	}
	if !stateInfoAfter.ModTime().Equal(stateInfoBefore.ModTime()) {
		t.Fatalf("generate 不得重写 shell-state.json: mtime=%v vs %v", stateInfoAfter.ModTime(), stateInfoBefore.ModTime())
	}
	entriesAfter, err := os.ReadDir(userDataB)
	if err != nil || len(entriesAfter) != len(entriesBefore) {
		t.Fatalf("generate 不应在 PathUserData 新增文件/目录: before=%v after=%v err=%v", entriesBefore, entriesAfter, err)
	}

	// 指向尚不存在的目标数据根时，MYGO_GENERATE 同样不得创建目标目录或改写 shell-state.json。
	missingRoot := filepath.Join(t.TempDir(), "still-missing-root")
	genOutMissing := filepath.Join(coord, "generated-missing.ts")
	missingAppData := t.TempDir()
	missingName := "KachaGenMissing"
	missingUserData := filepath.Join(missingAppData, missingName)
	missingStatePath := dataroot.StatePath(missingUserData)
	if err := dataroot.Remember(missingStatePath, missingRoot, ""); err != nil {
		t.Fatal(err)
	}
	if err := os.Chtimes(missingStatePath, oldTime, oldTime); err != nil {
		t.Fatal(err)
	}
	missingStateBefore, err := os.ReadFile(missingStatePath)
	if err != nil {
		t.Fatal(err)
	}
	missingInfoBefore, err := os.Stat(missingStatePath)
	if err != nil {
		t.Fatal(err)
	}
	stderrGenMissing := &lockedBuffer{}
	if err := runHelperProcess(exe, nil, buildIsolatedEnv(shortTemp, shortTemp, missingAppData, map[string]string{
		testSingleInstanceModeEnv: "once",
		testSingleInstanceAppEnv:  missingName,
		testSingleInstanceIDEnv:   "app.kacha.test.genMissing",
		"MYGO_GENERATE":           genOutMissing,
	}), stderrGenMissing); err != nil {
		t.Fatalf("指向不存在根的 generate 进程应成功退出: %v\nstderr:\n%s", err, stderrGenMissing.String())
	}
	if _, statErr := os.Stat(missingRoot); !os.IsNotExist(statErr) {
		t.Fatalf("generate 不得创建尚不存在的数据根目录 %s: %v", missingRoot, statErr)
	}
	stateAfterMissing, err := os.ReadFile(missingStatePath)
	if err != nil {
		t.Fatalf("read missingStatePath after generate: %v", err)
	}
	missingInfoAfter, err := os.Stat(missingStatePath)
	if err != nil {
		t.Fatalf("stat missingStatePath after generate: %v", err)
	}
	if !bytes.Equal(stateAfterMissing, missingStateBefore) || !missingInfoAfter.ModTime().Equal(missingInfoBefore.ModTime()) {
		t.Fatalf("generate 不得改写指向不存在根的 shell-state.json: before=%q after=%q", missingStateBefore, stateAfterMissing)
	}

	// 对照：A 仍持根锁时，常规启动（MYGO_GENERATE == ""）B 仍必须被实际根锁拦截并非零退出、不写数据根。
	dataNormal := filepath.Join(coord, "data-normal-b")
	stderrNormal := &lockedBuffer{}
	err = runHelperProcess(exe, nil, buildIsolatedEnv(shortTemp, shortTemp, appDataB, map[string]string{
		testSingleInstanceModeEnv: "once",
		testSingleInstanceAppEnv:  nameB,
		testSingleInstanceIDEnv:   idB,
		testSingleInstanceDataEnv: dataNormal,
	}), stderrNormal)
	if err == nil {
		t.Fatalf("常规启动在 A 持有同一根锁时必须失败退出；stderr:\n%s", stderrNormal.String())
	}
	if !strings.Contains(stderrNormal.String(), "数据根正被其他运行中的 Kacha 实例占用") {
		t.Fatalf("常规启动应因 ErrRootOccupied 被拒，实际 stderr:\n%s", stderrNormal.String())
	}
	if _, statErr := os.Stat(dataNormal); !os.IsNotExist(statErr) {
		t.Fatalf("常规启动被拦截后不应打开数据根: %v", statErr)
	}
	stateAfterReject, err := os.ReadFile(stateB)
	if err != nil {
		t.Fatalf("read stateB after normal reject: %v", err)
	}
	stateInfoAfterReject, err := os.Stat(stateB)
	if err != nil {
		t.Fatalf("stat stateB after normal reject: %v", err)
	}
	if !bytes.Equal(stateAfterReject, stateBefore) || !stateInfoAfterReject.ModTime().Equal(stateInfoBefore.ModTime()) {
		t.Fatalf("常规启动被拒后不得改写 shell-state.json：bytesEqual=%v mtime=%v vs %v",
			bytes.Equal(stateAfterReject, stateBefore), stateInfoAfterReject.ModTime(), stateInfoBefore.ModTime())
	}

	// 放行 A 正常退出，避免泄漏根锁。
	if err := writeTestMarker(triggerQuit, "quit"); err != nil {
		t.Fatal(err)
	}
	waitForFile(t, quitFired, 15*time.Second, done1, stderr1)
	if err := writeTestMarker(allowExit, "go"); err != nil {
		t.Fatal(err)
	}
	select {
	case <-done1.done:
		if done1.waitErr != nil {
			t.Fatalf("A exited with error: %v", done1.waitErr)
		}
	case <-time.After(15 * time.Second):
		t.Fatalf("A did not exit in time; stderr:\n%s", stderr1.String())
	}
}

func TestMyGoGenerateFreshAppDataDoesNotCreateAppDirOrReadCWD(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	shortTemp, err := os.MkdirTemp("", "kgf*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortTemp) })

	// 全新临时 APPDATA：原本不存在任何应用子目录。
	freshAppData := t.TempDir()
	// 独立 CWD 中放置 .kacha/settings.json（dark），生成流程不应读取也不应改动。
	cwd := t.TempDir()
	cwdMeta := filepath.Join(cwd, ".kacha")
	if err := os.MkdirAll(cwdMeta, 0o755); err != nil {
		t.Fatal(err)
	}
	cwdSettings := filepath.Join(cwdMeta, "settings.json")
	if err := os.WriteFile(cwdSettings, []byte(`{"theme":"dark"}`), 0o600); err != nil {
		t.Fatal(err)
	}
	genOut := filepath.Join(t.TempDir(), "mygo.generated.ts")
	stderr := &lockedBuffer{}
	if err := runHelperProcessInDir(exe, cwd, nil, buildIsolatedEnv(shortTemp, shortTemp, freshAppData, map[string]string{
		testSingleInstanceModeEnv: "once",
		testSingleInstanceAppEnv:  "KachaGenFresh",
		testSingleInstanceIDEnv:   "app.kacha.test.genFresh",
		"MYGO_GENERATE":           genOut,
	}), stderr); err != nil {
		t.Fatalf("全新 APPDATA 下 MYGO_GENERATE 失败: %v\nstderr:\n%s", err, stderr.String())
	}

	// 1. 生成出的绑定必须完整包含全部 10 个已注册服务（含使用 statePath 的 Storage，证明 statePath="" 未丢服务）。
	//    client/src/mygo.ts 是 .gitignore 忽略的构建产物，不能在 CI 的 go test 阶段当作基准文件读取。
	gotBindings, err := os.ReadFile(genOut)
	if err != nil {
		t.Fatalf("读取生成的绑定文件失败: %v", err)
	}
	text := string(gotBindings)
	for _, service := range []string{"Shell", "Feedback", "Local", "Usage", "Clipboard", "Pack", "Gateway", "Update", "Diagnostics", "Storage"} {
		want := "export const " + service + " = {"
		if !strings.Contains(text, want) {
			t.Fatalf("MYGO_GENERATE 生成的绑定缺少服务 %s（%s）：got %d bytes", service, want, len(gotBindings))
		}
	}

	// 2. 全新 APPDATA 必须仍为空：不得由 statePath()/PathUserData 触发 MkdirAll 创建应用子目录。
	//    （Go 工具链自身在 mygo.GenerateTypeScript 调用 go list 时可能写入 APPDATA/go，只检查不得出现应用目录或 Kacha 相关目录。）
	for _, forbidden := range []string{"KachaGenFresh", "Kacha", "Kacha Dev"} {
		if _, statErr := os.Stat(filepath.Join(freshAppData, forbidden)); !os.IsNotExist(statErr) {
			t.Fatalf("MYGO_GENERATE 不得在全新 APPDATA 创建应用目录 %s: %v", forbidden, statErr)
		}
	}
	entries, err := os.ReadDir(freshAppData)
	if err != nil {
		t.Fatalf("读取 freshAppData 失败: %v", err)
	}
	for _, e := range entries {
		if !strings.EqualFold(e.Name(), "go") {
			t.Fatalf("MYGO_GENERATE 在全新 APPDATA 创建了非预期项: %q", e.Name())
		}
	}
}

func TestRejectedStartupPreservesFallbackStateAndDoesNotCreateDirs(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	shortTemp, err := os.MkdirTemp("", "krj*")
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(shortTemp) })

	nonce := time.Now().UnixNano()
	oldTime := time.Now().Add(-2 * time.Hour).Truncate(time.Second)

	t.Run("fallback-candidate-occupied-keeps-state-and-does-not-redirect", func(t *testing.T) {
		// B 的 shell-state.json 指向缺失的 missingRoot，previous 指向已存在的 fallbackRoot；
		// 当 fallbackRoot 已被占用时，B 必须按回退候选锁定并被拒绝，不得覆写 shell-state.json，
		// 不得创建 missingRoot，也不得静默绕到 defaultRoot 启动。
		appDataB := t.TempDir()
		nameB := fmt.Sprintf("KachaFallbackB%d", nonce%1_000_000)
		idB := fmt.Sprintf("app.kacha.test.fallbackB.%d", nonce)
		fallbackRoot := filepath.Join(t.TempDir(), "fallback-existing")
		if err := os.MkdirAll(fallbackRoot, 0o755); err != nil {
			t.Fatal(err)
		}
		missingRoot := filepath.Join(t.TempDir(), "missing-target")
		stateB := dataroot.StatePath(filepath.Join(appDataB, nameB))
		if err := dataroot.Remember(stateB, missingRoot, fallbackRoot); err != nil {
			t.Fatal(err)
		}
		if err := os.Chtimes(stateB, oldTime, oldTime); err != nil {
			t.Fatal(err)
		}
		beforeBytes, err := os.ReadFile(stateB)
		if err != nil {
			t.Fatal(err)
		}
		beforeInfo, err := os.Stat(stateB)
		if err != nil {
			t.Fatal(err)
		}

		holder, err := dataroot.AcquireRootGuard(fallbackRoot)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = holder.Release() }()

		dataOpened := filepath.Join(t.TempDir(), "opened")
		stderr := &lockedBuffer{}
		err = runHelperProcess(exe, nil, buildIsolatedEnv(shortTemp, shortTemp, appDataB, map[string]string{
			testSingleInstanceModeEnv: "once",
			testSingleInstanceAppEnv:  nameB,
			testSingleInstanceIDEnv:   idB,
			testSingleInstanceDataEnv: dataOpened,
		}), stderr)
		if err == nil {
			t.Fatalf("回退候选被占用时启动必须失败，实际成功；stderr:\n%s", stderr.String())
		}
		if !strings.Contains(stderr.String(), "数据根正被其他运行中的 Kacha 实例占用") {
			t.Fatalf("应因 ErrRootOccupied 拒绝启动，实际 stderr:\n%s", stderr.String())
		}
		if _, statErr := os.Stat(dataOpened); !os.IsNotExist(statErr) {
			t.Fatalf("被拒启动不得打开数据根或静默绕到默认目录: %v", statErr)
		}
		if _, statErr := os.Stat(missingRoot); !os.IsNotExist(statErr) {
			t.Fatalf("被拒启动不得创建缺失的 root 目录: %v", statErr)
		}
		if _, statErr := os.Stat(filepath.Join(appDataB, nameB, "data")); !os.IsNotExist(statErr) {
			t.Fatalf("被拒启动不得静默创建并绕到默认数据根: %v", statErr)
		}
		afterBytes, err := os.ReadFile(stateB)
		if err != nil {
			t.Fatal(err)
		}
		afterInfo, err := os.Stat(stateB)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(afterBytes, beforeBytes) || !afterInfo.ModTime().Equal(beforeInfo.ModTime()) {
			t.Fatalf("回退候选被拒后不得改写 shell-state.json：bytesEqual=%v mtime=%v vs %v",
				bytes.Equal(afterBytes, beforeBytes), afterInfo.ModTime(), beforeInfo.ModTime())
		}
	})

	t.Run("fresh-default-root-occupied-creates-nothing-in-appdata", func(t *testing.T) {
		// 全新 APPDATA（无应用子目录），其默认数据根已被另一持有者锁定：
		// 启动必须被拒，且不得在 APPDATA 下创建应用目录、shell-state.json 或默认数据根。
		freshAppData := t.TempDir()
		devName := fmt.Sprintf("KachaFreshDev%d", nonce%1_000_000)
		devID := fmt.Sprintf("app.kacha.test.freshDev.%d", nonce)
		devDefaultRoot := filepath.Join(freshAppData, devName, "data")

		holder, err := dataroot.AcquireRootGuard(devDefaultRoot)
		if err != nil {
			t.Fatal(err)
		}
		defer func() { _ = holder.Release() }()

		dataOpened := filepath.Join(t.TempDir(), "opened")
		stderr := &lockedBuffer{}
		err = runHelperProcess(exe, nil, buildIsolatedEnv(shortTemp, shortTemp, freshAppData, map[string]string{
			testSingleInstanceModeEnv: "once",
			testSingleInstanceAppEnv:  devName,
			testSingleInstanceIDEnv:   devID,
			testSingleInstanceDataEnv: dataOpened,
		}), stderr)
		if err == nil {
			t.Fatalf("默认根被占用时启动必须失败，实际成功；stderr:\n%s", stderr.String())
		}
		if !strings.Contains(stderr.String(), "数据根正被其他运行中的 Kacha 实例占用") {
			t.Fatalf("应因 ErrRootOccupied 拒绝启动，实际 stderr:\n%s", stderr.String())
		}
		if _, statErr := os.Stat(dataOpened); !os.IsNotExist(statErr) {
			t.Fatalf("被拒启动不得打开数据根: %v", statErr)
		}
		entries, err := os.ReadDir(freshAppData)
		if err != nil {
			t.Fatal(err)
		}
		if len(entries) != 0 {
			var names []string
			for _, e := range entries {
				names = append(names, e.Name())
			}
			t.Fatalf("默认根被拒启动时不得在全新 APPDATA 创建任何目录或状态文件，实际发现: %v", names)
		}
	})
}
