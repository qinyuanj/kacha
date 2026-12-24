package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/diagnostics"
	"github.com/qinyuanj/kacha/desktop/internal/startupadmission"
	"github.com/qinyuanj/kacha/desktop/internal/startupgate"
	"github.com/qinyuanj/kacha/desktop/internal/updateservice"
)

func main() {
	if os.Getenv("PROBE_APP_RUN") == "1" {
		runWithMyGoAppLifecycle()
		return
	}
	runDirectProbe()
}

func currentProbeVersion() string {
	if v := mygo.App.Version(); v != "" && v != "0.0.0" {
		return v
	}
	if v := os.Getenv("PROBE_CURRENT"); v != "" {
		return v
	}
	return "1.5.0"
}

func atomicWriteFile(path string, data []byte) error {
	if err := os.MkdirAll(filepath.Dir(path), 0o755); err != nil {
		return err
	}
	tmp := fmt.Sprintf("%s.%d.tmp", path, os.Getpid())
	if err := os.WriteFile(tmp, data, 0o644); err != nil {
		return err
	}
	_ = os.Remove(path)
	if err := os.Rename(tmp, path); err != nil {
		_ = os.Remove(tmp)
		return err
	}
	return nil
}

func writeProbeURL(urlFile string, current string, url string) error {
	if urlFile == "" {
		return nil
	}
	payload, _ := json.Marshal(map[string]any{
		"url":     url,
		"version": current,
		"pid":     os.Getpid(),
	})
	return atomicWriteFile(urlFile, payload)
}

