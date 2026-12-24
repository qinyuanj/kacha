package moveroot

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
	"time"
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

func TestMigrateLockTargetLifecycle(t *testing.T) {
	src := t.TempDir()
	_ = os.WriteFile(filepath.Join(src, "a.txt"), []byte("payload"), 0o644)
	statePath := filepath.Join(t.TempDir(), "shell-state.json")
	dst := filepath.Join(t.TempDir(), "target")

	var lockedDst string
	lockCalls, unlocks := 0, 0
	release := func() error { unlocks++; return nil }
	opts := &Options{
		LockTarget: func(gotDst string) (func() error, error) {
			lockCalls++
			lockedDst = gotDst
			return release, nil
		},
	}

	// 校验失败（同根、非空）时不占用目标锁，保持原有错误分类。
	if _, err := Migrate(src, src, statePath, opts); KindOf(err) != KindSameRoot {
		t.Fatalf("same root = %v", err)
	}
	if lockCalls != 0 {
		t.Fatalf("sameRoot 校验失败前不应锁定目标，实际 LockTarget 调用 %d 次", lockCalls)
	}

	// 成功时目标锁所有权随 Report 移交调用方，Migrate 内部不得自行释放。
	rep, err := Migrate(src, dst, statePath, opts)
	if err != nil {
		t.Fatalf("Migrate success = %v", err)
	}
	if lockCalls != 1 || lockedDst != rep.Target {
		t.Fatalf("LockTarget dst = %q (calls=%d), want rep.Target %q", lockedDst, lockCalls, rep.Target)
	}
	if unlocks != 0 {
		t.Fatalf("Migrate 成功后不应释放已移交的目标锁，unlocks=%d", unlocks)
	}
	if err := release(); err != nil || unlocks != 1 {
		t.Fatalf("caller release = %v (unlocks=%d)", err, unlocks)
	}

	// 锁定后中途失败（此处让 Remember 的 statePath 父路径是文件）必须释放目标锁。
	blocker := filepath.Join(t.TempDir(), "blocker")
	_ = os.WriteFile(blocker, []byte("not a dir"), 0o644)
	badState := filepath.Join(blocker, "shell-state.json")
	if _, err := Migrate(src, filepath.Join(t.TempDir(), "dst2"), badState, opts); err == nil {
		t.Fatal("expected Remember failure")
	}
	if lockCalls != 2 || unlocks != 2 {
		t.Fatalf("失败迁移后必须释放目标锁: lockCalls=%d unlocks=%d, want 2/2", lockCalls, unlocks)
	}
}

func TestMigrateRechecksEmptyAfterLockTarget(t *testing.T) {
	src := t.TempDir()
	_ = os.WriteFile(filepath.Join(src, "a.txt"), []byte("payload"), 0o644)
	stateDir := t.TempDir()
	statePath := filepath.Join(stateDir, "shell-state.json")
	dst := filepath.Join(t.TempDir(), "target")

	unlocks := 0
	opts := &Options{
		LockTarget: func(gotDst string) (func() error, error) {
			// 模拟首次 ensureEmpty 之后、取得目标锁期间被另一写入方放入文件。
			if err := os.MkdirAll(gotDst, 0o755); err != nil {
				return nil, err
			}
			if err := os.WriteFile(filepath.Join(gotDst, "raced.txt"), []byte("other writer"), 0o644); err != nil {
				return nil, err
			}
			return func() error { unlocks++; return nil }, nil
		},
	}

	if _, err := Migrate(src, dst, statePath, opts); KindOf(err) != KindNotEmpty {
		t.Fatalf("锁后复查发现非空目标应返回 KindNotEmpty，实际 err=%v (Kind=%q)", err, KindOf(err))
	}
	if unlocks != 1 {
		t.Fatalf("锁后非空失败必须释放目标锁，unlocks=%d, want 1", unlocks)
	}
	if _, err := os.Stat(statePath); !os.IsNotExist(err) {
		t.Fatalf("迁移未发生时不应写入 shell-state.json: %v", err)
	}
	if _, err := os.Stat(filepath.Join(dst, "a.txt")); !os.IsNotExist(err) {
		t.Fatalf("非空目标不应被覆盖复制 a.txt: %v", err)
	}
}

func TestMigrateDoesNotProbeWriteBeforeLockTarget(t *testing.T) {
	src := t.TempDir()
	if err := os.WriteFile(filepath.Join(src, "a.txt"), []byte("payload"), 0o644); err != nil {
		t.Fatal(err)
	}
	oldTime := time.Now().Add(-2 * time.Hour).Truncate(time.Second)

	t.Run("existing-empty-target", func(t *testing.T) {
		dst := t.TempDir()
		if err := os.Chtimes(dst, oldTime, oldTime); err != nil {
			t.Fatal(err)
		}
		before, err := os.Stat(dst)
		if err != nil {
			t.Fatal(err)
		}
		statePath := filepath.Join(t.TempDir(), "shell-state.json")
		lockErr := errors.New("target occupied")
		_, err = Migrate(src, dst, statePath, &Options{
			LockTarget: func(string) (func() error, error) {
				return nil, lockErr
			},
		})
		if !errors.Is(err, lockErr) {
			t.Fatalf("Migrate err = %v, want %v", err, lockErr)
		}
		after, err := os.Stat(dst)
		if err != nil {
			t.Fatal(err)
		}
		if !after.ModTime().Equal(before.ModTime()) {
			t.Fatalf("目标锁拒绝前发生了探测写入：dst mtime 从 %v 变为 %v", before.ModTime(), after.ModTime())
		}
		if _, err := os.Stat(statePath); !os.IsNotExist(err) {
			t.Fatalf("目标锁拒绝后不应写状态文件: %v", err)
		}
	})

	t.Run("missing-target-under-existing-parent", func(t *testing.T) {
		parent := t.TempDir()
		if err := os.Chtimes(parent, oldTime, oldTime); err != nil {
			t.Fatal(err)
		}
		before, err := os.Stat(parent)
		if err != nil {
			t.Fatal(err)
		}
		dst := filepath.Join(parent, "not-yet-created")
		statePath := filepath.Join(t.TempDir(), "shell-state.json")
		lockErr := errors.New("target occupied")
		_, err = Migrate(src, dst, statePath, &Options{
			LockTarget: func(string) (func() error, error) {
				return nil, lockErr
			},
		})
		if !errors.Is(err, lockErr) {
			t.Fatalf("Migrate err = %v, want %v", err, lockErr)
		}
		after, err := os.Stat(parent)
		if err != nil {
			t.Fatal(err)
		}
		if !after.ModTime().Equal(before.ModTime()) {
			t.Fatalf("目标锁拒绝前在父目录发生了探测写入：parent mtime 从 %v 变为 %v", before.ModTime(), after.ModTime())
		}
		if _, err := os.Stat(dst); !os.IsNotExist(err) {
			t.Fatalf("目标锁拒绝后不应创建目标目录: %v", err)
		}
	})
}
