//go:build !windows

package resultsave

import (
	"os"
	"testing"
)

func makeUnreadableForTest(t *testing.T, path string) {
	t.Helper()
	if err := os.Chmod(path, 0); err != nil {
		t.Fatalf("Chmod(%s): %v", path, err)
	}
	t.Cleanup(func() { _ = os.Chmod(path, 0o644) })
}
