//go:build !windows

package startupadmission

import "errors"

func createPlatformNamedMutex(string) (func() error, bool, error) {
	return nil, false, errors.New("named mutex 仅在 Windows 支持")
}

func probeNamedMutexOccupied(string) (bool, error) {
	return false, nil
}
