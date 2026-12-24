//go:build windows

package dataroot

import (
	"errors"
	"path/filepath"
	"strings"

	"golang.org/x/sys/windows"
)

func canonicalRootKey(root string) (string, error) {
	abs, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	clean := filepath.Clean(abs)
	// 目标可能尚不存在（如迁移目标）：对最长已存在祖先消解符号链接/junction 与 8.3 短名，再拼回剩余路径。
	cur := clean
	var revTail []string
	for {
		if resolved, err := filepath.EvalSymlinks(cur); err == nil {
			if long, lerr := longPathName(resolved); lerr == nil && long != "" {
				resolved = long
			}
			parts := make([]string, 0, len(revTail)+1)
			parts = append(parts, resolved)
			for i := len(revTail) - 1; i >= 0; i-- {
				parts = append(parts, revTail[i])
			}
			return strings.ToLower(filepath.Join(parts...)), nil
		}
		parent := filepath.Dir(cur)
		if parent == cur {
			break
		}
		revTail = append(revTail, filepath.Base(cur))
		cur = parent
	}
	return strings.ToLower(clean), nil
}

func longPathName(path string) (string, error) {
	p, err := windows.UTF16PtrFromString(path)
	if err != nil {
		return "", err
	}
	buf := make([]uint16, 512)
	for {
		n, err := windows.GetLongPathName(p, &buf[0], uint32(len(buf)))
		if err != nil || n == 0 {
			return "", err
		}
		if int(n) < len(buf) {
			return windows.UTF16ToString(buf[:n]), nil
		}
		buf = make([]uint16, n)
	}
}

func acquirePlatformRootMutex(name string) (release func() error, alreadyExists bool, err error) {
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
