//go:build !windows

package main

func acquirePlatformSingleInstanceMutex(string) (func() error, bool, error) {
	return nil, false, nil
}
