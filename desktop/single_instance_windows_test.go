//go:build windows

package main

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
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
				deadline := time.Now().Add(15 * time.Second)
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

func waitForFile(t *testing.T, path string, timeout time.Duration, errCh <-chan error, stderr *bytes.Buffer) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		select {
		case err := <-errCh:
			t.Fatalf("子进程提前退出 (%v)，等待文件 %s 失败；stderr:\n%s", err, path, stderr.String())
		default:
		}
		time.Sleep(25 * time.Millisecond)
	}
	t.Fatalf("等待文件 %s 超时 (%v)；stderr:\n%s", path, timeout, stderr.String())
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

	var stderr1 bytes.Buffer
	cmd1 := exec.Command(exe)
	cmd1.Stderr = &stderr1
	cmd1.Env = buildIsolatedEnv(shortBase, shortBase, coordDir, map[string]string{
		testSingleInstanceModeEnv:  "short-primary",
		testSingleInstanceAppEnv:   testName,
		testSingleInstanceIDEnv:    testID,
		testSingleInstanceReadyEnv: ready1,
		testSingleInstanceActEnv:   activated,
		testSingleInstanceDataEnv:  data1,
	})
	if err := cmd1.Start(); err != nil {
		t.Fatalf("start primary failed: %v", err)
	}
	done1 := make(chan error, 1)
	go func() { done1 <- cmd1.Wait() }()
	t.Cleanup(func() {
		if cmd1.Process != nil {
			_ = cmd1.Process.Kill()
		}
	})

	waitForFile(t, ready1, 15*time.Second, done1, &stderr1)

	// 第二实例在短路径下应经 MyGo 原生单实例转发，触发已有实例激活回调且不打开数据根。
	var stderr2 bytes.Buffer
	cmd2 := exec.Command(exe, "--activate-probe")
	cmd2.Stderr = &stderr2
	cmd2.Env = buildIsolatedEnv(shortBase, shortBase, coordDir, map[string]string{
		testSingleInstanceModeEnv: "once",
		testSingleInstanceAppEnv:  testName,
		testSingleInstanceIDEnv:   testID,
		testSingleInstanceDataEnv: data2,
	})
	if err := cmd2.Run(); err != nil {
		t.Fatalf("second instance exited with error: %v\nstderr:\n%s", err, stderr2.String())
	}
	if _, err := os.Stat(data2); !os.IsNotExist(err) {
		t.Fatalf("短路径第二实例不应打开数据根，但检测到标记文件 %s", data2)
	}
	if strings.Contains(stderr2.String(), "单实例互斥量") {
		t.Fatalf("短路径第二实例应由原生单实例转发，不应落入 named mutex 拦截：%s", stderr2.String())
	}

	waitForFile(t, activated, 15*time.Second, done1, &stderr1)
	actBytes, err := os.ReadFile(activated)
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(actBytes), "--activate-probe") {
		t.Fatalf("OnSecondInstance 回调未收到第二实例参数，实际 %q", string(actBytes))
	}

	select {
	case err := <-done1:
		if err != nil {
			t.Fatalf("primary exited with error: %v\nstderr:\n%s", err, stderr1.String())
		}
	case <-time.After(15 * time.Second):
		t.Fatalf("primary did not exit after quit; stderr:\n%s", stderr1.String())
	}

	// 第一实例退出释放锁后，新实例应可正常启动。
	var stderr3 bytes.Buffer
	cmd3 := exec.Command(exe)
	cmd3.Stderr = &stderr3
	cmd3.Env = buildIsolatedEnv(shortBase, shortBase, coordDir, map[string]string{
		testSingleInstanceModeEnv:  "once",
		testSingleInstanceAppEnv:   testName,
		testSingleInstanceIDEnv:    testID,
		testSingleInstanceReadyEnv: ready3,
	})
	if err := cmd3.Run(); err != nil {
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

	var stderr1 bytes.Buffer
	cmd1 := exec.Command(exe)
	cmd1.Stderr = &stderr1
	cmd1.Env = buildIsolatedEnv(longTemp, longLocal, coordDir, map[string]string{
		testSingleInstanceModeEnv:  "long-primary",
		testSingleInstanceAppEnv:   testName,
		testSingleInstanceIDEnv:    testID,
		testSingleInstanceReadyEnv: ready1,
		testSingleInstanceDataEnv:  data1,
		testSingleInstanceQuitEnv:  triggerQuit,
		testSingleInstanceFiredEnv: quitFired,
		testSingleInstanceExitEnv:  allowExit,
	})
	if err := cmd1.Start(); err != nil {
		t.Fatalf("start long-temp primary failed: %v", err)
	}
	done1 := make(chan error, 1)
	go func() { done1 <- cmd1.Wait() }()
	t.Cleanup(func() {
		_ = os.WriteFile(allowExit, []byte("cleanup"), 0o644)
		if cmd1.Process != nil {
			_ = cmd1.Process.Kill()
		}
	})

	waitForFile(t, ready1, 15*time.Second, done1, &stderr1)
	if !strings.Contains(stderr1.String(), "runs without the single instance lock") {
		t.Fatalf("长 TEMP 环境下 MyGo 预期应打印 fail-open 日志，实际 stderr:\n%s", stderr1.String())
	}

	// 同版第二实例在长 TEMP 下会经历 MyGo fail-open，必须被 Kacha named mutex 拦截并记录诊断日志、且不打开数据根。
	var stderr2 bytes.Buffer
	cmd2 := exec.Command(exe)
	cmd2.Stderr = &stderr2
	cmd2.Env = buildIsolatedEnv(longTemp, longLocal, coordDir, map[string]string{
		testSingleInstanceModeEnv: "once",
		testSingleInstanceAppEnv:  testName,
		testSingleInstanceIDEnv:   testID,
		testSingleInstanceDataEnv: data2,
	})
	if err := cmd2.Run(); err != nil {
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
	waitForFile(t, quitFired, 15*time.Second, done1, &stderr1)

	var stderr3 bytes.Buffer
	cmd3 := exec.Command(exe)
	cmd3.Stderr = &stderr3
	cmd3.Env = buildIsolatedEnv(longTemp, longLocal, coordDir, map[string]string{
		testSingleInstanceModeEnv:  "once",
		testSingleInstanceAppEnv:   testName,
		testSingleInstanceIDEnv:    testID,
		testSingleInstanceReadyEnv: ready3,
		testSingleInstanceDataEnv:  data3,
	})
	if err := cmd3.Run(); err != nil {
		t.Fatalf("relaunch instance after OnQuit release failed: %v\nstderr:\n%s", err, stderr3.String())
	}
	if _, err := os.Stat(ready3); err != nil {
		t.Fatalf("退出回调释放锁后新实例未进入 ready: %v\nstderr:\n%s", err, stderr3.String())
	}
	if _, err := os.Stat(data3); err != nil {
		t.Fatalf("退出回调释放锁后新实例未正常初始化数据根: %v\nstderr:\n%s", err, stderr3.String())
	}

	if err := os.WriteFile(allowExit, []byte("go"), 0o644); err != nil {
		t.Fatal(err)
	}
	select {
	case err := <-done1:
		if err != nil {
			t.Fatalf("long-temp primary exited with error: %v\nstderr:\n%s", err, stderr1.String())
		}
	case <-time.After(15 * time.Second):
		t.Fatalf("long-temp primary did not exit after allowExit; stderr:\n%s", stderr1.String())
	}
}
