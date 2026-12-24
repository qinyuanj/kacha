//go:build !windows

package updateservice

import (
	"os"
	"sync"
	"testing"
	"time"
)

type trackedDetachedProcess struct {
	pid  int
	p    *os.Process
	done chan struct{}

	mu       sync.Mutex
	state    *os.ProcessState
	waitErr  error
	disarmed bool
}

func trackDetachedProcess(t *testing.T, pid int, _ string) *trackedDetachedProcess {
	t.Helper()
	if pid <= 0 {
		t.Fatalf("恢复进程 PID 非法：%d", pid)
	}
	p, err := os.FindProcess(pid)
	if err != nil {
		t.Fatalf("发现 PID=%d 时获取进程句柄失败：%v", pid, err)
	}
	d := &trackedDetachedProcess{pid: pid, p: p, done: make(chan struct{})}
	go func() {
		state, waitErr := p.Wait()
		d.mu.Lock()
		d.state = state
		d.waitErr = waitErr
		d.mu.Unlock()
		close(d.done)
	}()
	t.Cleanup(func() {
		d.mu.Lock()
		skipKill := d.disarmed
		d.mu.Unlock()
		select {
		case <-d.done:
			return
		default:
		}
		if skipKill {
			return
		}
		_ = d.p.Kill()
		select {
		case <-d.done:
		case <-time.After(5 * time.Second):
		}
	})
	return d
}

func (d *trackedDetachedProcess) disarm() {
	d.mu.Lock()
	d.disarmed = true
	d.mu.Unlock()
}

func (d *trackedDetachedProcess) waitExit(timeout time.Duration) (int, bool) {
	select {
	case <-d.done:
		d.mu.Lock()
		defer d.mu.Unlock()
		if d.state == nil {
			return -1, false
		}
		return d.state.ExitCode(), true
	case <-time.After(timeout):
		return -1, false
	}
}
