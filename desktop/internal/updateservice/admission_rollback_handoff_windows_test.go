//go:build windows

package updateservice

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"testing"
	"time"

	"golang.org/x/sys/windows"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/startupadmission"
)

// frameworkRestoreLog 是 MyGo v1.0.0-beta.15 checkUpdatedStart 真正执行恢复时输出的日志片段（updater_rollback.go）。
const frameworkRestoreLog = "did not start well after its update: putting the previous version back"

// TestRealMyGoUpdaterExternalLockReleaseCannotSpawnRestoreWithFormalLocks 可控证明：
// 候选以 started=false 进入持正式锁分支并在外部根锁等待期间，回滚标记被改为 started=true（外部占用随后释放），
// 候选在拿齐正式锁后复核到变化必须保持门退出而不进入 App.Run，绝不在持有正式锁时拉起恢复版。
func TestRealMyGoUpdaterExternalLockReleaseCannotSpawnRestoreWithFormalLocks(t *testing.T) {
	ensureRealProbeBuilt(t)
	httpClient := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil}}

	for _, tc := range []struct {
		name     string
		longTemp bool
	}{
		{name: "short_temp", longTemp: false},
		{name: "long_temp_no_8dot3", longTemp: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			work := t.TempDir()
			installDir := filepath.Join(work, "install")
			userData := filepath.Join(work, "userdata")
			dataRoot := filepath.Join(work, "data")
			for _, d := range []string{installDir, userData, dataRoot} {
				if err := os.MkdirAll(d, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			candExe := filepath.Join(installDir, "Kacha.exe")
			if err := copyFileBytes(realProbeV2Exe, candExe); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, "app.txt"), []byte("installed-1.6.0"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, ".mygo-files"), []byte("Kacha.exe\napp.txt\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			seedPreviousBackupFixture(t, installDir, "1.5.0", "1.6.0", mustReadFile(t, realProbeExe), false)

			suffix := fmt.Sprint(time.Now().UnixNano())
			appName := "KachaLockFlip-" + suffix
			identifier := "app.kacha.probe.lockflip." + suffix
			urlFile := filepath.Join(work, "candidate-url.json")

			baseEnv := probeBaseEnv(work, tc.longTemp,
				"PROBE_APP_RUN=1",
				"PROBE_CREATE_WINDOW=1",
				"PROBE_APP_NAME="+appName,
				"PROBE_IDENTIFIER="+identifier,
				"PROBE_USERDATA="+userData,
				"PROBE_DATA_ROOT="+dataRoot,
				"PROBE_BASE_URL=http://127.0.0.1:1",
				"PROBE_PUBKEY="+realProbePubB64,
				"PROBE_URL_FILE="+urlFile,
				"PROBE_LEGACY_BEHAVIOR_VERSIONS=1.5.0",
			)

			// 1. 外部占用数据根锁：候选应卡在正式根锁获取等待中。
			rootHolder, err := dataroot.AcquireRootGuard(dataRoot)
			if err != nil {
				t.Fatalf("外部根锁占用失败：%v", err)
			}
			holderReleased := false
			t.Cleanup(func() {
				if !holderReleased {
					_ = rootHolder.Release()
				}
			})

			candLc := startLifecycleCmd(t, candExe, installDir, baseEnv)
			// 精确握手：等待候选已持有同身份单实例互斥量，确认其已进入分支 A 的根锁重试循环且被外部根锁拦住。
			instMutexUTF16, err := windows.UTF16PtrFromString(startupadmission.SingleInstanceMutexName(identifier, appName))
			if err != nil {
				t.Fatal(err)
			}
			waitForProbe(t, 15*time.Second, "候选已持有正式单实例锁并停在根锁等待中", func() bool {
				h, oErr := windows.OpenMutex(windows.SYNCHRONIZE, false, instMutexUTF16)
				if oErr != nil {
					return false
				}
				_ = windows.CloseHandle(h)
				return true
			})
			if candLc.exitedNow() {
				t.Fatalf("外部根锁仍持有时候选不应提前退出：%v stderr=%s", candLc.waitErr, candLc.stderrText())
			}
			if got := readInstallFile(t, installDir, ".mygo-previous/update"); strings.Contains(got, "started") {
				t.Fatalf("外部干预前标记不应包含 started：%q", got)
			}
			if _, err := os.Stat(filepath.Join(installDir, ".mygo-previous", "started.lock")); !os.IsNotExist(err) {
				t.Fatalf("候选在正式根锁等待阶段不得创建或打开 started.lock：err=%v", err)
			}

			// 2. 模拟外部状态改变（前任首启已写 started 后退出）→ 随后释放外部占用的根锁。
			if err := os.WriteFile(filepath.Join(installDir, ".mygo-previous", "update"), []byte("1.6.0\nfrom 1.5.0\nstarted\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := rootHolder.Release(); err != nil {
				t.Fatal(err)
			}
			holderReleased = true

			// 3. 候选拿到正式锁后复核发现状态已变为待回滚：不得进入 App.Run 触发恢复或拉起恢复版。
			if err := candLc.wait(20 * time.Second); err != nil {
				t.Fatalf("等待候选退出超时：%v stderr=%s", err, candLc.stderrText())
			}
			if strings.Contains(candLc.stderrText(), frameworkRestoreLog) {
				t.Fatalf("候选拿齐正式锁后不得进入框架恢复路径：stderr=%s", candLc.stderrText())
			}
			if _, err := os.Stat(urlFile); !os.IsNotExist(err) {
				t.Fatalf("候选未通过首窗准入不应发布控制口：err=%v", err)
			}
			if _, err := os.Stat(filepath.Join(installDir, ".mygo-previous", "app.txt")); err != nil {
				t.Fatalf("候选不得移走 .mygo-previous 恢复目录：%v", err)
			}
			if got := readInstallFile(t, installDir, "app.txt"); got != "installed-1.6.0" {
				t.Fatalf("候选持正式锁期间不得回滚安装文件：app.txt=%q", got)
			}

			// 4. 候选已完整退出并释放全部锁后，下一次启动由无正式锁分支交框架恢复并拉起历史 1.5.0。
			_ = os.Remove(urlFile)
			nextLc := startLifecycleCmd(t, candExe, installDir, baseEnv)
			if err := nextLc.wait(30 * time.Second); err != nil || nextLc.waitErr != nil {
				t.Fatalf("后续启动触发框架恢复应退出 0：err=%v waitErr=%v stderr=%s", err, nextLc.waitErr, nextLc.stderrText())
			}
			if !strings.Contains(nextLc.stderrText(), frameworkRestoreLog) {
				t.Fatalf("恢复动作应由后续零正式锁启动执行，实际 stderr=%s", nextLc.stderrText())
			}
			waitForProbe(t, 30*time.Second, "恢复出的历史 1.5.0 进程零锁冲突就绪", func() bool {
				_, err := os.Stat(urlFile)
				return err == nil
			})
			restoredInfo := readProbeURLJSON(t, urlFile)
			restoredProc := trackDetachedProcess(t, restoredInfo.PID, candExe)

			if restoredInfo.Version != "1.5.0" {
				t.Fatalf("恢复进程版本应为 1.5.0：%+v", restoredInfo)
			}
			if got := readInstallFile(t, installDir, "app.txt"); got != "installed-1.5.0" {
				t.Fatalf("恢复后磁盘文件应为 1.5.0：%q", got)
			}
			restoredClient := &probeInstance{t: t, baseURL: restoredInfo.URL, client: httpClient, stderr: &lockedStringBuffer{}}
			snap := restoredClient.status(t)
			if snap.Current != "1.5.0" || !strings.Contains(snap.Error, "已自动恢复") {
				t.Fatalf("恢复进程状态异常：%+v", snap)
			}
			restoredClient.postRaw("/shutdown", nil)
			code, ok := restoredProc.waitExit(15 * time.Second)
			if !ok || code != 0 {
				t.Fatalf("恢复进程应零锁冲突退出 0（91/92/93 为直拿锁冲突），实际 exited=%v code=%d", ok, code)
			}
			restoredProc.disarm()
		})
	}
}

// TestRealMyGoUpdaterNamedMutexRejectHoldsGateUntilProcessExit 验证 Minor：
// 候选 RequestSingleInstanceLock 已成功（原生锁与 socket 监听已开启），随后被外部 named mutex 拒启时，
// 启动门必须持有至进程 OS 退出，不得在进程仍存活、监听仍在 ACK 时提前释放门。
func TestRealMyGoUpdaterNamedMutexRejectHoldsGateUntilProcessExit(t *testing.T) {
	ensureRealProbeBuilt(t)

	for _, tc := range []struct {
		name     string
		longTemp bool
	}{
		{name: "short_temp", longTemp: false},
		{name: "long_temp_no_8dot3", longTemp: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			work := t.TempDir()
			installDir := filepath.Join(work, "install")
			if err := os.MkdirAll(installDir, 0o755); err != nil {
				t.Fatal(err)
			}
			candExe := filepath.Join(installDir, "Kacha.exe")
			if err := copyFileBytes(realProbeExe, candExe); err != nil {
				t.Fatal(err)
			}

			suffix := fmt.Sprint(time.Now().UnixNano())
			appName := "KachaGateHoldExit-" + suffix
			identifier := "app.kacha.probe.ghe." + suffix
			mutexName := startupadmission.SingleInstanceMutexName(identifier, appName)

			// 外部持有者只拿 named mutex（不开 MyGo socket），迫使候选在拿原生锁与监听后被 named mutex 拒绝。
			nameUTF16, err := windows.UTF16PtrFromString(mutexName)
			if err != nil {
				t.Fatal(err)
			}
			hMutex, err := windows.CreateMutex(nil, false, nameUTF16)
			if err != nil {
				t.Fatal(err)
			}
			defer windows.CloseHandle(hMutex)

			// 直接以 Windows 内核互斥体状态判定候选是主动 ReleaseMutex（WAIT_OBJECT_0）还是持有到进程退出被 OS 遗弃（WAIT_ABANDONED）。
			sum := sha256.Sum256([]byte(identifier + "\n" + appName))
			gateMutexName := `Local\kacha-startup-gate-` + hex.EncodeToString(sum[:8])
			gNameUTF16, nameErr := windows.UTF16PtrFromString(gateMutexName)
			if nameErr != nil {
				t.Fatal(nameErr)
			}
			hGate, createErr := windows.CreateMutex(nil, false, gNameUTF16)
			if createErr != nil {
				t.Fatal(createErr)
			}
			// 测试全程持有 hGate 句柄，确保候选退出后内核对象仍存在可供 WaitForSingleObject 观察遗弃状态。
			defer windows.CloseHandle(hGate)

			env := probeBaseEnv(work, tc.longTemp,
				"PROBE_APP_RUN=1",
				"PROBE_APP_NAME="+appName,
				"PROBE_IDENTIFIER="+identifier,
				"PROBE_USERDATA="+filepath.Join(work, "ud"),
				"PROBE_DATA_ROOT="+filepath.Join(work, "data"),
			)
			lc := startLifecycleCmd(t, candExe, installDir, env)
			if err := lc.wait(15 * time.Second); err != nil || lc.waitErr != nil {
				t.Fatalf("被拒候选应退出 0：err=%v waitErr=%v stderr=%s", err, lc.waitErr, lc.stderrText())
			}

			waitRes, waitErr := windows.WaitForSingleObject(hGate, 5000)
			if waitErr != nil {
				t.Fatalf("等待启动门互斥量失败：%v", waitErr)
			}
			if waitRes == uint32(windows.WAIT_OBJECT_0) {
				_ = windows.ReleaseMutex(hGate)
				t.Fatalf("被拒候选在退出前主动 ReleaseMutex 释放了启动门（得到 WAIT_OBJECT_0），应在原生监听开启时持门至 OS 退出（WAIT_ABANDONED）")
			}
			if waitRes != uint32(windows.WAIT_ABANDONED) {
				t.Fatalf("等待启动门返回异常状态 0x%x", waitRes)
			}
			// 本线程取得的是被遗弃互斥体的所有权，正常释放测试自己的所有权。
			_ = windows.ReleaseMutex(hGate)
		})
	}
}
