//go:build windows

package startupadmission

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

func TestReadRollbackMarkNeverProbesOrLocksStartedLock(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	installDir := filepath.Dir(exe)
	prev := filepath.Join(installDir, ".mygo-previous")
	_ = os.RemoveAll(prev)
	if err := os.MkdirAll(prev, 0o755); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(prev) })

	if err := os.WriteFile(filepath.Join(prev, "update"), []byte("1.6.0\nfrom 1.5.0\nstarted\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	lockPath := filepath.Join(prev, "started.lock")
	f, err := os.OpenFile(lockPath, os.O_RDWR|os.O_CREATE, 0o600)
	if err != nil {
		t.Fatal(err)
	}
	defer f.Close()
	var ol windows.Overlapped
	if err := windows.LockFileEx(windows.Handle(f.Fd()), 1|2, 0, 1, 0, &ol); err != nil {
		t.Fatal(err)
	}
	defer windows.UnlockFileEx(windows.Handle(f.Fd()), 0, 1, 0, &ol)

	// started.lock 即使被存活首启持有，准入模块也不再自行探测它：
	// 版本匹配且 started 已置位时一律交给无正式锁分支，由框架在 App.Run 内原子判定 started.lock。
	if got := readRollbackMark("1.6.0", false); got != markPendingRollback {
		t.Fatalf("started=true 且版本匹配时 readRollbackMark 应为 markPendingRollback（不探测 started.lock），实际 %v", got)
	}
}

// TestMain 在子进程模式下直接在测试主 goroutine 执行 Run，满足 mygo.App.Run 的主线程要求。
func TestMain(m *testing.M) {
	if os.Getenv("KACHA_TEST_SA_ONREADY_PANIC") == "1" {
		dir := os.Getenv("KACHA_TEST_SA_ONREADY_PANIC_DIR")
		err := Run(Options{
			Identifier:  os.Getenv("KACHA_TEST_SA_ONREADY_PANIC_ID"),
			AppName:     os.Getenv("KACHA_TEST_SA_ONREADY_PANIC_APP"),
			UserDataDir: dir,
			DefaultRoot: filepath.Join(dir, "data"),
			OnReady: func(string, string) error {
				_ = os.WriteFile(filepath.Join(dir, "onready-entered"), []byte("1"), 0o644)
				panic("injected OnReady panic before first window confirmation")
			},
		})
		if err != nil {
			// 模拟生产 main.go 的 log.Fatalf -> os.Exit(1)：不在 Run 返回错误时由 Run 内部提前放门，退出到 OS 回收。
			fmt.Fprintf(os.Stderr, "Run returned before OnReady: %v\n", err)
			os.Exit(3)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

// TestStartupAdmissionOnReadyPanicHoldsGateUntilOSExit 验证 Minor：
// 原生单实例 socket 监听已在 RequestSingleInstanceLock 成功后开启，若 WhenReady 中的 OnReady panic 展开，
// 不得在 panic 栈展开阶段提前 ReleaseMutex 放门，而必须保持至 OS 退出同时回收原生监听与启动门。
func TestStartupAdmissionOnReadyPanicHoldsGateUntilOSExit(t *testing.T) {
	dir := t.TempDir()
	suffix := strconv.FormatInt(time.Now().UnixNano(), 10)
	id := "app.kacha.test.sa.onready.panic." + suffix
	app := "KachaSAPanic" + suffix
	sum := sha256.Sum256([]byte(id + "\n" + app))
	gateNameUTF16, err := windows.UTF16PtrFromString(`Local\kacha-startup-gate-` + hex.EncodeToString(sum[:8]))
	if err != nil {
		t.Fatal(err)
	}
	// 父测试进程全程持有句柄引用保持内核互斥量对象存活，便于观察退出时刻是主动释放还是 OS 遗弃。
	hGate, err := windows.CreateMutex(nil, false, gateNameUTF16)
	if err != nil {
		t.Fatal(err)
	}
	defer windows.CloseHandle(hGate)

	cmd := exec.Command(os.Args[0])
	cmd.Env = append(os.Environ(),
		"KACHA_TEST_SA_ONREADY_PANIC=1",
		"KACHA_TEST_SA_ONREADY_PANIC_DIR="+dir,
		"KACHA_TEST_SA_ONREADY_PANIC_ID="+id,
		"KACHA_TEST_SA_ONREADY_PANIC_APP="+app,
	)
	out, runErr := cmd.CombinedOutput()
	var exitErr *exec.ExitError
	if !errors.As(runErr, &exitErr) || exitErr.ExitCode() == 0 {
		t.Fatalf("子进程 OnReady panic 应以非零异常退出，got err=%v out=%s", runErr, string(out))
	}
	if _, statErr := os.Stat(filepath.Join(dir, "onready-entered")); statErr != nil {
		t.Fatalf("子进程未进入 OnReady（非目标验证点）：statErr=%v out=%s", statErr, string(out))
	}

	res, wErr := windows.WaitForSingleObject(hGate, 5000)
	if wErr != nil {
		t.Fatalf("等待启动门互斥量失败：%v", wErr)
	}
	if res == uint32(windows.WAIT_OBJECT_0) {
		_ = windows.ReleaseMutex(hGate)
		t.Fatalf("OnReady panic 展开时提前调用了 gate.Release()（得到 WAIT_OBJECT_0），原生监听仍开启时必须先持门至 OS 退出（WAIT_ABANDONED）")
	}
	if res != uint32(windows.WAIT_ABANDONED) {
		t.Fatalf("等待启动门返回异常状态 0x%x", res)
	}
	_ = windows.ReleaseMutex(hGate)
}

func TestAcquireNamedMutexExcludesConcurrentHandle(t *testing.T) {
	g, ok, err := AcquireNamedMutex(SingleInstanceMutexName("test.admission.unique", t.Name()))
	if err != nil || !ok {
		t.Fatalf("获取测试 named mutex 失败：ok=%v err=%v", ok, err)
	}
	g2, ok2, err2 := AcquireNamedMutex(SingleInstanceMutexName("test.admission.unique", t.Name()))
	if err2 != nil || ok2 || g2 != nil {
		t.Fatalf("同一 named mutex 不应被并发二次获取：g2=%v ok2=%v err2=%v", g2, ok2, err2)
	}
	_ = g.Release()
}
