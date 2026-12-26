//go:build windows

package main

import (
	"bytes"
	"errors"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/httpclient/httpclienttest"
	"github.com/qinyuanj/kacha/desktop/internal/startupadmission"
)

// TestRealDesktopBinaryBlackBoxStartupAdmission 直接编译并运行真实 ./desktop 二进制（零测试镜像）：
// 验证真实生产入口 desktop/main.go 的 MYGO_GENERATE 零副作用完整绑定、同身份占位拒启、
// 以及 Kacha Dev 占用共享实际数据根时的拒启（均在 App.Run() 前退出且不改写 .mygo-previous/update）。
func TestRealDesktopBinaryBlackBoxStartupAdmission(t *testing.T) {
	buildDir := t.TempDir()
	desktopExe := filepath.Join(buildDir, "Kacha.exe")

	buildCmd := exec.Command(
		"go", "build",
		"-tags", "mygo_updates",
		"-ldflags", "-X github.com/egoist/mygo.packageVersion=1.6.0 -X github.com/egoist/mygo.packageUpdateFeed=https://updates.kacha.invalid/updates/update-windows-amd64.json",
		"-o", desktopExe,
		".",
	)
	buildCmd.Env = httpclienttest.ToolchainEnv(os.Environ())
	if out, err := buildCmd.CombinedOutput(); err != nil {
		t.Fatalf("编译真实 ./desktop 失败：%v\n%s", err, string(out))
	}

	t.Run("MYGO_GENERATE_zero_side_effects_and_full_bindings", func(t *testing.T) {
		work := t.TempDir()
		freshAppData := filepath.Join(work, "appdata")
		freshLocalAppData := filepath.Join(work, "localappdata")
		shortTemp := filepath.Join(work, "tmp")
		for _, d := range []string{freshAppData, freshLocalAppData, shortTemp} {
			if err := os.MkdirAll(d, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		genOut := filepath.Join(work, "generated-desktop-mygo.ts")

		cmd := exec.Command(desktopExe)
		cmd.Dir = work
		cmd.Env = buildDesktopBlackBoxEnv(shortTemp, freshAppData, freshLocalAppData, map[string]string{
			"MYGO_GENERATE": genOut,
		})
		if out, err := cmd.CombinedOutput(); err != nil {
			t.Fatalf("真实 ./desktop MYGO_GENERATE 失败：%v\n%s", err, string(out))
		}

		bindingsBytes, err := os.ReadFile(genOut)
		if err != nil {
			t.Fatalf("读取真实 ./desktop 生成绑定失败：%v", err)
		}
		bindings := string(bindingsBytes)
		for _, service := range []string{"Shell", "Feedback", "Local", "Usage", "Clipboard", "Pack", "Gateway", "Update", "Diagnostics", "Storage"} {
			want := "export const " + service + " = {"
			if !strings.Contains(bindings, want) {
				t.Fatalf("真实 ./desktop MYGO_GENERATE 绑定缺少服务 %s（%s）", service, want)
			}
		}
		for _, method := range []string{
			"Gateway.HasApiKey", "Gateway.WriteApiKeyForSource", "Gateway.DeleteApiKeyForSource", "Gateway.ApplySourceSettings",
			"Gateway.SourceCredentialRevision", "Gateway.RequestForSource", "Gateway.RequestForFrozenSource",
			"Gateway.Request", "Gateway.DownloadToFile", "Gateway.CancelDownload",
		} {
			if !strings.Contains(bindings, `"`+method+`"`) {
				t.Fatalf("真实 ./desktop MYGO_GENERATE 绑定缺少 RPC %s", method)
			}
		}
		for _, forbidden := range []string{"Gateway.ReadApiKey", "Gateway.StoredSecrets"} {
			if strings.Contains(bindings, forbidden) {
				t.Fatalf("真实 ./desktop MYGO_GENERATE 泄露内部凭据 RPC %s", forbidden)
			}
		}
		for _, forbidden := range []string{"Kacha", "Kacha Dev"} {
			if _, statErr := os.Stat(filepath.Join(freshAppData, forbidden)); !os.IsNotExist(statErr) {
				t.Fatalf("真实 ./desktop MYGO_GENERATE 不得在 APPDATA 创建应用目录 %s: %v", forbidden, statErr)
			}
		}
		entries, err := os.ReadDir(freshAppData)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			if !strings.EqualFold(e.Name(), "go") {
				t.Fatalf("真实 ./desktop MYGO_GENERATE 在全新 APPDATA 创建了非预期项: %q", e.Name())
			}
		}
	})

	t.Run("same_identity_occupant_rejects_before_app_run_without_touching_update_mark", func(t *testing.T) {
		mutexName := startupadmission.SingleInstanceMutexName(startupadmission.AppIdentifier, startupadmission.AppName)
		occupantGuard, acquired, err := startupadmission.AcquireNamedMutex(mutexName)
		if err != nil {
			t.Fatalf("申请真实同身份占位互斥量失败：%v", err)
		}
		if !acquired {
			t.Skip("宿主机当前已有真实 Kacha 进程占用同身份互斥量，跳过本子测试以免误冲突")
		}
		defer func() { _ = occupantGuard.Release() }()

		work := t.TempDir()
		installDir := filepath.Join(work, "install")
		appData := filepath.Join(work, "appdata")
		localAppData := filepath.Join(work, "localappdata")
		shortTemp := filepath.Join(work, "tmp")
		dataRoot := filepath.Join(work, "data")
		for _, d := range []string{installDir, appData, localAppData, shortTemp, dataRoot} {
			if err := os.MkdirAll(d, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		candExe := filepath.Join(installDir, "Kacha.exe")
		rawExe, err := os.ReadFile(desktopExe)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(candExe, rawExe, 0o755); err != nil {
			t.Fatal(err)
		}
		const expectedMark = "1.6.0\nfrom 1.5.0\n"
		prevDir := filepath.Join(installDir, ".mygo-previous")
		if err := os.MkdirAll(prevDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(prevDir, "update"), []byte(expectedMark), 0o644); err != nil {
			t.Fatal(err)
		}

		statePath := dataroot.StatePath(filepath.Join(appData, startupadmission.AppName))
		if err := dataroot.Remember(statePath, dataRoot, ""); err != nil {
			t.Fatal(err)
		}
		oldTime := time.Now().Add(-time.Hour).Truncate(time.Second)
		if err := os.Chtimes(statePath, oldTime, oldTime); err != nil {
			t.Fatal(err)
		}
		stateBefore, err := os.ReadFile(statePath)
		if err != nil {
			t.Fatal(err)
		}
		stateInfoBefore, err := os.Stat(statePath)
		if err != nil {
			t.Fatal(err)
		}

		cmd := exec.Command(candExe)
		cmd.Dir = installDir
		cmd.Env = buildDesktopBlackBoxEnv(shortTemp, appData, localAppData, map[string]string{
			"MYGO_ENV": "production",
		})
		out, runErr := cmd.CombinedOutput()
		if runErr != nil {
			t.Fatalf("同身份占位存在时真实 ./desktop 应退出码 0，实际 err=%v\n%s", runErr, string(out))
		}

		gotMark, err := os.ReadFile(filepath.Join(prevDir, "update"))
		if err != nil || string(gotMark) != expectedMark {
			t.Fatalf("真实 ./desktop 被同身份拒启时不得改写 .mygo-previous/update（不得写 started）：got=%q want=%q err=%v", string(gotMark), expectedMark, err)
		}
		if _, err := os.Stat(filepath.Join(prevDir, "started.lock")); !os.IsNotExist(err) {
			t.Fatalf("真实 ./desktop 被同身份拒启时不得创建 started.lock: %v", err)
		}
		entries, err := os.ReadDir(installDir)
		if err != nil {
			t.Fatal(err)
		}
		for _, e := range entries {
			if strings.HasPrefix(e.Name(), ".mygo-previous.old-") {
				t.Fatalf("真实 ./desktop 被同身份拒启时不得产生 .mygo-previous.old-*: %s", e.Name())
			}
		}
		stateAfter, err := os.ReadFile(statePath)
		if err != nil {
			t.Fatal(err)
		}
		stateInfoAfter, err := os.Stat(statePath)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(stateAfter, stateBefore) || !stateInfoAfter.ModTime().Equal(stateInfoBefore.ModTime()) {
			t.Fatalf("真实 ./desktop 被同身份拒启时不得改写 shell-state.json")
		}
	})

	t.Run("kacha_dev_shared_root_occupant_rejects_before_app_run_without_touching_update_mark", func(t *testing.T) {
		mutexName := startupadmission.SingleInstanceMutexName(startupadmission.AppIdentifier, startupadmission.AppName)
		probeGuard, free, err := startupadmission.AcquireNamedMutex(mutexName)
		if err != nil {
			t.Fatalf("探测同身份互斥量失败：%v", err)
		}
		if !free {
			t.Skip("宿主机当前已有真实 Kacha 进程运行，跳过本子测试以免误冲突")
		}
		_ = probeGuard.Release()

		work := t.TempDir()
		installDir := filepath.Join(work, "install")
		appData := filepath.Join(work, "appdata")
		localAppData := filepath.Join(work, "localappdata")
		shortTemp := filepath.Join(work, "tmp")
		sharedRoot := filepath.Join(work, "shared-root")
		for _, d := range []string{installDir, appData, localAppData, shortTemp, sharedRoot} {
			if err := os.MkdirAll(d, 0o755); err != nil {
				t.Fatal(err)
			}
		}
		candExe := filepath.Join(installDir, "Kacha.exe")
		rawExe, err := os.ReadFile(desktopExe)
		if err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(candExe, rawExe, 0o755); err != nil {
			t.Fatal(err)
		}
		const expectedMark = "1.6.0\nfrom 1.5.0\n"
		prevDir := filepath.Join(installDir, ".mygo-previous")
		if err := os.MkdirAll(prevDir, 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(filepath.Join(prevDir, "update"), []byte(expectedMark), 0o644); err != nil {
			t.Fatal(err)
		}

		// 模拟 Kacha Dev 正持有同一实际数据根写锁。
		devRootGuard, err := dataroot.AcquireRootGuard(sharedRoot)
		if err != nil {
			t.Fatalf("模拟 Kacha Dev 持有共享根失败：%v", err)
		}
		defer func() { _ = devRootGuard.Release() }()

		statePath := dataroot.StatePath(filepath.Join(appData, startupadmission.AppName))
		if err := dataroot.Remember(statePath, sharedRoot, ""); err != nil {
			t.Fatal(err)
		}
		oldTime := time.Now().Add(-time.Hour).Truncate(time.Second)
		if err := os.Chtimes(statePath, oldTime, oldTime); err != nil {
			t.Fatal(err)
		}
		stateBefore, err := os.ReadFile(statePath)
		if err != nil {
			t.Fatal(err)
		}
		stateInfoBefore, err := os.Stat(statePath)
		if err != nil {
			t.Fatal(err)
		}

		cmd := exec.Command(candExe)
		cmd.Dir = installDir
		cmd.Env = buildDesktopBlackBoxEnv(shortTemp, appData, localAppData, map[string]string{
			"MYGO_ENV": "production",
		})
		out, runErr := cmd.CombinedOutput()
		var ee *exec.ExitError
		if !errors.As(runErr, &ee) || ee.ExitCode() != 6 {
			t.Fatalf("共享根被 Kacha Dev 占用时真实 ./desktop 应退出码 6，实际 err=%v\n%s", runErr, string(out))
		}
		if !strings.Contains(string(out), "数据根不可用或已被其他实例占用") {
			t.Fatalf("真实 ./desktop 共享根拒启日志应说明根被占用，实际：\n%s", string(out))
		}

		gotMark, err := os.ReadFile(filepath.Join(prevDir, "update"))
		if err != nil || string(gotMark) != expectedMark {
			t.Fatalf("真实 ./desktop 共享根拒启时不得改写 .mygo-previous/update：got=%q want=%q err=%v", string(gotMark), expectedMark, err)
		}
		if _, err := os.Stat(filepath.Join(prevDir, "started.lock")); !os.IsNotExist(err) {
			t.Fatalf("真实 ./desktop 共享根拒启时不得创建 started.lock: %v", err)
		}
		if _, err := os.Stat(filepath.Join(appData, startupadmission.AppName, "data")); !os.IsNotExist(err) {
			t.Fatalf("真实 ./desktop 共享根拒启时不得创建默认数据根目录: %v", err)
		}
		stateAfter, err := os.ReadFile(statePath)
		if err != nil {
			t.Fatal(err)
		}
		stateInfoAfter, err := os.Stat(statePath)
		if err != nil {
			t.Fatal(err)
		}
		if !bytes.Equal(stateAfter, stateBefore) || !stateInfoAfter.ModTime().Equal(stateInfoBefore.ModTime()) {
			t.Fatalf("真实 ./desktop 共享根拒启时不得改写 shell-state.json")
		}
	})
}

func buildDesktopBlackBoxEnv(tempDir, appData, localAppData string, extra map[string]string) []string {
	overrides := map[string]string{
		"TEMP":          tempDir,
		"TMP":           tempDir,
		"TMPDIR":        tempDir,
		"APPDATA":       appData,
		"LOCALAPPDATA":  localAppData,
		"MYGO_GENERATE": "",
		"MYGO_ENV":      "",
		"MYGO_DEV":      "",
	}
	for k, v := range extra {
		overrides[k] = v
	}
	var env []string
	for _, entry := range os.Environ() {
		key, _, ok := strings.Cut(entry, "=")
		if !ok {
			continue
		}
		skip := false
		for ovKey := range overrides {
			if strings.EqualFold(key, ovKey) {
				skip = true
				break
			}
		}
		if !skip {
			env = append(env, entry)
		}
	}
	for k, v := range overrides {
		if v == "" && (k == "MYGO_GENERATE" || k == "MYGO_ENV" || k == "MYGO_DEV") {
			continue
		}
		env = append(env, k+"="+v)
	}
	return env
}
