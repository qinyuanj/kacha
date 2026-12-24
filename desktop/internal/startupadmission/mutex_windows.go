//go:build windows

package startupadmission

import (
	"errors"
	"io/fs"
	"os"

	"golang.org/x/sys/windows"
)

func createPlatformNamedMutex(name string) (release func() error, alreadyExists bool, err error) {
	nameUTF16, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return nil, false, err
	}
	handle, err := windows.CreateMutex(nil, false, nameUTF16)
	if errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		if handle != 0 {
			_ = windows.CloseHandle(handle)
		}
		return nil, true, nil
	}
	if err != nil {
		if handle != 0 {
			_ = windows.CloseHandle(handle)
		}
		if errors.Is(err, windows.ERROR_ACCESS_DENIED) {
			return nil, true, nil
		}
		return nil, false, err
	}
	if handle == 0 {
		return nil, false, errors.New("CreateMutex 成功但返回空句柄")
	}
	return func() error {
		return windows.CloseHandle(handle)
	}, false, nil
}

// probeNamedMutexOccupied 非持有式探测 named mutex 是否已存在：
// 用 OpenMutex（不创建新互斥量），探测成功立即关闭句柄；原不存在或访问被拒按约定判定。
func probeNamedMutexOccupied(name string) (bool, error) {
	nameUTF16, err := windows.UTF16PtrFromString(name)
	if err != nil {
		return false, err
	}
	handle, err := windows.OpenMutex(windows.SYNCHRONIZE, false, nameUTF16)
	if err == nil {
		if handle != 0 {
			_ = windows.CloseHandle(handle)
		}
		return true, nil
	}
	if errors.Is(err, windows.ERROR_FILE_NOT_FOUND) {
		return false, nil
	}
	if errors.Is(err, windows.ERROR_ACCESS_DENIED) || errors.Is(err, windows.ERROR_ALREADY_EXISTS) {
		return true, nil
	}
	return true, err
}

// startedLockFree 以不带 O_CREATE 方式打开 started.lock，并用非阻塞 LockFileEx 探测字节 0 长度 1 的锁。
// 与 MyGo v1.0.0-beta.15 document_windows.go lockFile 参数一致（LOCKFILE_FAIL_IMMEDIATELY=1, LOCKFILE_EXCLUSIVE_LOCK=2）。
func startedLockFree(path string) bool {
	f, err := os.OpenFile(path, os.O_RDWR, 0o600)
	if err != nil {
		return errors.Is(err, fs.ErrNotExist)
	}
	defer f.Close()

	const lockFlags = 1 | 2
	var ol windows.Overlapped
	lockErr := windows.LockFileEx(windows.Handle(f.Fd()), lockFlags, 0, 1, 0, &ol)
	if lockErr != nil {
		// ERROR_LOCK_VIOLATION 表示存活首启仍持锁；其他打开/加锁错误同样保守按「非空闲待回滚」处理（返回 false）。
		return false
	}
	if unlockErr := windows.UnlockFileEx(windows.Handle(f.Fd()), 0, 1, 0, &ol); unlockErr != nil {
		return false
	}
	return true
}
