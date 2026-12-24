//go:build !windows

package startupadmission

import (
	"errors"
	"io/fs"
	"os"
)

func createPlatformNamedMutex(string) (func() error, bool, error) {
	return nil, false, errors.New("named mutex 仅在 Windows 支持")
}

func probeNamedMutexOccupied(string) (bool, error) {
	return false, nil
}

func startedLockFree(path string) bool {
	f, err := os.OpenFile(path, os.O_RDWR, 0o600)
	if err != nil {
		return errors.Is(err, fs.ErrNotExist)
	}
	_ = f.Close()
	return false
}
