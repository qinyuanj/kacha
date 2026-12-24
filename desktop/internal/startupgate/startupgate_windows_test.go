//go:build windows

package startupgate

import (
	"errors"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

const stillActiveExitCode = 259

// TestStartupGateCrashAbandonmentAndChildDoesNotInheritHandle 验证持门崩溃的父进程留下仍存活孙进程时：
//  1. 绝不在 Acquire 前杀孙进程：孙进程在 Acquire 前后均保活；
//  2. 句柄不继承通过内核对象生命周期直接证明（而非仅凭 mutex WAIT_ABANDONED）：
//     持有者在孙进程存活期间 os.Exit(42) 后，同名互斥量内核对象已随持有者关闭句柄而销毁
//     （OpenMutex 返回 ERROR_FILE_NOT_FOUND），说明活着的孙进程没有继承该句柄；
//     随后后任 Acquire 持有同一互斥量时 OpenMutex 必须命中（探针正向自检）；
//  3. 同步验证遗弃互斥量恢复（独立子场景：测试额外持有句柄保持内核对象存活，持有者崩溃后 Acquire 仍顺利取得）；
//  4. 用同一个经过映像路径校验的固定孙进程句柄做保活确认、有界 Wait 与兜底清理，绝不按裸 PID 事后查找杀进程。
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

	// 1. 父进程持有启动门、拉起孙进程并完成保活握手后，以 exit 42 异常退出且不调用 Release。
	cmd := exec.Command(exe, "-test.run=TestStartupGateCrashAbandonmentAndChildDoesNotInheritHandle")
	cmd.Env = helperEnv(t, dir, id, app, "hold-crash-leave-child")
	if runErr := cmd.Run(); runErr == nil || !strings.Contains(runErr.Error(), "exit status 42") {
		t.Fatalf("持有者应以 exit 42 退出，实际 err=%v", runErr)
	}

	pidData, err := os.ReadFile(filepath.Join(dir, "grandchild-started"))
	if err != nil {
		t.Fatalf("持有者崩溃前未完成孙进程保活握手：%v", err)
	}
	pid, err := strconv.Atoi(strings.TrimSpace(string(pidData)))
	if err != nil || pid <= 0 {
		t.Fatalf("孙进程 PID 无效：%q", string(pidData))
	}

	// 2. 立即打开并固定同一个孙进程句柄，全程用于映像核验、存活断言、有界等待与清理。
	hProc, err := windows.OpenProcess(
		windows.SYNCHRONIZE|windows.PROCESS_TERMINATE|windows.PROCESS_QUERY_LIMITED_INFORMATION,
		false,
		uint32(pid),
	)
	if err != nil {
		t.Fatalf("固定孙进程句柄失败：%v", err)
	}
	var closeOnce sync.Once
	var disarmedMu sync.Mutex
	disarmed := false
	t.Cleanup(func() {
		disarmedMu.Lock()
		skipKill := disarmed
		disarmedMu.Unlock()
		closeOnce.Do(func() {
			if !skipKill {
				if r, wErr := windows.WaitForSingleObject(hProc, 0); wErr == nil && r == uint32(windows.WAIT_TIMEOUT) {
					_ = windows.TerminateProcess(hProc, 1)
					_, _ = windows.WaitForSingleObject(hProc, 5000)
				}
			}
			_ = windows.CloseHandle(hProc)
		})
	})

	// 校验该固定句柄确实指向本测试二进制映像，防止 PID 复用误判。
	buf := make([]uint16, 32768)
	n := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(hProc, 0, &buf[0], &n); err != nil {
		t.Fatalf("查询固定句柄进程映像失败：%v", err)
	}
	if imgPath := windows.UTF16ToString(buf[:n]); !strings.EqualFold(imgPath, exe) {
		t.Fatalf("固定句柄对应进程映像不是测试二进制：got=%q want=%q", imgPath, exe)
	}

	assertGrandchildAlive := func(stage string) {
		t.Helper()
		if r, wErr := windows.WaitForSingleObject(hProc, 0); wErr != nil || r != uint32(windows.WAIT_TIMEOUT) {
			t.Fatalf("%s：孙进程应仍在运行，got wait=0x%x err=%v", stage, r, wErr)
		}
		var ec uint32
		if err := windows.GetExitCodeProcess(hProc, &ec); err != nil || ec != stillActiveExitCode {
			t.Fatalf("%s：孙进程退出码应为 STILL_ACTIVE(259)，got=%d err=%v", stage, ec, err)
		}
	}

	// 3. 保活确认：父进程已死，孙进程必须仍在运行（绝不在 Acquire 前杀孙进程）。
	assertGrandchildAlive("Acquire 前")

	// 4. 直接观测内核互斥量对象生命周期证明句柄未继承：
	//    父进程已退出且本测试未持有该互斥量句柄，若孙进程继承了门句柄，则内核对象仍存在，OpenMutex 会成功；
	//    反之 OpenMutex 必须返回 ERROR_FILE_NOT_FOUND。
	mutexName := platformGateMutexName(id, app)
	nameUTF16, err := windows.UTF16PtrFromString(mutexName)
	if err != nil {
		t.Fatal(err)
	}
	hLeak, openErr := windows.OpenMutex(windows.SYNCHRONIZE, false, nameUTF16)
	if openErr == nil {
		_ = windows.CloseHandle(hLeak)
		t.Fatalf("持有者已退出且孙进程仍存活时，启动门内核互斥量 %s 仍存在，说明句柄被孙进程继承泄漏", mutexName)
	}
	if !errors.Is(openErr, windows.ERROR_FILE_NOT_FOUND) {
		t.Fatalf("OpenMutex 探测返回非预期错误：%v", openErr)
	}

	// 5. 孙进程仍活着时，后任 Acquire 必须在有界时间内成功；并做 OpenMutex 正向自检确认探测有效。
	g := acquireGateBounded(t, id, app, 5*time.Second)
	hCheck, checkErr := windows.OpenMutex(windows.SYNCHRONIZE, false, nameUTF16)
	if checkErr != nil || hCheck == 0 {
		g.Release()
		t.Fatalf("正向自检失败：持有启动门时 OpenMutex 应找到内核对象 %s，err=%v", mutexName, checkErr)
	}
	_ = windows.CloseHandle(hCheck)
	assertGrandchildAlive("Acquire 后")
	g.Release()

	// 6. 单独验证 WAIT_ABANDONED 恢复：测试进程额外持有内核对象句柄使其在持有者崩溃后继续存活，
	//    持有者崩溃遗弃互斥量后，后任 Acquire 仍须在有界时间内正常获得所有权并可 Release。
	abandonID := id + ".abandoned"
	abandonNameUTF16, err := windows.UTF16PtrFromString(platformGateMutexName(abandonID, app))
	if err != nil {
		t.Fatal(err)
	}
	hKeep, err := windows.CreateMutex(nil, false, abandonNameUTF16)
	if err != nil {
		t.Fatalf("预创建遗弃测试观测句柄失败：%v", err)
	}
	defer windows.CloseHandle(hKeep)

	cmdAbandon := exec.Command(exe, "-test.run=TestStartupGateCrashAbandonmentAndChildDoesNotInheritHandle")
	cmdAbandon.Env = helperEnv(t, dir, abandonID, app, "hold-crash-no-child")
	if runErr := cmdAbandon.Run(); runErr == nil || !strings.Contains(runErr.Error(), "exit status 42") {
		t.Fatalf("遗弃测试持有者应以 exit 42 退出，实际 err=%v", runErr)
	}
	gAbandon := acquireGateBounded(t, abandonID, app, 5*time.Second)
	gAbandon.Release()

	// 7. 孙进程仍保活至此处：通过哨兵让其正常退出，并用同一个已固定句柄做有界 Wait 与退出码 0 确认，再停用 cleanup 终止。
	assertGrandchildAlive("放行退出前")
	if err := os.WriteFile(filepath.Join(dir, "grandchild-allow-exit"), []byte("go"), 0o644); err != nil {
		t.Fatal(err)
	}
	waitRes, waitErr := windows.WaitForSingleObject(hProc, 10000)
	if waitErr != nil || waitRes != uint32(windows.WAIT_OBJECT_0) {
		t.Fatalf("等待孙进程正常退出失败或超时：res=0x%x err=%v", waitRes, waitErr)
	}
	var exitCode uint32
	if err := windows.GetExitCodeProcess(hProc, &exitCode); err != nil || exitCode != 0 {
		t.Fatalf("孙进程正常退出码应为 0，got=%d err=%v", exitCode, err)
	}
	disarmedMu.Lock()
	disarmed = true
	disarmedMu.Unlock()
	closeOnce.Do(func() { _ = windows.CloseHandle(hProc) })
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
