//go:build !windows

package startupgate

func acquirePlatformGate(_, _ string) (*Gate, error) {
	return &Gate{}, nil
}

func runningImageCurrentPlatform() (bool, error) {
	return true, nil
}
