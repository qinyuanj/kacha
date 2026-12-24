//go:build windows

package startupadmission

import (
	"errors"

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
