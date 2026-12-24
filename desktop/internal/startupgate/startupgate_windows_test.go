//go:build windows

package startupgate

import (
	"fmt"
	"os"
	"os/exec"
	"strings"
	"testing"
	"time"
	"unsafe"

	"golang.org/x/sys/windows"
)

var procGetHandleInformation = windows.NewLazySystemDLL("kernel32.dll").NewProc("GetHandleInformation")

func getHandleFlags(t *testing.T, h windows.Handle) uint32 {
	t.Helper()
	var flags uint32
	r, _, callErr := procGetHandleInformation.Call(uintptr(h), uintptr(unsafe.Pointer(&flags)))
	if r == 0 {
		t.Fatalf("GetHandleInformation(%v) 失败：%v", h, callErr)
	}
	return flags
}

// TestStartupGateMutexHandleIsNotInheritable 直接校验生产启动门互斥量句柄的 HANDLE_FLAG_INHERIT 标志：
// - 显式可继承正对照证明 GetHandleInformation 探针确实能观测继承位（非恒真断言）；
// - 生产 openPlatformGateMutex 在首次创建与 ERROR_ALREADY_EXISTS 复用两条路径返回的真实句柄均不带继承位。
// 注：Go exec.Command 对子进程使用显式句柄白名单，即使句柄带继承位也不会被子进程继承，因此不以进程间继承结果作证据。
func TestStartupGateMutexHandleIsNotInheritable(t *testing.T) {
	t.Run("explicit_inheritable_control", func(t *testing.T) {
		nameUTF16, err := windows.UTF16PtrFromString(fmt.Sprintf(`Local\kacha-test-inherit-ctrl-%d`, time.Now().UnixNano()))
		if err != nil {
			t.Fatal(err)
		}
		sa := &windows.SecurityAttributes{
			Length:        uint32(unsafe.Sizeof(windows.SecurityAttributes{})),
			InheritHandle: 1,
		}
		hCtrl, err := windows.CreateMutex(sa, false, nameUTF16)
		if err != nil {
			t.Fatal(err)
		}
		defer windows.CloseHandle(hCtrl)

		if getHandleFlags(t, hCtrl)&windows.HANDLE_FLAG_INHERIT == 0 {
			t.Fatal("正对照失败：SecurityAttributes.InheritHandle=1 创建的句柄应带 HANDLE_FLAG_INHERIT")
		}
		// 翻转自检：清除继承位后探针必须观测到 0，再置回继承位必须观测到非 0，证明探针非恒值。
		if err := windows.SetHandleInformation(hCtrl, windows.HANDLE_FLAG_INHERIT, 0); err != nil {
			t.Fatal(err)
		}
		if getHandleFlags(t, hCtrl)&windows.HANDLE_FLAG_INHERIT != 0 {
			t.Fatal("SetHandleInformation 清除继承位后探针仍报告可继承")
		}
		if err := windows.SetHandleInformation(hCtrl, windows.HANDLE_FLAG_INHERIT, windows.HANDLE_FLAG_INHERIT); err != nil {
			t.Fatal(err)
		}
		if getHandleFlags(t, hCtrl)&windows.HANDLE_FLAG_INHERIT == 0 {
			t.Fatal("SetHandleInformation 置位继承位后探针仍报告不可继承")
		}
	})

	t.Run("production_gate_handles", func(t *testing.T) {
		id := fmt.Sprintf("app.gate.flag.%d", time.Now().UnixNano())
		app := "GateFlag"

		// 1. 首次创建分支（CreateMutex 非 ALREADY_EXISTS）。
		h1, err := openPlatformGateMutex(id, app)
		if err != nil {
			t.Fatalf("openPlatformGateMutex 首次创建失败：%v", err)
		}
		defer windows.CloseHandle(h1)
		if flags := getHandleFlags(t, h1); flags&windows.HANDLE_FLAG_INHERIT != 0 {
			t.Fatalf("生产启动门句柄（首次创建）带继承位：flags=0x%x", flags)
		}

		// 2. 同身份再次打开分支（CreateMutex 返回 ERROR_ALREADY_EXISTS）。
		h2, err := openPlatformGateMutex(id, app)
		if err != nil {
			t.Fatalf("openPlatformGateMutex 复用同名互斥量失败：%v", err)
		}
		defer windows.CloseHandle(h2)
		if h2 == h1 {
			t.Fatal("预期两次打开返回不同的句柄值")
		}
		if flags := getHandleFlags(t, h2); flags&windows.HANDLE_FLAG_INHERIT != 0 {
			t.Fatalf("生产启动门句柄（ERROR_ALREADY_EXISTS 复用）带继承位：flags=0x%x", flags)
		}
	})
}

