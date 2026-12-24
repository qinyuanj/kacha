//go:build windows

package main

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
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
	ctx, cancel := context.WithTimeout(context.Background(), testSubprocessTimeout)
	defer cancel()
	cmd := exec.CommandContext(ctx, exe, args...)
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
	guard, acquired := acquireSingleInstanceGuard(identifier, mygo.App.Name())
	if !acquired {
		return 0
	}
	defer func() {
		_ = guard.Release()
	}()

	// 只有取得单实例锁后才模拟打开数据根。
	if dataOpenedFile != "" {
		if err := os.WriteFile(dataOpenedFile, []byte("opened"), 0o644); err != nil {
			log.Printf("helper write data marker failed: %v", err)
			return 2
		}
	}

	if mode == "once" {
		mygo.App.WhenReady(func() {
			if readyFile != "" {
				_ = os.WriteFile(readyFile, []byte("ready"), 0o644)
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
			_ = os.WriteFile(activatedFile, []byte(strings.Join(args, "\n")), 0o644)
			if mode == "short-primary" {
				mygo.App.Quit()
			}
		})
	}

	if quitFiredFile != "" {
		// 注册在 acquireSingleInstanceGuard 之后：当此处执行时，named mutex 应已在退出回调中释放。
		mygo.App.OnQuit(func() {
			_ = os.WriteFile(quitFiredFile, []byte("quit-fired"), 0o644)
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
			_ = os.WriteFile(readyFile, []byte("ready"), 0o644)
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

func TestSingleInstanceMutexNameRule(t *testing.T) {
	sum := sha256.Sum256([]byte("app.kacha.desktop\nKacha"))
	want := "Local\\kacha-single-instance-" + hex.EncodeToString(sum[:8])
	got := singleInstanceMutexName(appIdentifier, appName)
	if got != want {
		t.Fatalf("singleInstanceMutexName = %q, want %q", got, want)
	}
	if !strings.HasPrefix(got, "Local\\kacha-single-instance-") {
		t.Fatalf("missing Local prefix: %q", got)
	}
	suffix := strings.TrimPrefix(got, "Local\\kacha-single-instance-")
	if len(suffix) != 16 {
		t.Fatalf("hash suffix len = %d, want 16 (%q)", len(suffix), suffix)
	}
	other := singleInstanceMutexName("app.kacha.other", appName)
	if other == got {
		t.Fatalf("different identifier collided: %q", other)
	}
}

func TestSingleInstanceIdentitySeparatesDevAndProd(t *testing.T) {
	prodID, prodName := singleInstanceIdentity("Kacha")
	if prodID != "app.kacha.desktop" || prodName != "Kacha" {
		t.Fatalf("prod identity = (%q, %q), want (app.kacha.desktop, Kacha)", prodID, prodName)
	}
	// mygo build -debug 保留正式打包名 "Kacha"（尽管 mygo.IsDev() 为 true），必须仍归正式互斥量。
	if debugBuildID, debugBuildName := singleInstanceIdentity("Kacha"); debugBuildID != prodID || debugBuildName != prodName {
		t.Fatalf("mygo build -debug identity drifted: (%q, %q)", debugBuildID, debugBuildName)
	}
	devID, devName := singleInstanceIdentity("Kacha Dev")
	if devID != "app.kacha.desktop.dev" || devName != "Kacha Dev" {
		t.Fatalf("dev identity = (%q, %q), want (app.kacha.desktop.dev, Kacha Dev)", devID, devName)
	}
	prodMutex := singleInstanceMutexName(prodID, prodName)
	if prodMutex != `Local\kacha-single-instance-7c3f6f5d5ce460f7` {
		t.Fatalf("prod mutex = %q, want Local\\kacha-single-instance-7c3f6f5d5ce460f7", prodMutex)
	}
	devMutex := singleInstanceMutexName(devID, devName)
	if devMutex != `Local\kacha-single-instance-9f26a6463ffa5d35` || devMutex == prodMutex {
		t.Fatalf("dev mutex = %q, want Local\\kacha-single-instance-9f26a6463ffa5d35 (and != prod)", devMutex)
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
	guard1 := &singleInstanceGuard{name: name, drop: drop1}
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
		_ = os.WriteFile(allowExit, []byte("cleanup"), 0o644)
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
	if err := os.WriteFile(triggerQuit, []byte("quit"), 0o644); err != nil {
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

	if err := os.WriteFile(allowExit, []byte("go"), 0o644); err != nil {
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
