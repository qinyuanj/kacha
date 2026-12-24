//go:build !windows

package dataroot

import (
	"errors"
	"path/filepath"
)

func canonicalRootKey(root string) (string, error) {
	abs, err := filepath.Abs(root)
	if err != nil {
		return "", err
	}
	return filepath.Clean(abs), nil
}

func acquirePlatformRootMutex(string) (func() error, bool, error) {
	return nil, false, errors.New("数据根跨进程写保护互斥锁仅在 Windows 支持")
}