// TestStartupGateCrashAbandonmentRecovery 保留真实跨进程遗弃接管回归：
// 持有者在持启动门期间 os.Exit(42) 崩溃且不调用 Release，后任必须在有界时间内接管启动门并正常释放复用。
func TestStartupGateCrashAbandonmentRecovery(t *testing.T) {
	if testing.Short() {
		t.Skip("跳过跨进程测试")
	}
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	runCrasher := func(t *testing.T, dir, id, app string) {
		t.Helper()
		cmd := exec.Command(exe, "-test.run=^TestStartupGateCrashAbandonmentRecovery$")
		cmd.Env = helperEnv(t, dir, id, app, "hold-crash")
		if runErr := cmd.Run(); runErr == nil || !strings.Contains(runErr.Error(), "exit status 42") {
			t.Fatalf("崩溃持有者应以 exit 42 退出，实际 err=%v", runErr)
		}
	}

	t.Run("holder_crash_object_destroyed_then_reacquire", func(t *testing.T) {
		dir := t.TempDir()
		id := fmt.Sprintf("app.gate.crash.%d", time.Now().UnixNano())
		app := "GateCrash"
		runCrasher(t, dir, id, app)

		g := acquireGateBounded(t, id, app, 5*time.Second)
		g.Release()
		g2 := acquireGateBounded(t, id, app, 5*time.Second)
		g2.Release()
	})

	t.Run("holder_crash_abandoned_mutex_with_live_handle_then_reacquire", func(t *testing.T) {
		dir := t.TempDir()
		id := fmt.Sprintf("app.gate.abandoned.%d", time.Now().UnixNano())
		app := "GateAbandoned"

		// 本测试进程额外持有同名互斥量句柄：持有者崩溃后内核互斥量对象不会销毁，后任必走 WAIT_ABANDONED 分支。
		nameUTF16, err := windows.UTF16PtrFromString(platformGateMutexName(id, app))
		if err != nil {
			t.Fatal(err)
		}
		hKeep, err := windows.CreateMutex(nil, false, nameUTF16)
		if err != nil {
			t.Fatal(err)
		}
		defer windows.CloseHandle(hKeep)

		runCrasher(t, dir, id, app)

		g := acquireGateBounded(t, id, app, 5*time.Second)
		g.Release()
		// 遗弃接管并正常释放后，再次获取应走普通路径且不残留所有权。
		g2 := acquireGateBounded(t, id, app, 5*time.Second)
		g2.Release()
	})
}

func acquireGateBounded(t *testing.T, id, app string, timeout time.Duration) *Gate {
	t.Helper()
	type res struct {
		g   *Gate
		err error
	}
	ch := make(chan res, 1)
	go func() {
		g, err := Acquire(id, app)
		ch <- res{g: g, err: err}
	}()
	select {
	case r := <-ch:
		if r.err != nil || r.g == nil {
			t.Fatalf("Acquire(%q, %q) 失败：g=%v err=%v", id, app, r.g, r.err)
		}
		return r.g
	case <-time.After(timeout):
		t.Fatalf("Acquire(%q, %q) 在 %v 内未完成，启动门被异常持有", id, app, timeout)
		return nil
	}
}
