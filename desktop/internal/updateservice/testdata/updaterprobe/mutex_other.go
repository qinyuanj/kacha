//go:build !windows

package main

func acquireProbeMutex(_ string) (release func() error, alreadyExists bool, err error) {
	return func() error { return nil }, false, nil
}
