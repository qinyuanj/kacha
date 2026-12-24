package startupgate

import (
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"testing"
	"time"
)

const (
	gateHelperEnv = "KACHA_TEST_STARTUP_GATE_HELPER"
	gateDirEnv    = "KACHA_TEST_STARTUP_GATE_DIR"
	gateIDEnv     = "KACHA_TEST_STARTUP_GATE_ID"
	gateAppEnv    = "KACHA_TEST_STARTUP_GATE_APP"
	gateModeEnv   = "KACHA_TEST_STARTUP_GATE_MODE"
)

func TestMain(m *testing.M) {
	if os.Getenv(gateHelperEnv) == "1" {
		os.Exit(runGateHelper())
	}
	os.Exit(m.Run())
}

func waitForPath(t *testing.T, path string, timeout time.Duration) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if _, err := os.Stat(path); err == nil {
			return
		}
		time.Sleep(10 * time.Millisecond)
	}
	t.Fatalf("等待文件超时：%s", path)
}

func runGateHelper() int {
	id := os.Getenv(gateIDEnv)
	app := os.Getenv(gateAppEnv)
	dir := os.Getenv(gateDirEnv)
	mode := os.Getenv(gateModeEnv)

	if mode == "check-image" {
		cur, err := RunningImageCurrent()
		if err != nil || !cur {
			fmt.Fprintf(os.Stderr, "before replace: cur=%v err=%v\n", cur, err)
			return 21
		}
		_ = os.WriteFile(filepath.Join(dir, "stage1-ok"), []byte("ok"), 0o644)
		deadline := time.Now().Add(20 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(filepath.Join(dir, "replaced")); err == nil {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		cur, err = RunningImageCurrent()
		if err != nil || cur {
			fmt.Fprintf(os.Stderr, "after replace: expected cur=false, got cur=%v err=%v\n", cur, err)
			return 22
		}
		_ = os.Setenv("MYGO_GENERATE", "1")
		cur, err = RunningImageCurrent()
		if err != nil || !cur {
			fmt.Fprintf(os.Stderr, "under MYGO_GENERATE: expected cur=true, got cur=%v err=%v\n", cur, err)
			return 23
		}
		return 0
	}

	g, err := Acquire(id, app)
	if err != nil {
		fmt.Fprintf(os.Stderr, "Acquire failed: %v\n", err)
		return 11
	}
	if mode == "hold-release" {
		_ = os.WriteFile(filepath.Join(dir, "helper-ready"), []byte("ready"), 0o644)
		deadline := time.Now().Add(30 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(filepath.Join(dir, "allow-release")); err == nil {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
		g.Release()
		_ = os.WriteFile(filepath.Join(dir, "helper-released"), []byte("released"), 0o644)
		return 0
	}
	if mode == "hold-crash-leave-child" {
		// 启动一个仍在运行的子进程，父进程随后不调用 Release 直接退出，模拟进程持有启动门时崩溃/异常退出。
		exe, _ := os.Executable()
		cmd := exec.Command(exe, "-test.run=TestHelperGrandchild", "-test.v")
		gcEnv := make([]string, 0, len(os.Environ()))
		for _, kv := range os.Environ() {
			if !strings.HasPrefix(kv, gateHelperEnv+"=") {
				gcEnv = append(gcEnv, kv)
			}
		}
		cmd.Env = append(gcEnv, "KACHA_TEST_GRANDCHILD_DIR="+dir)
		if err := cmd.Start(); err != nil {
			fmt.Fprintf(os.Stderr, "grandchild start failed: %v\n", err)
			return 12
		}
		_ = cmd.Process.Release()
		_ = os.WriteFile(filepath.Join(dir, "holder-ready"), []byte(strconv.Itoa(os.Getpid())), 0o644)
		os.Exit(42)
	}
	return 13
}

func TestHelperGrandchild(t *testing.T) {
	dir := os.Getenv("KACHA_TEST_GRANDCHILD_DIR")
	if dir == "" {
		t.Skip("仅作为测试孙进程使用")
	}
	_ = os.WriteFile(filepath.Join(dir, "grandchild-started"), []byte(strconv.Itoa(os.Getpid())), 0o644)
	time.Sleep(15 * time.Second)
	_ = os.WriteFile(filepath.Join(dir, "grandchild-exited"), []byte("exited"), 0o644)
}

func helperEnv(t *testing.T, dir, id, app, mode string) []string {
	t.Helper()
	env := os.Environ()
	out := make([]string, 0, len(env)+5)
	for _, kv := range env {
		k := strings.SplitN(kv, "=", 2)[0]
		if k != gateHelperEnv && k != gateDirEnv && k != gateIDEnv && k != gateAppEnv && k != gateModeEnv {
			out = append(out, kv)
		}
	}
	return append(out,
		gateHelperEnv+"=1",
		gateDirEnv+"="+dir,
		gateIDEnv+"="+id,
		gateAppEnv+"="+app,
		gateModeEnv+"="+mode,
	)
}

func TestStartupGateSerializesSameIdentityAcrossProcesses(t *testing.T) {
	dir := t.TempDir()
	id := fmt.Sprintf("app.gate.test.%d", time.Now().UnixNano())
	app := "GateTest"
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command(exe, "-test.run=TestStartupGateSerializesSameIdentityAcrossProcesses")
	cmd.Env = helperEnv(t, dir, id, app, "hold-release")
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = cmd.Process.Kill(); _ = cmd.Wait() })

	waitForPath(t, filepath.Join(dir, "helper-ready"), 10*time.Second)

	// 子进程仍持门期间，本进程 Acquire 同一身份必须阻塞。
	acquired := make(chan *Gate, 1)
	go func() {
		g, err := Acquire(id, app)
		if err == nil {
			acquired <- g
		} else {
			close(acquired)
		}
	}()
	select {
	case <-acquired:
		t.Fatal("前任进程未释放启动门时后任不应获取到启动门")
	case <-time.After(300 * time.Millisecond):
	}

	if err := os.WriteFile(filepath.Join(dir, "allow-release"), []byte("go"), 0o644); err != nil {
		t.Fatal(err)
	}
	var g *Gate
	select {
	case g = <-acquired:
		if g == nil {
			t.Fatal("Acquire 返回了 nil Gate")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("前任释放后后任未能及时获得启动门")
	}
	// 后任拿到启动门之前，前任已经完成了 ReleaseMutex（不是仅进程结束由 OS 兜底）。
	waitForPath(t, filepath.Join(dir, "helper-released"), 3*time.Second)
	_ = cmd.Wait()
	g.Release()
	g.Release() // 幂等释放
}

func TestStartupGateCrashAbandonmentAndChildDoesNotInheritHandle(t *testing.T) {
	if testing.Short() {
		t.Skip("跳过跨进程测试")
	}
	dir := t.TempDir()
	id := fmt.Sprintf("app.gate.crash.%d", time.Now().UnixNano())
	app := "GateCrash"
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}

	// 父进程持有启动门后启动仍在运行的孙进程，随后以 exit 42 异常退出且不调用 Release。
	cmd := exec.Command(exe, "-test.run=TestStartupGateCrashAbandonmentAndChildDoesNotInheritHandle")
	cmd.Env = helperEnv(t, dir, id, app, "hold-crash-leave-child")
	runErr := cmd.Run()
	if runErr == nil || !strings.Contains(runErr.Error(), "exit status 42") {
		t.Fatalf("持有者应以 exit 42 退出，实际 err=%v", runErr)
	}
	waitForPath(t, filepath.Join(dir, "grandchild-started"), 10*time.Second)
	if _, err := os.Stat(filepath.Join(dir, "grandchild-exited")); err == nil {
		t.Fatal("测试期望孙进程仍在运行（父进程已退出）")
	}
	// 清理仍活着的孙进程。
	if pidData, readErr := os.ReadFile(filepath.Join(dir, "grandchild-started")); readErr == nil {
		if pid, atoiErr := strconv.Atoi(strings.TrimSpace(string(pidData))); atoiErr == nil {
			if p, findErr := os.FindProcess(pid); findErr == nil {
				_ = p.Kill()
			}
		}
	}

	// 孙进程仍活着、持有者未正常 Release：后任必须在极短时间内拿到启动门（不等孙进程、不认内核遗弃失败）。
	g, err := Acquire(id, app)
	if err != nil {
		t.Fatalf("前任异常退出后 Acquire 失败（遗弃互斥量处理有误）：%v", err)
	}
	g.Release()
}

func TestStartupGateIdentityIsolationAndGenerateBypass(t *testing.T) {
	suffix := fmt.Sprintf("%d", time.Now().UnixNano())
	id1, app1 := "app.gate.a."+suffix, "GateA"
	id2, app2 := "app.gate.b."+suffix, "GateB"

	g1, err := Acquire(id1, app1)
	if err != nil {
		t.Fatal(err)
	}
	defer g1.Release()

	// 不同身份互不阻塞。
	doneOther := make(chan struct{})
	go func() {
		g2, err := Acquire(id2, app2)
		if err == nil {
			g2.Release()
			close(doneOther)
		}
	}()
	select {
	case <-doneOther:
	case <-time.After(2 * time.Second):
		t.Fatal("不同身份的启动门不应互相阻塞")
	}

	// MYGO_GENERATE 下不碰互斥量，即使同一身份已被占用也立即返回。
	t.Setenv("MYGO_GENERATE", "1")
	doneGen := make(chan struct{})
	go func() {
		g, err := Acquire(id1, app1)
		if err == nil {
			g.Release()
			close(doneGen)
		}
	}()
	select {
	case <-doneGen:
	case <-time.After(1 * time.Second):
		t.Fatal("MYGO_GENERATE 下 Acquire 不应等待已被占用的启动门")
	}
}

func TestRunningImageCurrentDetectsReplacedExecutable(t *testing.T) {
	dir := t.TempDir()
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	exeBytes, err := os.ReadFile(exe)
	if err != nil {
		t.Fatal(err)
	}
	liveExe := filepath.Join(dir, "Kacha.exe")
	replacementExe := filepath.Join(dir, "Kacha-restored.exe")
	if err := os.WriteFile(liveExe, exeBytes, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(replacementExe, exeBytes, 0o755); err != nil {
		t.Fatal(err)
	}

	cmd := exec.Command(liveExe, "-test.run=TestRunningImageCurrentDetectsReplacedExecutable")
	cmd.Env = helperEnv(t, dir, "img", "img", "check-image")
	out := make(chan error, 1)
	if err := cmd.Start(); err != nil {
		t.Fatal(err)
	}
	go func() { out <- cmd.Wait() }()
	t.Cleanup(func() { _ = cmd.Process.Kill() })

	waitForPath(t, filepath.Join(dir, "stage1-ok"), 10*time.Second)

	// 精确模拟框架 restorePrevious：将运行中的可执行文件改名挪走，再把恢复版放到原路径。
	movedAside := filepath.Join(dir, ".Kacha.exe.old-test")
	if err := os.Rename(liveExe, movedAside); err != nil {
		t.Fatalf("rename running exe failed: %v", err)
	}
	if err := os.Rename(replacementExe, liveExe); err != nil {
		t.Fatalf("put replacement exe back failed: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "replaced"), []byte("go"), 0o644); err != nil {
		t.Fatal(err)
	}
	select {
	case waitErr := <-out:
		if waitErr != nil {
			t.Fatalf("RunningImageCurrent 替换检测子进程失败：%v", waitErr)
		}
	case <-time.After(10 * time.Second):
		t.Fatal("等待 RunningImageCurrent 检测子进程超时")
	}
}
