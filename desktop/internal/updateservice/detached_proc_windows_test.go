//go:build windows

package updateservice

import (
	"strings"
	"sync"
	"testing"
	"time"

	"golang.org/x/sys/windows"
)

// trackedDetachedProcess 在首次发现非直系子进程（如框架恢复拉起的孙进程）PID 的当下
// 通过 OpenProcess 固定唯一内核进程句柄并校验进程映像；全程 Wait、读退出码与兜底终止
// 均只操作该已固定句柄，正常 Wait 完成后 disarm 停用 cleanup 终止，绝不事后按裸 PID 查找杀进程。
type trackedDetachedProcess struct {
	pid  int
	h    windows.Handle
	done chan struct{}

	mu        sync.Mutex
	exitCode  int
	waitErr   error
	waited    bool
	disarmed  bool
	closeOnce sync.Once
}

func trackDetachedProcess(t *testing.T, pid int, expectedExe string) *trackedDetachedProcess {
	t.Helper()
	if pid <= 0 {
		t.Fatalf("恢复进程 PID 非法：%d", pid)
	}
	h, err := windows.OpenProcess(
		windows.SYNCHRONIZE|windows.PROCESS_TERMINATE|windows.PROCESS_QUERY_LIMITED_INFORMATION,
		false,
		uint32(pid),
	)
	if err != nil {
		t.Fatalf("发现 PID=%d 时固定进程句柄失败：%v", pid, err)
	}
	if expectedExe != "" {
		buf := make([]uint16, 32768)
		n := uint32(len(buf))
		if qErr := windows.QueryFullProcessImageName(h, 0, &buf[0], &n); qErr != nil {
			_ = windows.CloseHandle(h)
			t.Fatalf("发现 PID=%d 时查询进程映像失败：%v", pid, qErr)
		}
		if got := windows.UTF16ToString(buf[:n]); !strings.EqualFold(got, expectedExe) {
			_ = windows.CloseHandle(h)
			t.Fatalf("发现 PID=%d 时固定句柄映像不匹配：got=%q want=%q", pid, got, expectedExe)
		}
	}

	d := &trackedDetachedProcess{pid: pid, h: h, done: make(chan struct{})}
	go func() {
		res, wErr := windows.WaitForSingleObject(h, windows.INFINITE)
		var ec uint32
		if wErr == nil && res == uint32(windows.WAIT_OBJECT_0) {
			wErr = windows.GetExitCodeProcess(h, &ec)
		}
		d.mu.Lock()
		if wErr == nil && res == uint32(windows.WAIT_OBJECT_0) {
			d.exitCode = int(ec)
			d.waited = true
		} else {
			d.exitCode = -1
			d.waitErr = wErr
		}
		d.mu.Unlock()
		close(d.done)
	}()

	t.Cleanup(func() {
		d.mu.Lock()
		skipKill := d.disarmed
		d.mu.Unlock()

		exited := false
		select {
		case <-d.done:
			exited = true
		default:
		}
		if !exited && !skipKill {
			_ = windows.TerminateProcess(d.h, 1)
			select {
			case <-d.done:
				exited = true
			case <-time.After(5 * time.Second):
			}
		}
		if exited {
			d.closeOnce.Do(func() { _ = windows.CloseHandle(d.h) })
		}
	})
	return d
}

// disarm 在正常 waitExit 完成后调用，停用兜底清理中的 TerminateProcess，并释放已结束的进程句柄。
func (d *trackedDetachedProcess) disarm() {
	d.mu.Lock()
	d.disarmed = true
	d.mu.Unlock()
	select {
	case <-d.done:
		d.closeOnce.Do(func() { _ = windows.CloseHandle(d.h) })
	default:
	}
}

// waitExit 在有界时间内等待固定句柄对应的进程退出并返回退出码。
func (d *trackedDetachedProcess) waitExit(timeout time.Duration) (int, bool) {
	select {
	case <-d.done:
		d.mu.Lock()
		defer d.mu.Unlock()
		return d.exitCode, d.waited
	case <-time.After(timeout):
		return -1, false
	}
}
