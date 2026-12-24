//go:build windows

package updateservice

import (
	"encoding/json"
	"errors"
	"fmt"
	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/startupadmission"
	"github.com/qinyuanj/kacha/desktop/internal/startupgate"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"
	"time"
)

// TestRealMyGoUpdaterFirstStartCrashRollsBackWithoutLockConflict 端到端实证 AC7 真实多进程回滚交接：
// 新版探针（含完整 mygo.App.Run() + WhenReady 拿 MyGo 单实例锁、Windows named mutex、数据根写锁）
// 在首窗显示前硬崩溃 -> 再次启动进入 judgeUpdatedStart() 时零锁持有，自动恢复旧版 1.5.0、拉起恢复进程并 os.Exit(0)
// -> 恢复出的旧版 1.5.0 进程无锁冲突拿到全部三把锁，消费 RolledBack()、异步落盘脱敏诊断日志、跳过坏版并放行更高修复版。
func TestRealMyGoUpdaterFirstStartCrashRollsBackWithoutLockConflict(t *testing.T) {
	ensureRealProbeBuilt(t)
	v2ExeBytes, err := os.ReadFile(realProbeV2Exe)
	if err != nil {
		t.Fatalf("读取新版探针二进制失败：%v", err)
	}
	archiveV2 := makeTarGz(t, map[string][]byte{
		"Kacha.exe": v2ExeBytes,
		"app.txt":   []byte("installed-1.6.0-crashing"),
	})
	sigV2 := signWithRealProbeKey(t, archiveV2, "1.6.0")

	for _, tc := range []struct {
		name     string
		longTemp bool
	}{
		{name: "short_temp", longTemp: false},
		{name: "long_temp_no_8dot3", longTemp: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fx := newGiteaFixture(t, "1.6.0", archiveV2, sigV2)
			work := t.TempDir()
			installDir := filepath.Join(work, "install")
			dataRoot := filepath.Join(work, "data")
			userData := filepath.Join(work, "userdata")
			for _, d := range []string{installDir, dataRoot, userData} {
				if err := os.MkdirAll(d, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			installExe := filepath.Join(installDir, "Kacha.exe")
			if err := copyFileBytes(realProbeExe, installExe); err != nil {
				t.Fatalf("布置旧版 Kacha.exe 失败：%v", err)
			}
			if err := os.WriteFile(filepath.Join(installDir, "app.txt"), []byte("installed-1.5.0"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, ".mygo-files"), []byte("Kacha.exe\napp.txt\n"), 0o644); err != nil {
				t.Fatal(err)
			}

			urlFile := filepath.Join(work, "probe-url.json")
			crashMarker := filepath.Join(work, "crash-marker.json")
			uniqueID := fmt.Sprintf("kacha-rb-%s-%d", tc.name, time.Now().UnixNano())
			appName := "KachaProbe-" + uniqueID
			identifier := "app.kacha.probe." + uniqueID

			baseEnv := filterEnv(os.Environ(), "MYGO_ENV", "MYGO_DEV", "MYGO_GENERATE", "TEMP", "TMP", "TMPDIR")
			baseEnv = append(baseEnv,
				"MYGO_ENV=production",
				"PROBE_APP_RUN=1",
				"PROBE_APP_NAME="+appName,
				"PROBE_IDENTIFIER="+identifier,
				"PROBE_USERDATA="+userData,
				"PROBE_DATA_ROOT="+dataRoot,
				"PROBE_BASE_URL="+fx.base(),
				"PROBE_PUBKEY="+realProbePubB64,
				"PROBE_URL_FILE="+urlFile,
				"PROBE_CRASH_ON_VERSION=1.6.0",
				"PROBE_CRASH_MARKER="+crashMarker,
			)
			if tc.longTemp {
				segs := []string{work, "longtmp123"}
				for _, s := range []string{"a1111111", "b2222222", "c3333333", "d4444444", "e5555555", "f6666666", "g7777777", "h8888888", "i9999999", "j0000000", "k1111111", "l2222222"} {
					segs = append(segs, s)
				}
				lt := filepath.Join(segs...)
				if err := os.MkdirAll(lt, 0o755); err != nil {
					t.Fatal(err)
				}
				baseEnv = append(baseEnv, "TEMP="+lt, "TMP="+lt, "TMPDIR="+lt)
			} else {
				shortTmp := filepath.Join(work, "tmp")
				if err := os.MkdirAll(shortTmp, 0o755); err != nil {
					t.Fatal(err)
				}
				baseEnv = append(baseEnv, "TEMP="+shortTmp, "TMP="+shortTmp, "TMPDIR="+shortTmp)
			}

			httpClient := &http.Client{Timeout: 30 * time.Second, Transport: &http.Transport{Proxy: nil}}
			type probeURLInfo struct {
				URL     string `json:"url"`
				Version string `json:"version"`
				PID     int    `json:"pid"`
			}
			readURLFile := func() (probeURLInfo, bool) {
				b, err := os.ReadFile(urlFile)
				if err != nil {
					return probeURLInfo{}, false
				}
				var info probeURLInfo
				if err := json.Unmarshal(b, &info); err != nil || info.URL == "" {
					return probeURLInfo{}, false
				}
				return info, true
			}

			// 阶段 1：启动旧版 1.5.0（App.Run + WhenReady 拿三把锁），预下载并安装真实 1.6.0 崩溃探针。
			cmdV1 := exec.Command(installExe)
			cmdV1.Dir = installDir
			cmdV1.Env = baseEnv
			stderrV1 := &lockedStringBuffer{}
			cmdV1.Stderr = stderrV1
			if err := cmdV1.Start(); err != nil {
				t.Fatalf("启动旧版 1.5.0 失败：%v", err)
			}
			var v1WaitErr error
			v1Exited := make(chan struct{})
			go func() {
				v1WaitErr = cmdV1.Wait()
				close(v1Exited)
			}()
			t.Cleanup(func() {
				select {
				case <-v1Exited:
				default:
					_ = cmdV1.Process.Kill()
					select {
					case <-v1Exited:
					case <-time.After(5 * time.Second):
					}
				}
			})

			var v1Info probeURLInfo
			waitForProbe(t, 20*time.Second, "旧版 1.5.0 启动并发布控制端口", func() bool {
				var ok bool
				v1Info, ok = readURLFile()
				return ok
			})
			if v1Info.Version != "1.5.0" {
				t.Fatalf("阶段 1 版本 = %q, want 1.5.0 (stderr=%s)", v1Info.Version, stderrV1.String())
			}
			v1Client := &probeInstance{t: t, baseURL: v1Info.URL, client: httpClient, installDir: installDir, dataRoot: dataRoot, userData: userData, stderr: stderrV1}
			v1Client.check(t)
			if snap := v1Client.waitReadyOrError(t); snap.Phase != PhaseReady || snap.Version != "1.6.0" {
				t.Fatalf("旧版 1.5.0 预下载 1.6.0 失败：%+v stderr=%s", snap, stderrV1.String())
			}
			if ok, errText := v1Client.install(t); !ok {
				t.Fatalf("安装 1.6.0 失败：%s stderr=%s", errText, stderrV1.String())
			}
			if got := readInstallFile(t, installDir, "app.txt"); got != "installed-1.6.0-crashing" {
				t.Fatalf("安装后 app.txt 未切到 1.6.0：%q", got)
			}
			if got := readInstallFile(t, installDir, ".mygo-previous/app.txt"); got != "installed-1.5.0" {
				t.Fatalf("安装后未保留 1.5.0 备份：%q", got)
			}
			v1Client.postRaw("/shutdown", nil)
			select {
			case <-v1Exited:
				if v1WaitErr != nil {
					t.Fatalf("旧版 1.5.0 退出异常：%v stderr=%s", v1WaitErr, stderrV1.String())
				}
			case <-time.After(15 * time.Second):
				t.Fatalf("等待旧版 1.5.0 退出超时，stderr=%s", stderrV1.String())
			}

			// 阶段 2：启动已替换的新版 1.6.0 -> judgeUpdatedStart 标记 started -> WhenReady 首窗前硬崩溃(exit 42)。
			_ = os.Remove(urlFile)
			_ = os.Remove(crashMarker)
			cmdCrash := exec.Command(installExe)
			cmdCrash.Dir = installDir
			cmdCrash.Env = baseEnv
			stderrCrash := &lockedStringBuffer{}
			cmdCrash.Stderr = stderrCrash
			crashErr := cmdCrash.Run()
			var exitErr *exec.ExitError
			if !errors.As(crashErr, &exitErr) || exitErr.ExitCode() != 42 {
				t.Fatalf("新版 1.6.0 首启应以模拟崩溃退出码 42 结束，实际 err=%v stderr=%s", crashErr, stderrCrash.String())
			}
			if _, err := os.Stat(crashMarker); err != nil {
				t.Fatalf("新版 1.6.0 未按预期进入 WhenReady 崩溃点：%v stderr=%s", err, stderrCrash.String())
			}
			markBeforeRestore := readInstallFile(t, installDir, ".mygo-previous/update")
			if !strings.Contains(markBeforeRestore, "1.6.0") || !strings.Contains(markBeforeRestore, "started") {
				t.Fatalf("首启崩溃后 .mygo-previous/mark 应记录 started，实际：%q", markBeforeRestore)
			}

			// 阶段 3：崩后再次启动 Kacha.exe（仍是坏版 1.6.0）-> 启动准入分流到待回滚分支 ->
			// 零正式锁交接给框架 judgeUpdatedStart() 恢复 1.5.0、拉起恢复进程并 os.Exit(0)。
			_ = os.Remove(urlFile)
			var restoredInfo probeURLInfo
			var restoredProc *trackedDetachedProcess

			cmdRecover := exec.Command(installExe)
			cmdRecover.Dir = installDir
			cmdRecover.Env = baseEnv
			stderrRecover := &lockedStringBuffer{}
			cmdRecover.Stderr = stderrRecover
			if err := cmdRecover.Run(); err != nil {
				t.Fatalf("坏版二次启动触发回滚应返回退出码 0，实际 err=%v stderr=%s", err, stderrRecover.String())
			}

			// 恢复出的旧版 1.5.0 进程必须零锁冲突通过 RequestSingleInstanceLock + named mutex + AcquireRootGuard 并发布控制口。
			// 首次发现恢复孙进程 PID 当下立即固定进程句柄，全程通过该固定句柄 Wait/清理。
			waitForProbe(t, 20*time.Second, "恢复出来的旧版 1.5.0 进程无锁冲突就绪", func() bool {
				info, ok := readURLFile()
				if !ok || info.PID <= 0 {
					return false
				}
				restoredInfo = info
				restoredProc = trackDetachedProcess(t, info.PID, installExe)
				return true
			})
			if restoredInfo.Version != "1.5.0" {
				t.Fatalf("恢复进程版本 = %q, want 1.5.0 (stderrRecover=%s)", restoredInfo.Version, stderrRecover.String())
			}
			if got := readInstallFile(t, installDir, "app.txt"); got != "installed-1.5.0" {
				t.Fatalf("恢复后安装目录 app.txt = %q, want installed-1.5.0", got)
			}
			if _, err := os.Stat(filepath.Join(installDir, ".mygo-previous")); !os.IsNotExist(err) {
				t.Fatalf("恢复完成后 .mygo-previous 应已移除：%v", err)
			}

			// 确认框架 mygo-rolled-back 已被消费改写为 "<ver>\ntold"。
			markerBytes, err := os.ReadFile(filepath.Join(userData, "mygo-rolled-back"))
			if err != nil || strings.TrimSpace(string(markerBytes)) != "1.6.0\ntold" {
				t.Fatalf("恢复进程未消费 mygo-rolled-back 标记：%q err=%v", string(markerBytes), err)
			}

			restoredClient := &probeInstance{t: t, baseURL: restoredInfo.URL, client: httpClient, installDir: installDir, dataRoot: dataRoot, userData: userData, stderr: stderrRecover}
			snap := restoredClient.status(t)
			if snap.Phase != PhaseError || !strings.Contains(snap.Error, "已自动恢复") || !strings.Contains(snap.Error, "1.6.0") || snap.PageURL == "" {
				t.Fatalf("恢复进程 Status 未立即提示回滚或缺少手动下载页：%+v", snap)
			}

			// 异步脱敏诊断日志落盘且不含用户主目录路径。
			var logData []byte
			waitForProbe(t, 5*time.Second, "恢复进程异步写入脱敏诊断日志", func() bool {
				var readErr error
				logData, readErr = os.ReadFile(filepath.Join(dataRoot, "diagnostics.log.jsonl"))
				return readErr == nil && strings.Contains(string(logData), "1.6.0") && strings.Contains(string(logData), "update_rollback")
			})
			home, _ := os.UserHomeDir()
			if home != "" && strings.Contains(string(logData), home) {
				t.Fatalf("诊断日志包含用户主目录路径：%s", string(logData))
			}

			// 服务器仍挂坏版 1.6.0：不得再下载、不得进入 ready、不得安装。
			_, hitsBefore := fx.counts()
			restoredClient.check(t)
			waitForProbe(t, 10*time.Second, "恢复进程检查坏版结束", func() bool {
				s := restoredClient.status(t)
				return s.Phase != PhaseChecking && s.Phase != PhaseDownloading
			})
			_, hitsAfter := fx.counts()
			if hitsAfter != hitsBefore {
				t.Fatalf("坏版 1.6.0 不得重新下载，archiveHits 增加 %d", hitsAfter-hitsBefore)
			}
			if s := restoredClient.status(t); s.Phase == PhaseReady || s.Installable {
				t.Fatalf("坏版 1.6.0 不得进入可安装状态：%+v", s)
			}
			if ok, _ := restoredClient.install(t); ok {
				t.Fatal("坏版 1.6.0 Install 不得成功")
			}

			// 发布更高修复版 1.7.0：恢复进程正常下载到 ready。
			archiveFixed := makeTarGz(t, map[string][]byte{"app.txt": []byte("fixed-1.7.0")})
			fx.mu.Lock()
			fx.version = "1.7.0"
			fx.archiveBody = archiveFixed
			fx.size = int64(len(archiveFixed))
			fx.sig2 = signWithRealProbeKey(t, archiveFixed, "1.7.0")
			fx.mu.Unlock()
			restoredClient.check(t)
			s2 := restoredClient.waitReadyOrError(t)
			if s2.Phase != PhaseReady || s2.Version != "1.7.0" || !s2.Installable {
				t.Fatalf("更高修复版 1.7.0 应正常进入 ready：%+v", s2)
			}

			// 干净关闭恢复进程并确认锁已释放（同一数据根可再次拿到写锁）。
			restoredClient.postRaw("/shutdown", nil)
			code, ok := restoredProc.waitExit(15 * time.Second)
			if !ok || code != 0 {
				t.Fatalf("恢复进程未能正常退出 0：exited=%v code=%d", ok, code)
			}
			restoredProc.disarm()
			waitForProbe(t, 10*time.Second, "恢复进程退出并释放数据根写锁", func() bool {
				g, err := dataroot.AcquireRootGuard(dataRoot)
				if err != nil {
					return false
				}
				_ = g.Release()
				return true
			})
		})
	}
}

// TestRealMyGoUpdaterLegacyRestoredBinaryWithoutStartupGateHandoff 验证崩后恢复不认识 startupgate 的历史旧版：
// .mygo-previous 中放置无 startupgate、在 App.Run() 前无重试直拿原生锁 + 两把 named mutex 的 1.5.0 历史二进制模式，
// 覆盖单崩恢复与两坏版同时争门恢复：坏版退出 0、失效排队坏版命中 RunningImageCurrent 拦截退出 0、
// 历史恢复版零锁冲突就绪并消费 mygo-rolled-back，最后正常退出 0。
func TestRealMyGoUpdaterLegacyRestoredBinaryWithoutStartupGateHandoff(t *testing.T) {
	ensureRealProbeBuilt(t)
	httpClient := &http.Client{Timeout: 10 * time.Second, Transport: &http.Transport{Proxy: nil}}

	for _, scenario := range []string{"single_crash", "two_bad_queued"} {
		for _, tempMode := range []struct {
			name     string
			longTemp bool
		}{
			{name: "short_temp", longTemp: false},
			{name: "long_temp_no_8dot3", longTemp: true},
		} {
			t.Run(scenario+"/"+tempMode.name, func(t *testing.T) {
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
				if err := os.WriteFile(filepath.Join(installDir, "app.txt"), []byte("installed-1.6.0-bad"), 0o644); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(filepath.Join(installDir, ".mygo-files"), []byte("Kacha.exe\napp.txt\n"), 0o644); err != nil {
					t.Fatal(err)
				}
				seedPreviousBackupFixture(t, installDir, "1.5.0", "1.6.0", mustReadFile(t, realProbeExe), true)

				suffix := fmt.Sprint(time.Now().UnixNano())
				appName := "KachaLegacyRestore-" + suffix
				identifier := "app.kacha.probe.legacy." + suffix
				urlFile := filepath.Join(work, "active-url.json")
				shownFile := filepath.Join(work, "window-shown.json")

				extraBase := []string{
					"PROBE_APP_RUN=1",
					"PROBE_CREATE_WINDOW=1",
					"PROBE_APP_NAME=" + appName,
					"PROBE_IDENTIFIER=" + identifier,
					"PROBE_USERDATA=" + userData,
					"PROBE_DATA_ROOT=" + dataRoot,
					"PROBE_BASE_URL=http://127.0.0.1:1",
					"PROBE_PUBKEY=" + realProbePubB64,
					"PROBE_URL_FILE=" + urlFile,
					"PROBE_WINDOW_SHOWN_FILE=" + shownFile,
					// 只有恢复后真正运行在 1.5.0 的二进制才走无 startupgate、无重试的历史旧版生命周期。
					"PROBE_LEGACY_BEHAVIOR_VERSIONS=1.5.0",
				}

				var badPIDs []int
				if scenario == "single_crash" {
					lc := startLifecycleCmd(t, candExe, installDir, probeBaseEnv(work, tempMode.longTemp, extraBase...))
					if err := lc.wait(30 * time.Second); err != nil || lc.waitErr != nil {
						t.Fatalf("触发恢复的坏版进程应退出 0：err=%v waitErr=%v stderr=%s", err, lc.waitErr, lc.stderrText())
					}
					badPIDs = append(badPIDs, lc.cmd.Process.Pid)
				} else {
					holdGate, err := startupgate.Acquire(identifier, appName)
					if err != nil {
						t.Fatal(err)
					}
					defer holdGate.Release()

					p1Before := filepath.Join(work, "p1-before-gate")
					p2Before := filepath.Join(work, "p2-before-gate")
					p1Env := append(probeBaseEnv(work, tempMode.longTemp, extraBase...), "PROBE_BEFORE_GATE_FILE="+p1Before)
					p2Env := append(probeBaseEnv(work, tempMode.longTemp, extraBase...), "PROBE_BEFORE_GATE_FILE="+p2Before)
					p1 := startLifecycleCmd(t, candExe, installDir, p1Env)
					p2 := startLifecycleCmd(t, candExe, installDir, p2Env)
					waitForProbe(t, 15*time.Second, "两个坏版 1.6.0 均已抵达启动门前", func() bool {
						_, e1 := os.Stat(p1Before)
						_, e2 := os.Stat(p2Before)
						return e1 == nil && e2 == nil
					})
					time.Sleep(150 * time.Millisecond)
					holdGate.Release()

					for _, item := range []*lifecycleCmd{p1, p2} {
						if err := item.wait(30 * time.Second); err != nil || item.waitErr != nil {
							t.Fatalf("争门坏版应退出 0：err=%v waitErr=%v stderr=%s", err, item.waitErr, item.stderrText())
						}
						badPIDs = append(badPIDs, item.cmd.Process.Pid)
					}
					staleHits := 0
					for _, s := range []string{p1.stderrText(), p2.stderrText()} {
						if strings.Contains(s, "当前运行映像已被替换") {
							staleHits++
						}
					}
					if staleHits != 1 {
						t.Fatalf("两坏版争门应恰好有 1 个失效排队进程命中 RunningImageCurrent 拦截，实际命中 %d", staleHits)
					}
				}

				waitForProbe(t, 30*time.Second, "历史恢复版 1.5.0 零锁冲突就绪并展示首窗", func() bool {
					_, e1 := os.Stat(urlFile)
					_, e2 := os.Stat(shownFile)
					return e1 == nil && e2 == nil
				})
				restored := readProbeURLJSON(t, urlFile)
				// 发现恢复孙进程 PID 当下固定内核进程句柄，正常 Wait 后停用清理。
				restoredProc := trackDetachedProcess(t, restored.PID, candExe)

				for _, bp := range badPIDs {
					if restored.PID == bp {
						t.Fatalf("恢复版 PID 不应是坏版进程 PID=%d（restored=%+v）", bp, restored)
					}
				}
				if restored.Version != "1.5.0" {
					t.Fatalf("恢复进程版本应为 1.5.0，实际=%+v", restored)
				}
				if got := readInstallFile(t, installDir, "app.txt"); got != "installed-1.5.0" {
					t.Fatalf("磁盘文件应恢复为 1.5.0，实际 app.txt=%q", got)
				}
				restoredClient := &probeInstance{t: t, baseURL: restored.URL, client: httpClient, stderr: &lockedStringBuffer{}}
				snap := restoredClient.status(t)
				if snap.Current != "1.5.0" || !strings.Contains(snap.Error, "已自动恢复") || !strings.Contains(snap.Error, "1.6.0") {
					t.Fatalf("历史恢复版应消费 RolledBack 并提示自动恢复：%+v", snap)
				}
				markerBytes, mErr := os.ReadFile(filepath.Join(userData, "mygo-rolled-back"))
				if mErr != nil || strings.TrimSpace(string(markerBytes)) != "1.6.0\ntold" {
					t.Fatalf("mygo-rolled-back 应更新为 told，实际=%q err=%v", string(markerBytes), mErr)
				}

				restoredClient.postRaw("/shutdown", nil)
				code, ok := restoredProc.waitExit(15 * time.Second)
				if !ok || code != 0 {
					t.Fatalf("历史恢复版应零锁冲突正常退出 0（退出 91/92/93 代表历史直拿锁冲突），实际 exited=%v code=%d", ok, code)
				}
				restoredProc.disarm()
			})
		}
	}
}

// TestRealMyGoUpdaterPendingRollbackBlockedWhenDevOccupiesSharedRoot 验证待回滚态遇到 Kacha Dev 占共享根时的拒启保护：
// 待回滚（started=true）分支不做正式锁持有，但在非持有探测阶段发现目标根 mutex 被 Kacha Dev 占用时，
// 立即释放启动门并拒启退出，不把历史旧版放进共享根；Kacha Dev 退出后同候选可正常恢复。
func TestRealMyGoUpdaterPendingRollbackBlockedWhenDevOccupiesSharedRoot(t *testing.T) {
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
			userData := filepath.Join(work, "prod-userdata")
			devUserData := filepath.Join(work, "dev-userdata")
			sharedRoot := filepath.Join(work, "shared-root")
			devInstall := filepath.Join(work, "dev-install")
			for _, d := range []string{installDir, userData, devUserData, sharedRoot, devInstall} {
				if err := os.MkdirAll(d, 0o755); err != nil {
					t.Fatal(err)
				}
			}
			candExe := filepath.Join(installDir, "Kacha.exe")
			if err := copyFileBytes(realProbeV2Exe, candExe); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, "app.txt"), []byte("installed-1.6.0-bad"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, ".mygo-files"), []byte("Kacha.exe\napp.txt\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			seedPreviousBackupFixture(t, installDir, "1.5.0", "1.6.0", mustReadFile(t, realProbeExe), true)
			if err := os.WriteFile(filepath.Join(sharedRoot, "sentinel.txt"), []byte("dev-root"), 0o644); err != nil {
				t.Fatal(err)
			}

			devExe := filepath.Join(devInstall, "Kacha.exe")
			if err := copyFileBytes(realProbeExe, devExe); err != nil {
				t.Fatal(err)
			}
			suffix := fmt.Sprint(time.Now().UnixNano())
			appName := "KachaPRBlocked-" + suffix
			identifier := "app.kacha.probe.prb." + suffix
			devAppName := startupadmission.DevAppName + "-" + suffix
			devAppID := startupadmission.DevAppIdentifier + "." + suffix

			devURL := filepath.Join(work, "dev-url.json")
			devEnv := probeBaseEnv(work, tc.longTemp,
				"PROBE_APP_RUN=1",
				"PROBE_APP_NAME="+devAppName,
				"PROBE_IDENTIFIER="+devAppID,
				"PROBE_USERDATA="+devUserData,
				"PROBE_DATA_ROOT="+sharedRoot,
				"PROBE_BASE_URL=http://127.0.0.1:1",
				"PROBE_PUBKEY="+realProbePubB64,
				"PROBE_URL_FILE="+devURL,
			)
			devLc := startLifecycleCmd(t, devExe, devInstall, devEnv)
			waitForProbe(t, 20*time.Second, "Kacha Dev 持有共享根", func() bool {
				_, err := os.Stat(devURL)
				return err == nil
			})
			devInfo := readProbeURLJSON(t, devURL)

			candEnv := probeBaseEnv(work, tc.longTemp,
				"PROBE_APP_RUN=1",
				"PROBE_APP_NAME="+appName,
				"PROBE_IDENTIFIER="+identifier,
				"PROBE_USERDATA="+userData,
				"PROBE_DATA_ROOT="+sharedRoot,
				"PROBE_BASE_URL=http://127.0.0.1:1",
				"PROBE_PUBKEY="+realProbePubB64,
			)
			candLc := startLifecycleCmd(t, candExe, installDir, candEnv)
			waitErr := candLc.wait(20 * time.Second)
			if exitCode := exitCodeOf(waitErr); exitCode != 6 {
				t.Fatalf("待回滚态遇共享根占用期望退出码 6，实际 exitCode=%d err=%v stderr=%s", exitCode, waitErr, candLc.stderrText())
			}
			if got := readInstallFile(t, installDir, "app.txt"); got != "installed-1.6.0-bad" {
				t.Fatalf("拒启时不得把旧版文件覆盖到安装目录或数据根：app.txt=%q", got)
			}
			if !strings.Contains(readInstallFile(t, installDir, ".mygo-previous/update"), "started") {
				t.Fatal("拒启后 .mygo-previous/update 标记应保持不变（仍含 started）")
			}
			if got := readInstallFile(t, sharedRoot, "sentinel.txt"); got != "dev-root" {
				t.Fatalf("共享根不应被污染：%q", got)
			}

			// Kacha Dev 仍健康；关闭后同一候选能正常完成框架恢复。
			devSnap := (&probeInstance{t: t, baseURL: devInfo.URL, client: httpClient}).status(t)
			if devSnap.Current == "" {
				t.Fatalf("占用期间 Kacha Dev 应健康响应：%+v", devSnap)
			}
			(&probeInstance{t: t, baseURL: devInfo.URL, client: httpClient}).postRaw("/shutdown", nil)
			if err := devLc.wait(15 * time.Second); err != nil || devLc.waitErr != nil {
				t.Fatalf("Kacha Dev 未正常退出：err=%v waitErr=%v", err, devLc.waitErr)
			}

			rURL := filepath.Join(work, "restored-url.json")
			rEnv := append(candEnv, "PROBE_URL_FILE="+rURL)
			cand2 := startLifecycleCmd(t, candExe, installDir, rEnv)
			if err := cand2.wait(25 * time.Second); err != nil || cand2.waitErr != nil {
				t.Fatalf("根释放后候选应触发恢复并退出 0：err=%v waitErr=%v stderr=%s", err, cand2.waitErr, cand2.stderrText())
			}
			waitForProbe(t, 25*time.Second, "共享根释放后恢复出的 1.5.0 进程就绪", func() bool {
				_, err := os.Stat(rURL)
				return err == nil
			})
			restored := readProbeURLJSON(t, rURL)
			restoredProc := trackDetachedProcess(t, restored.PID, candExe)
			if restored.Version != "1.5.0" {
				t.Fatalf("恢复版本应为 1.5.0，实际=%+v", restored)
			}
			(&probeInstance{t: t, baseURL: restored.URL, client: httpClient}).postRaw("/shutdown", nil)
			code, ok := restoredProc.waitExit(15 * time.Second)
			if !ok || code != 0 {
				t.Fatalf("共享根释放后恢复出的 1.5.0 进程关闭退出异常：exited=%v code=%d", ok, code)
			}
			restoredProc.disarm()
		})
	}
}

