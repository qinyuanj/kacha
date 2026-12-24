package main

import (
	"context"
	"encoding/json"
	"fmt"
	"net"
	"net/http"
	"os"
	"path/filepath"
	"sync"
	"sync/atomic"
	"time"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/diagnostics"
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

// runWithMyGoAppLifecycle 精确镜像 desktop/main.go 的启动顺序：
// App.Run() 前不拿单实例锁、不拿数据根锁、不消费回滚标记；
// WhenReady 中才依次取得 MyGo 原生单实例锁、Windows named mutex 与数据根写锁，
// 再执行 ObserveRolledBack，用于端到端实证首窗前崩溃回滚的跨进程零锁冲突交接。
func runWithMyGoAppLifecycle() {
	if appName := os.Getenv("PROBE_APP_NAME"); appName != "" {
		mygo.App.SetName(appName)
	}
	if userData := os.Getenv("PROBE_USERDATA"); userData != "" {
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

	var (
		releaseMutex = func() error { return nil }
		mutexOnce    sync.Once
		srvMu        sync.Mutex
		srv          *http.Server
	)
	dropMutex := func() {
		mutexOnce.Do(func() {
			_ = releaseMutex()
		})
	}
	defer func() {
		_ = roots.ReleaseGuard()
		dropMutex()
	}()

	mygo.App.WhenReady(func() {
		if !mygo.App.RequestSingleInstanceLock() {
			fmt.Fprintln(os.Stderr, "probe: native RequestSingleInstanceLock denied")
			mygo.App.Quit()
			return
		}
		rel, exists, mErr := acquireProbeMutex(os.Getenv("PROBE_MUTEX_NAME"))
		if mErr != nil || exists {
			fmt.Fprintf(os.Stderr, "probe: named mutex denied exists=%v err=%v\n", exists, mErr)
			os.Exit(77)
		}
		releaseMutex = rel
		mygo.App.OnQuit(func() {
			dropMutex()
		})

		rootGuard, rErr := dataroot.AcquireRootGuard(dataRoot)
		if rErr != nil {
			dropMutex()
			fmt.Fprintf(os.Stderr, "probe: AcquireRootGuard denied: %v\n", rErr)
			os.Exit(78)
		}
		roots.SwitchGuarded(dataRoot, rootGuard)
		mygo.App.OnQuit(func() {
			_ = roots.ReleaseGuard()
		})

		// 模拟新版本首窗显示前硬崩溃（不调用 App.Quit、不建窗、不触发 proveStart）。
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

		updateservice.ObserveRolledBack(svc)

		ln, lErr := net.Listen("tcp", "127.0.0.1:0")
		if lErr != nil {
			fmt.Fprintf(os.Stderr, "net.Listen: %v\n", lErr)
			os.Exit(2)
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
		if urlFile := os.Getenv("PROBE_URL_FILE"); urlFile != "" {
			payload, _ := json.Marshal(map[string]any{
				"url":     url,
				"version": current,
				"pid":     os.Getpid(),
			})
			if err := atomicWriteFile(urlFile, payload); err != nil {
				fmt.Fprintf(os.Stderr, "write PROBE_URL_FILE: %v\n", err)
				os.Exit(2)
			}
		}
		fmt.Printf("PROBE %s\n", url)
	})

	if err := mygo.App.Run(); err != nil {
		fmt.Fprintf(os.Stderr, "App.Run: %v\n", err)
		os.Exit(3)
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
