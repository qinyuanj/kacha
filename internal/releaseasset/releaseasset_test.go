package releaseasset

import "testing"

func TestIsFormalVersion(t *testing.T) {
	valid := []string{"0.0.0", "1.9.9", "10.20.30", "0.1.0"}
	for _, version := range valid {
		if !IsFormalVersion(version) {
			t.Errorf("IsFormalVersion(%q) = false, 期望正式版本号通过", version)
		}
	}
	invalid := []string{"", "v1.5.0", "1.5", "1.5.0-rc1", "01.5.0", "1.05.0", "1.5.0+build", "1.5.0\n", "../1.5.0"}
	for _, version := range invalid {
		if IsFormalVersion(version) {
			t.Errorf("IsFormalVersion(%q) = true, 期望非正式版本号拒绝", version)
		}
	}
}
