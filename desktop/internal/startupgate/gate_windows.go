//go:build windows

package startupgate

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"runtime"
	"time"

	"golang.org/x/sys/windows"
)

func platformGateMutexName(identifier, appName string) string {
	sum := sha256.Sum256([]byte(identifier + "\n" + appName))
	return `Local\kacha-startup-gate-` + hex.EncodeToString(sum[:8])
}

func openPlatformGateMutex(identifier, appName string) (windows.Handle, error) {
	nameUTF16, err := windows.UTF16PtrFromString(platformGateMutexName(identifier, appName))
	if err != nil {
		return 0, err
	}
	h, err := windows.CreateMutex(nil, false, nameUTF16)
	if h == 0 {
		if err == nil {
			err = errors.New("CreateMutex 返回空句柄")
		}
		return 0, fmt.Errorf("创建启动门互斥量失败: %w", err)
	}
	if err != nil && !errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		_ = windows.CloseHandle(h)
		return 0, fmt.Errorf("创建启动门互斥量失败: %w", err)
	}
	// 句柄显式不可继承：恢复子进程或任何派生子进程都不会替前任继续持有启动门。
	if err := windows.SetHandleInformation(h, windows.HANDLE_FLAG_INHERIT, 0); err != nil {
		_ = windows.CloseHandle(h)
		return 0, fmt.Errorf("设置启动门句柄不可继承失败: %w", err)
	}
	return h, nil
}

func acquirePlatformGate(identifier, appName string) (*Gate, error) {
	ready := make(chan error, 1)
	releaseCh := make(chan chan struct{}, 1)

	go func() {
		// Windows mutex 归属绑定 OS 线程：固定同一线程执行 WaitForSingleObject 与 ReleaseMutex。
		runtime.LockOSThread()
		defer runtime.UnlockOSThread()

		h, err := openPlatformGateMutex(identifier, appName)
		if err != nil {
			ready <- err
			return
		}
		defer windows.CloseHandle(h)

		r, err := windows.WaitForSingleObject(h, windows.INFINITE)
		if err != nil {
			ready <- fmt.Errorf("等待启动门失败: %w", err)
			return
		}
		if r != windows.WAIT_OBJECT_0 && r != windows.WAIT_ABANDONED {
			ready <- fmt.Errorf("等待启动门返回异常状态 0x%x", r)
			return
		}
		ready <- nil

		if done := <-releaseCh; done != nil {
			if err := windows.ReleaseMutex(h); err != nil {
				log.Printf("startupgate: 释放启动门互斥量失败: %v", err)
			}
			close(done)
		}
	}()

	if err := <-ready; err != nil {
		return nil, err
	}
	return &Gate{releaseFn: func() {
		done := make(chan struct{})
		releaseCh <- done
		select {
		case <-done:
		case <-time.After(5 * time.Second):
		}
	}}, nil
}

func queryCurrentProcessImagePath() (string, error) {
	buf := make([]uint16, 32768)
	n := uint32(len(buf))
	if err := windows.QueryFullProcessImageName(windows.CurrentProcess(), 0, &buf[0], &n); err != nil {
		return "", fmt.Errorf("查询当前进程映像路径失败: %w", err)
	}
	return windows.UTF16ToString(buf[:n]), nil
}

func runningImageCurrentPlatform() (bool, error) {
	origExe, err := os.Executable()
	if err != nil {
		return false, fmt.Errorf("获取启动可执行路径失败: %w", err)
	}
	liveImg, err := queryCurrentProcessImagePath()
	if err != nil {
		return false, err
	}
	fiOrig, err := os.Stat(origExe)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return false, nil
		}
		return false, fmt.Errorf("读取启动可执行文件状态失败: %w", err)
	}
	fiLive, err := os.Stat(liveImg)
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return false, nil
		}
		return false, fmt.Errorf("读取当前进程映像文件状态失败: %w", err)
	}
	return os.SameFile(fiOrig, fiLive), nil
}
