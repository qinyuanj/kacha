package startupadmission

import (
	"errors"
	"os"
	"path/filepath"
	"testing"
)

func TestReadRollbackMarkReadOnlyAndFrameworkParsing(t *testing.T) {
	exe, err := os.Executable()
	if err != nil {
		t.Fatal(err)
	}
	installDir := filepath.Dir(exe)
	prev := filepath.Join(installDir, ".mygo-previous")
	if err := os.RemoveAll(prev); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() { _ = os.RemoveAll(prev) })

	markPath := filepath.Join(prev, "update")
	lockPath := filepath.Join(prev, "started.lock")

	if readRollbackMark("1.6.0", false) != markNormal {
		t.Fatal("无 .mygo-previous 时应为 markNormal")
	}
	if err := os.MkdirAll(prev, 0o755); err != nil {
		t.Fatal(err)
	}

	cases := []struct {
		name string
		mark string
		want rollbackMarkState
	}{
		{name: "started_false_normal_first_start", mark: "1.6.0\nfrom 1.5.0\n", want: markNormal},
		{name: "from_value_named_started_not_mark", mark: "1.6.0\nfrom started\n", want: markNormal},
		{name: "newline_from_still_consumes_next_field", mark: "1.6.0\nfrom\nstarted\n", want: markNormal},
		{name: "trailing_from_without_value_after_started", mark: "1.6.0\nstarted\nfrom\n", want: markPendingRollback},
		{name: "version_mismatch_ignored", mark: "1.5.0\nfrom 1.4.0\nstarted\n", want: markNormal},
		{name: "started_true_matching_version", mark: "1.6.0\nfrom 1.5.0\nstarted\n", want: markPendingRollback},
		{name: "fields_single_line_variant", mark: "1.6.0 started from 1.5.0\n", want: markPendingRollback},
		{name: "empty_or_whitespace_mark_uncertain", mark: "  \n\t", want: markUncertain},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := os.WriteFile(markPath, []byte(tc.mark), 0o644); err != nil {
				t.Fatal(err)
			}
			_ = os.Remove(lockPath)
			if got := readRollbackMark("1.6.0", false); got != tc.want {
				t.Fatalf("readRollbackMark(%q) = %v，期望 %v", tc.mark, got, tc.want)
			}
			if _, err := os.Stat(lockPath); !os.IsNotExist(err) {
				t.Fatalf("准入判定绝不创建或打开 started.lock（无 O_CREATE）：err=%v", err)
			}
		})
	}

	// isDev 或 version 为空时框架不判定回滚，直接 markNormal。
	if readRollbackMark("1.6.0", true) != markNormal || readRollbackMark("", false) != markNormal {
		t.Fatal("isDev=true 或 version 为空时应恒为 markNormal")
	}

	// 非 ErrNotExist 的读取异常（把 update 做成目录导致 ReadFile 失败）必须归为 markUncertain，绝不冒险走持正式锁分支。
	if err := os.Remove(markPath); err != nil {
		t.Fatal(err)
	}
	if err := os.Mkdir(markPath, 0o755); err != nil {
		t.Fatal(err)
	}
	if got := readRollbackMark("1.6.0", false); got != markUncertain {
		t.Fatalf("update 读取异常应归为 markUncertain，实际 %v", got)
	}
}

func TestAcquireIdentityMutexFailsClosedAndIdempotent(t *testing.T) {
	const name = `Local\kacha-test-mutex-failclosed`

	// 1. 底层创建报错：fail-closed。
	if g, acquired, err := acquireIdentityMutex(name, func(string) (func() error, bool, error) {
		return nil, false, errors.New("simulated CreateMutex failure")
	}); err == nil || acquired || g != nil {
		t.Fatalf("互斥量创建错误必须 fail-closed：g=%v acquired=%v err=%v", g, acquired, err)
	}
	// 2. 返回 nil drop 且无 error：fail-closed。
	if g, acquired, err := acquireIdentityMutex(name, func(string) (func() error, bool, error) {
		return nil, false, nil
	}); err == nil || acquired || g != nil {
		t.Fatalf("空释放函数必须 fail-closed：g=%v acquired=%v err=%v", g, acquired, err)
	}
	// 3. 已存在（alreadyExists=true）：干净的未获取结果而非错误。
	if g, acquired, err := acquireIdentityMutex(name, func(string) (func() error, bool, error) {
		return nil, true, nil
	}); err != nil || acquired || g != nil {
		t.Fatalf("alreadyExists 应返回 (nil, false, nil)：g=%v acquired=%v err=%v", g, acquired, err)
	}
	// 4. 成功获取后 Release 幂等。
	dropped := 0
	g, acquired, err := acquireIdentityMutex(name, func(string) (func() error, bool, error) {
		return func() error { dropped++; return nil }, false, nil
	})
	if err != nil || !acquired || g == nil {
		t.Fatalf("successful acquire = (%v, %v, %v)", g, acquired, err)
	}
	_ = g.Release()
	_ = g.Release()
	if dropped != 1 {
		t.Fatalf("guard Release 必须只释放一次底层句柄，got %d", dropped)
	}
}

func TestAcquireNamedMutexExcludesConcurrentHandle(t *testing.T) {
	g, ok, err := AcquireNamedMutex(SingleInstanceMutexName("test.admission.unique", t.Name()))
	if err != nil || !ok {
		t.Fatalf("获取测试 named mutex 失败：ok=%v err=%v", ok, err)
	}
	g2, ok2, err2 := AcquireNamedMutex(SingleInstanceMutexName("test.admission.unique", t.Name()))
	if err2 != nil || ok2 || g2 != nil {
		t.Fatalf("同一 named mutex 不应被并发二次获取：g2=%v ok2=%v err2=%v", g2, ok2, err2)
	}
	_ = g.Release()
}