// runWithMyGoAppLifecycle 的正式准入完全调用共享生产实现 startupadmission.Run（与 desktop/main.go 同一入口）。
// 测试屏障只放在 startupadmission.Run 之前或 OnReady 回调内，不在生产准入模块中增加任何 test-only seam。
func runWithMyGoAppLifecycle() {
	current := currentProbeVersion()

	// 历史旧版/占位夹具（显式指定版本或模式时才启用，用于验证不认识 startupgate 的历史二进制行为）。
	legacyVersions := strings.Split(os.Getenv("PROBE_LEGACY_BEHAVIOR_VERSIONS"), ",")
	for _, v := range legacyVersions {
		if v != "" && v == current {
			runLegacyNoGateLifecycle("legacy-restored-binary")
			return
		}
	}
	if mode := os.Getenv("PROBE_LEGACY_OCCUPANT"); mode != "" {
		runLegacyNoGateLifecycle(mode)
		return
	}

	if appName := os.Getenv("PROBE_APP_NAME"); appName != "" {
		mygo.App.SetName(appName)
	}
	instanceName := mygo.App.Name()
	identifier := os.Getenv("PROBE_IDENTIFIER")
	if identifier == "" {
		identifier = "app.kacha.probe"
	}

	userData := os.Getenv("PROBE_USERDATA")
	if userData != "" {
		mygo.App.SetPath(mygo.PathUserData, userData)
	}
	dataRoot := os.Getenv("PROBE_DATA_ROOT")
	baseURL := os.Getenv("PROBE_BASE_URL")
	pubKey := os.Getenv("PROBE_PUBKEY")

	exe, err := os.Executable()
	if err != nil {
		fmt.Fprintf(os.Stderr, "os.Executable: %v\n", err)
		os.Exit(2)
	}
	installDir := filepath.Dir(exe)

	roots := dataroot.NewRoots("")
	diag := diagnostics.NewFollowing(current, roots, func() []string { return nil })

	var relaunchCount atomic.Int32
	svc := updateservice.New(updateservice.Options{
		Current:       current,
		Roots:         roots,
		BaseURL:       baseURL,
		PublicKey:     pubKey,
		Log:           diag.Log,
		DeferRollback: true,
		Relaunch: func() {
			relaunchCount.Add(1)
		},
	})

	// 可观测公开窗口显示事件：用于证明真正确认首启的就是展示首窗的那个进程。
	if shownFile := os.Getenv("PROBE_WINDOW_SHOWN_FILE"); shownFile != "" {
		mygo.App.OnWindowCreated(func(w *mygo.Window) {
			w.OnShow(func() {
				payload, _ := json.Marshal(map[string]any{"pid": os.Getpid(), "version": current})
				_ = atomicWriteFile(shownFile, payload)
			})
		})
	}

	if beforeGate := os.Getenv("PROBE_BEFORE_GATE_FILE"); beforeGate != "" {
		if err := atomicWriteFile(beforeGate, []byte(fmt.Sprint(os.Getpid()))); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(2)
		}
	}
	// 拒启不运行 WhenReady；先独立排队，记录取得生产门的当下，再走正式准入。
	if entryObserve := os.Getenv("PROBE_ENTRY_OBSERVE_FILE"); entryObserve != "" {
		if err := observeStartupGate(identifier, instanceName, installDir, entryObserve); err != nil {
			fmt.Fprintln(os.Stderr, err)
			os.Exit(2)
		}
	}
	if barrier := os.Getenv("PROBE_START_BARRIER"); barrier != "" {
		deadline := time.Now().Add(20 * time.Second)
		for time.Now().Before(deadline) {
			if _, err := os.Stat(barrier); err == nil {
				break
			}
			time.Sleep(10 * time.Millisecond)
		}
	}

	srvMu := sync.Mutex{}
	var srv *http.Server

	err = startupadmission.Run(startupadmission.Options{
		Identifier:  identifier,
		AppName:     instanceName,
		Roots:       roots,
		UserDataDir: userData,
		DefaultRoot: dataRoot,
		OnReady: func(root, statePath string) error {
			_ = root
			_ = statePath

			// 模拟新版本首窗显示前硬崩溃（不调用 App.Quit、不建窗、不触发 proveStart；直接退出释放全部句柄）。
			if crashVer := os.Getenv("PROBE_CRASH_ON_VERSION"); crashVer != "" && current == crashVer {
				if marker := os.Getenv("PROBE_CRASH_MARKER"); marker != "" {
					payload, _ := json.Marshal(map[string]any{
						"version": current,
						"pid":     os.Getpid(),
						"crashed": true,
					})
					_ = atomicWriteFile(marker, payload)
				}
				os.Exit(42)
			}

			if qbDir := os.Getenv("PROBE_QUIT_BARRIER_DIR"); qbDir != "" {
				// 注册在 startupadmission 的实例锁与根锁释放 OnQuit 之后：执行到此处时 socket 监听与 named mutex、
				// 根写锁均已释放，但进程尚未退出（原生 singleInstance.lock 仍由进程持有），精确模拟真实退出尾段。
				mygo.App.OnQuit(func() {
					_ = atomicWriteFile(filepath.Join(qbDir, "quit-barrier-entered"), []byte(fmt.Sprint(os.Getpid())))
					deadline := time.Now().Add(20 * time.Second)
					for time.Now().Before(deadline) {
						if _, err := os.Stat(filepath.Join(qbDir, "quit-barrier-release")); err == nil {
							return
						}
						time.Sleep(20 * time.Millisecond)
					}
				})
			}

			updateservice.ObserveRolledBack(svc)

			ln, lErr := net.Listen("tcp", "127.0.0.1:0")
			if lErr != nil {
				return fmt.Errorf("net.Listen: %w", lErr)
			}
			s := startProbeHTTPServer(ln, installDir, current, svc, &relaunchCount, func() {
				mygo.App.Quit()
			})
			srvMu.Lock()
			srv = s
			srvMu.Unlock()
			mygo.App.OnQuit(func() {
				srvMu.Lock()
				cur := srv
				srvMu.Unlock()
				if cur != nil {
					ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
					defer cancel()
					_ = cur.Shutdown(ctx)
				}
			})

			url := "http://" + ln.Addr().String()
			if err := writeProbeURL(os.Getenv("PROBE_URL_FILE"), current, url); err != nil {
				return fmt.Errorf("write PROBE_URL_FILE: %w", err)
			}
			fmt.Printf("PROBE %s\n", url)

			if bwDir := os.Getenv("PROBE_BEFORE_WINDOW_BARRIER_DIR"); bwDir != "" {
				_ = atomicWriteFile(filepath.Join(bwDir, "before-window-entered"), []byte(fmt.Sprint(os.Getpid())))
				deadline := time.Now().Add(20 * time.Second)
				for time.Now().Before(deadline) {
					if _, err := os.Stat(filepath.Join(bwDir, "allow-window")); err == nil {
						break
					}
					time.Sleep(15 * time.Millisecond)
				}
			}
			if os.Getenv("PROBE_CREATE_WINDOW") == "1" {
				_ = mygo.NewWindow(mygo.WindowOptions{
					URL:    "data:text/html;charset=utf-8,probe",
					Title:  "Kacha Probe",
					Width:  640,
					Height: 480,
				})
			}
			return nil
		},
	})
	if err != nil {
		fmt.Fprintf(os.Stderr, "App.Run: %v\n", err)
		// 若 backend.Init 提前失败，Run 保持启动门未释放；os.Exit 确保进程立即退出由 OS 回收门与原生监听。
		os.Exit(3)
	}
}