// TestRealMyGoUpdaterStaleBadCandidateCannotUsurpRestoredVersionAfterRollback 验证 Major ①：
// 坏版 1.6.0 首启崩溃后，两个已载入坏版映像的进程 P1、P2 同时等待同身份启动门；
// 先拿门者进入待回滚分支（零正式锁交接给框架恢复），另一个早已载入内存的坏版进程即便抢在恢复版 R 前拿到启动门，
// 也必须识别运行映像已失效并立即退出 0，绝不得取得正式实例锁/数据根锁或消费回滚标记。
func TestRealMyGoUpdaterStaleBadCandidateCannotUsurpRestoredVersionAfterRollback(t *testing.T) {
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
			if err := os.WriteFile(filepath.Join(installDir, "app.txt"), []byte("installed-1.6.0-crashed"), 0o644); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(filepath.Join(installDir, ".mygo-files"), []byte("Kacha.exe\napp.txt\n"), 0o644); err != nil {
				t.Fatal(err)
			}
			seedPreviousBackupFixture(t, installDir, "1.5.0", "1.6.0", mustReadFile(t, realProbeExe), true)

			suffix := fmt.Sprint(time.Now().UnixNano())
			appName := "KachaStale-" + suffix
			identifier := "app.kacha.probe.stale." + suffix
			urlFile := filepath.Join(work, "active-url.json")
			shownFile := filepath.Join(work, "window-shown.json")
			p1Before := filepath.Join(work, "p1-before-gate")
			p2Before := filepath.Join(work, "p2-before-gate")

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
				"PROBE_WINDOW_SHOWN_FILE="+shownFile,
			)

			holdGate, err := startupgate.Acquire(identifier, appName)
			if err != nil {
				t.Fatal(err)
			}
			defer holdGate.Release()

			p1Env := append(append([]string(nil), baseEnv...), "PROBE_BEFORE_GATE_FILE="+p1Before)
			p2Env := append(append([]string(nil), baseEnv...), "PROBE_BEFORE_GATE_FILE="+p2Before)
			p1 := startLifecycleCmd(t, candExe, installDir, p1Env)
			p2 := startLifecycleCmd(t, candExe, installDir, p2Env)

			waitForProbe(t, 15*time.Second, "两个坏版 1.6.0 进程均已抵达启动门前", func() bool {
				_, e1 := os.Stat(p1Before)
				_, e2 := os.Stat(p2Before)
				return e1 == nil && e2 == nil
			})
			time.Sleep(150 * time.Millisecond)
			holdGate.Release()

			if err := p1.wait(25 * time.Second); err != nil || p1.waitErr != nil {
				t.Fatalf("坏版进程 P1 应退出 0：err=%v waitErr=%v stderr=%s", err, p1.waitErr, p1.stderrText())
			}
			if err := p2.wait(25 * time.Second); err != nil || p2.waitErr != nil {
				t.Fatalf("坏版进程 P2 应退出 0：err=%v waitErr=%v stderr=%s", err, p2.waitErr, p2.stderrText())
			}
			staleHits := 0
			for _, s := range []string{p1.stderrText(), p2.stderrText()} {
				if strings.Contains(s, "当前运行映像已被替换") {
					staleHits++
				}
			}
			if staleHits != 1 {
				t.Fatalf("预期恰好一个坏版进程命中 RunningImageCurrent 失效拦截日志，实际 %d\nP1 stderr=%s\nP2 stderr=%s", staleHits, p1.stderrText(), p2.stderrText())
			}

			waitForProbe(t, 30*time.Second, "恢复出来的 1.5.0 进程发布控制端口并展示首窗", func() bool {
				_, e1 := os.Stat(urlFile)
				_, e2 := os.Stat(shownFile)
				return e1 == nil && e2 == nil
			})

			active := readProbeURLJSON(t, urlFile)
			activeProc := trackDetachedProcess(t, active.PID, candExe)
			if active.PID == p1.cmd.Process.Pid || active.PID == p2.cmd.Process.Pid {
				t.Fatalf("已失效的坏版候选进程竟抢占了正式实例锁：active=%+v p1=%d p2=%d", active, p1.cmd.Process.Pid, p2.cmd.Process.Pid)
			}
			if active.Version != "1.5.0" {
				t.Fatalf("唯一存活进程版本应为恢复版 1.5.0，实际=%+v", active)
			}
			if got := readInstallFile(t, installDir, "app.txt"); got != "installed-1.5.0" {
				t.Fatalf("磁盘安装目录应已恢复为 1.5.0，实际 app.txt=%q", got)
			}

			restoredClient := &probeInstance{t: t, baseURL: active.URL, client: httpClient, stderr: &lockedStringBuffer{}}
			snap := restoredClient.status(t)
			if snap.Current != "1.5.0" || !strings.Contains(snap.Error, "已自动恢复") || !strings.Contains(snap.Error, "1.6.0") {
				t.Fatalf("恢复版 1.5.0 应完整消费回滚标记并报告已自动恢复 1.6.0，实际=%+v", snap)
			}
			restoredClient.postRaw("/shutdown", nil)
			code, ok := activeProc.waitExit(15 * time.Second)
			if !ok || code != 0 {
				t.Fatalf("恢复版 1.5.0 进程关闭退出异常：exited=%v code=%d", ok, code)
			}
			activeProc.disarm()
		})
	}
}
