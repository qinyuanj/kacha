//go:build windows

package resultsave

import (
	"syscall"
	"testing"
)

// makeUnreadableForTest 以独占模式打开文件，使后续 os.Open 因共享冲突失败，同时不影响目录遍历。
func makeUnreadableForTest(t *testing.T, path string) {
	t.Helper()
	p, err := syscall.UTF16PtrFromString(path)
	if err != nil {
		t.Fatalf("UTF16PtrFromString: %v", err)
	}
	h, err := syscall.CreateFile(p, syscall.GENERIC_READ, 0, nil, syscall.OPEN_EXISTING, syscall.FILE_ATTRIBUTE_NORMAL, 0)
	if err != nil {
		t.Fatalf("CreateFile(%s): %v", path, err)
	}
	t.Cleanup(func() { _ = syscall.CloseHandle(h) })
}