// runLegacyNoGateLifecycle 仅用于模拟不认识 startupgate 的历史旧版二进制（91d843a / 854a679 风格）：
// 绝不调用 startupadmission 或 startupgate，在 App.Run() 前一次性无重试直拿原生锁与相应互斥量。
func runLegacyNoGateLifecycle(mode string) {
	current := currentProbeVersion()
	if appName := os.Getenv("PROBE_APP_NAME"); appName != "" {
		mygo.App.SetName(appName)
	}
	instanceName := mygo.App.Name()
	identifier := os.Getenv("PROBE_IDENTIFIER")
	if identifier == "" {
		identifier = "app.kacha.probe"
	}
	userData := os.Getenv("PROBE_USERDATA")
	if userData != "" {
		mygo.App.SetPath(mygo.PathUserData, userData)
	}
	dataRoot := os.Getenv("PROBE_DATA_ROOT")
	roots := dataroot.NewRoots(dataRoot)
	diag := diagnostics.NewFollowing(current, roots, func() []string { return nil })
	var relaunchCount atomic.Int32
	svc := updateservice.New(updateservice.Options{
		Current:       current,
		Roots:         roots,
		BaseURL:       os.Getenv("PROBE_BASE_URL"),
		PublicKey:     os.Getenv("PROBE_PUBKEY"),
		Log:           diag.Log,
		DeferRollback: true,
	})

	// App.Run() 之前直拿锁，无任何等待或重试。
	if !mygo.App.RequestSingleInstanceLock() {
		fmt.Fprintln(os.Stderr, "legacy probe: native RequestSingleInstanceLock denied without retry")
		os.Exit(91)
	}

	var namedGuard *startupadmission.SingleInstanceGuard
	var rootGuard *dataroot.RootGuard
	if mode == "native-and-mutex" || mode == "legacy-restored-binary" {
		g, acquired, err := startupadmission.AcquireNamedMutex(startupadmission.SingleInstanceMutexName(identifier, instanceName))
		if err != nil || !acquired {
			fmt.Fprintf(os.Stderr, "legacy probe: named mutex denied acquired=%v err=%v\n", acquired, err)
			os.Exit(92)
		}
		namedGuard = g
	}
	if mode == "legacy-restored-binary" && dataRoot != "" {
		rg, err := dataroot.AcquireRootGuard(dataRoot)
		if err != nil {
			fmt.Fprintf(os.Stderr, "legacy probe: root guard denied without retry: %v\n", err)
			_ = namedGuard.Release()
			os.Exit(93)
		}
		rootGuard = rg
	}

	if os.Getenv("PROBE_CREATE_WINDOW") == "1" {
		mygo.App.OnWindowCreated(func(w *mygo.Window) {
			w.OnShow(func() {
				if shownFile := os.Getenv("PROBE_WINDOW_SHOWN_FILE"); shownFile != "" {
					payload, _ := json.Marshal(map[string]any{"pid": os.Getpid(), "version": current})
					_ = atomicWriteFile(shownFile, payload)
				}
			})
		})
	}

	mygo.App.OnQuit(func() {
		if rootGuard != nil {
			_ = rootGuard.Release()
		}
		if namedGuard != nil {
			_ = namedGuard.Release()
		}
	})

	mygo.App.WhenReady(func() {
		if rootGuard != nil {
			roots.SwitchGuarded(dataRoot, rootGuard)
		}
		updateservice.ObserveRolledBack(svc)
		exe, _ := os.Executable()
		installDir := filepath.Dir(exe)
		ln, err := net.Listen("tcp", "127.0.0.1:0")
		if err != nil {
			fmt.Fprintf(os.Stderr, "legacy net.Listen: %v\n", err)
			os.Exit(2)
		}
		_ = startProbeHTTPServer(ln, installDir, current, svc, &relaunchCount, func() {
			mygo.App.Quit()
		})
		url := "http://" + ln.Addr().String()
		if err := writeProbeURL(os.Getenv("PROBE_URL_FILE"), current, url); err != nil {
			fmt.Fprintf(os.Stderr, "legacy write url file: %v\n", err)
			os.Exit(2)
		}
		if os.Getenv("PROBE_CREATE_WINDOW") == "1" {
			_ = mygo.NewWindow(mygo.WindowOptions{
				URL:    "data:text/html;charset=utf-8,legacy-probe",
				Title:  "Kacha Legacy Probe",
				Width:  640,
				Height: 480,
			})
		}
	})

	if err := mygo.App.Run(); err != nil {
		fmt.Fprintf(os.Stderr, "legacy App.Run: %v\n", err)
		os.Exit(3)
	}
}

