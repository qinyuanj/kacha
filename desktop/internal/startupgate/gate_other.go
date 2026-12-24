//go:build !windows

package startupgate

func acquirePlatformGate(_, _ string) (*Gate, error) {
	return &Gate{}, nil
}
