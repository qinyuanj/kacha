package startupadmission

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func TestIsPendingRollbackReadOnlyOnMarksAndNeverCreatesStartedLock(t *testing.T) {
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

	if IsPendingRollback("1.6.0", false) {
		t.Fatal("无 .mygo-previous 时应为 false")
	}
	if err := os.MkdirAll(prev, 0o755); err != nil {
		t.Fatal(err)
	}
	lockPath := filepath.Join(prev, "started.lock")

	// started=false 的正常首启标记：无论 started.lock 是否存在都不应视为待回滚，且绝不创建 started.lock。
	if err := os.WriteFile(filepath.Join(prev, "update"), []byte("1.6.0\nfrom 1.5.0\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if IsPendingRollback("1.6.0", false) {
		t.Fatal("started=false 不应判为待回滚")
	}
	if _, err := os.Stat(lockPath); !os.IsNotExist(err) {
		t.Fatalf("started=false 探测不得创建 started.lock：err=%v", err)
	}
	if IsPendingRollback("1.6.0", true) {
		t.Fatal("isDev=true 应恒为 false")
	}
	if IsPendingRollback("", false) {
		t.Fatal("version 为空应恒为 false")
	}
	// 版本不匹配时不回滚。
	if err := os.WriteFile(filepath.Join(prev, "update"), []byte("1.5.0\nfrom 1.4.0\nstarted\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	if IsPendingRollback("1.6.0", false) {
		t.Fatal("标记版本与当前版本不一致时不应判为待回滚")
	}
	// started=true 且 started.lock 不存在（前任异常退出后文件被删）：应判为待回滚，但仍不创建 started.lock 文件。
	if err := os.WriteFile(filepath.Join(prev, "update"), []byte("1.6.0\nfrom 1.5.0\nstarted\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	_ = os.Remove(lockPath)
	if !IsPendingRollback("1.6.0", false) {
		t.Fatal("started=true 且 started.lock 不存在时应判为待回滚")
	}
	if _, err := os.Stat(lockPath); !os.IsNotExist(err) {
		t.Fatalf("探测 started.lock 不存在状态时必须保持无 O_CREATE（不得创建文件）：err=%v", err)
	}
}

func TestIdentityAndNamedMutexHelpers(t *testing.T) {
	id, name := SingleInstanceIdentity("Kacha")
	if id != "app.kacha.desktop" || name != "Kacha" {
		t.Fatalf("prod identity = %q, %q", id, name)
	}
	id, name = SingleInstanceIdentity("Kacha Dev")
	if id != "app.kacha.desktop.dev" || name != "Kacha Dev" {
		t.Fatalf("dev identity = %q, %q", id, name)
	}
	if !strings.HasPrefix(SingleInstanceMutexName("app.kacha.desktop", "Kacha"), `Local\kacha-single-instance-`) {
		t.Fatalf("mutex 名称前缀不符：%s", SingleInstanceMutexName("app.kacha.desktop", "Kacha"))
	}

	if g, ok, err := AcquireIdentityMutex("x", func(string) (func() error, bool, error) {
		return nil, false, os.ErrPermission
	}); err == nil || ok || g != nil {
		t.Fatalf("互斥量创建错误必须 fail-closed：g=%v ok=%v err=%v", g, ok, err)
	}
	if g, ok, err := AcquireIdentityMutex("x", func(string) (func() error, bool, error) {
		return nil, false, nil
	}); err == nil || ok || g != nil {
		t.Fatalf("空释放函数必须 fail-closed：g=%v ok=%v err=%v", g, ok, err)
	}
	g, ok, err := AcquireNamedMutex(SingleInstanceMutexName("test.admission", t.Name()))
	if err != nil || !ok {
		t.Fatalf("获取测试 named mutex 失败：ok=%v err=%v", ok, err)
	}
	g2, ok2, err2 := AcquireNamedMutex(SingleInstanceMutexName("test.admission", t.Name()))
	if err2 != nil || ok2 || g2 != nil {
		t.Fatalf("同一 named mutex 不应被并发二次获取：g2=%v ok2=%v err2=%v", g2, ok2, err2)
	}
	_ = g.Release()
}