func observeStartupGate(identifier, name, installDir, output string) error {
	gate, err := startupgate.Acquire(identifier, name)
	if err != nil {
		return err
	}
	defer gate.Release()
	_, err = os.Stat(filepath.Join(installDir, ".mygo-previous"))
	switch {
	case err == nil:
		return atomicWriteFile(output, []byte("present"))
	case os.IsNotExist(err):
		return atomicWriteFile(output, []byte("absent"))
	default:
		return err
	}
}

func runDirectProbe() {
	userData := os.Getenv("PROBE_USERDATA")
	if userData != "" {
		mygo.App.SetPath(mygo.PathUserData, userData)
	}
	dataRoot := os.Getenv("PROBE_DATA_ROOT")
	current := currentProbeVersion()
	baseURL := os.Getenv("PROBE_BASE_URL")
	pubKey := os.Getenv("PROBE_PUBKEY")

	exe, err := os.Executable()
	if err != nil {
		fmt.Fprintf(os.Stderr, "os.Executable: %v\n", err)
		os.Exit(2)
	}
	installDir := filepath.Dir(exe)

	roots := dataroot.NewRoots(dataRoot)
	diag := diagnostics.NewFollowing(current, roots, func() []string { return nil })

	var relaunchCount atomic.Int32
	svc := updateservice.New(updateservice.Options{
		Current:   current,
		Roots:     roots,
		BaseURL:   baseURL,
		PublicKey: pubKey,
		Log:       diag.Log,
		Relaunch: func() {
			relaunchCount.Add(1)
		},
	})

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		fmt.Fprintf(os.Stderr, "net.Listen: %v\n", err)
		os.Exit(2)
	}
	done := make(chan struct{})
	_ = startProbeHTTPServer(ln, installDir, current, svc, &relaunchCount, func() {
		close(done)
	})

	fmt.Printf("PROBE http://%s\n", ln.Addr().String())
	<-done
}

func startProbeHTTPServer(
	ln net.Listener,
	installDir string,
	current string,
	svc *updateservice.Service,
	relaunchCount *atomic.Int32,
	onShutdown func(),
) *http.Server {
	var lockMu sync.Mutex
	var locks []*os.File
	releaseLocks := func() {
		lockMu.Lock()
		defer lockMu.Unlock()
		for _, f := range locks {
			_ = f.Close()
		}
		locks = nil
	}

	mux := http.NewServeMux()
	var srv *http.Server
	var shutdownOnce sync.Once

	writeJSON := func(w http.ResponseWriter, v any) {
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(v)
	}

	mux.HandleFunc("/status", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, svc.Status())
	})
	mux.HandleFunc("/enabled", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, map[string]bool{"enabled": svc.Enabled()})
	})
	mux.HandleFunc("/probe", func(w http.ResponseWriter, _ *http.Request) {
		writeJSON(w, map[string]any{
			"relaunch_count":    relaunchCount.Load(),
			"framework_enabled": mygo.Updater.Enabled(),
			"is_dev":            mygo.IsDev(),
			"version":           current,
			"pid":               os.Getpid(),
		})
	})
	mux.HandleFunc("/check", func(w http.ResponseWriter, _ *http.Request) {
		svc.Check()
		writeJSON(w, map[string]bool{"ok": true})
	})
	mux.HandleFunc("/install", func(w http.ResponseWriter, _ *http.Request) {
		err := svc.Install()
		if err != nil {
			writeJSON(w, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		writeJSON(w, map[string]any{"ok": true, "error": ""})
	})
	mux.HandleFunc("/lock", func(w http.ResponseWriter, r *http.Request) {
		var req struct {
			Name string `json:"name"`
		}
		_ = json.NewDecoder(r.Body).Decode(&req)
		f, err := os.Open(filepath.Join(installDir, filepath.FromSlash(req.Name)))
		if err != nil {
			writeJSON(w, map[string]any{"ok": false, "error": err.Error()})
			return
		}
		lockMu.Lock()
		locks = append(locks, f)
		lockMu.Unlock()
		writeJSON(w, map[string]any{"ok": true})
	})
	mux.HandleFunc("/unlock", func(w http.ResponseWriter, _ *http.Request) {
		releaseLocks()
		writeJSON(w, map[string]any{"ok": true})
	})
	mux.HandleFunc("/shutdown", func(w http.ResponseWriter, _ *http.Request) {
		releaseLocks()
		writeJSON(w, map[string]any{"ok": true})
		shutdownOnce.Do(func() {
			go func() {
				ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
				defer cancel()
				_ = srv.Shutdown(ctx)
				onShutdown()
			}()
		})
	})

	srv = &http.Server{Handler: mux}
	go func() {
		_ = srv.Serve(ln)
	}()
	return srv
}
