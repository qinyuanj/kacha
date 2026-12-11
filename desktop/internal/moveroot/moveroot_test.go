package moveroot

import (
	"os"
	"path/filepath"
	"testing"
)

func TestMigrateAndGuards(t *testing.T) {
	src := t.TempDir()
	dst := filepath.Join(t.TempDir(), "new-root")
	statePath := filepath.Join(t.TempDir(), "shell-state.json")
	_ = os.MkdirAll(filepath.Join(src, "画板"), 0o755)
	_ = os.WriteFile(filepath.Join(src, "画板", "a.ugcboard.json"), []byte(`{"v":1}`), 0o644)

	// 拒绝同目录、嵌套目录与非空目录
	if _, err := Migrate(src, src, statePath, nil); KindOf(err) != KindSameRoot {
		t.Fatalf("same root = %v", err)
	}
	if _, err := Migrate(src, filepath.Join(src, "sub"), statePath, nil); KindOf(err) != KindNested {
		t.Fatalf("nested = %v", err)
	}
	nonEmpty := t.TempDir()
	_ = os.WriteFile(filepath.Join(nonEmpty, "x"), []byte("1"), 0o644)
	if _, err := Migrate(src, nonEmpty, statePath, nil); KindOf(err) != KindNotEmpty {
		t.Fatalf("nonEmpty = %v", err)
	}

	// 正常迁移并校验字节
	rep, err := Migrate(src, dst, statePath, nil)
	if err != nil || rep.Files != 1 {
		t.Fatalf("Migrate = %+v, %v", rep, err)
	}
	got, err := os.ReadFile(filepath.Join(dst, "画板", "a.ugcboard.json"))
	if err != nil || string(got) != `{"v":1}` {
		t.Fatalf("migrated file = %q, %v", got, err)
	}
}
