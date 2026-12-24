//go:build windows

package main

import (
	"errors"

	"golang.org/x/sys/windows"
)

func acquireProbeMutex(name string) (release func() error, alreadyExists bool, err error) {
	if name == "" {
		return func() error { return nil }, false, nil
	}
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
		return nil, false, errors.New("CreateMutex returned null handle")
	}
	return func() error { return windows.CloseHandle(handle) }, false, nil
}
