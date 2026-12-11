package pathguard

import (
	"os"
	"path/filepath"
	"strings"
)

func Inside(root, path string) bool {
	root, path, ok := absolutize(root, path)
	if !ok {
		return false
	}
	return strings.HasPrefix(strings.ToLower(path), prefix(root))
}

func InsideOrSame(root, path string) bool {
	return Same(root, path) || Inside(root, path)
}

func Same(a, b string) bool {
	absA, err := filepath.Abs(a)
	if err != nil {
		return false
	}
	absB, err := filepath.Abs(b)
	if err != nil {
		return false
	}
	return strings.EqualFold(filepath.Clean(absA), filepath.Clean(absB))
}

func absolutize(root, path string) (string, string, bool) {
	absRoot, err := filepath.Abs(root)
	if err != nil {
		return "", "", false
	}
	absPath, err := filepath.Abs(path)
	if err != nil {
		return "", "", false
	}
	return filepath.Clean(absRoot), filepath.Clean(absPath), true
}

func prefix(root string) string {
	lowered := strings.ToLower(root)
	if strings.HasSuffix(lowered, string(os.PathSeparator)) {
		return lowered
	}
	return lowered + string(os.PathSeparator)
}
