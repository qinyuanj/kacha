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
	userData := os.Getenv("PROBE_USERDATA")
	if userData != "" {
		mygo.App.SetPath(mygo.PathUserData, userData)
	}
	dataRoot := os.Getenv("PROBE_DATA_ROOT")
	current := os.Getenv("PROBE_CURRENT")
	if current == "" {
		current = "1.5.0"
	}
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
		RootFunc:  roots.Current,
		BaseURL:   baseURL,
		PublicKey: pubKey,
		Log:       diag.Log,
		Relaunch: func() {
			relaunchCount.Add(1)
		},
	})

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
	defer releaseLocks()

	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		fmt.Fprintf(os.Stderr, "net.Listen: %v\n", err)
		os.Exit(2)
	}

	mux := http.NewServeMux()
	var srv *http.Server
	done := make(chan struct{})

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
		go func() {
			ctx, cancel := context.WithTimeout(context.Background(), 2*time.Second)
			defer cancel()
			_ = srv.Shutdown(ctx)
			close(done)
		}()
	})

	srv = &http.Server{Handler: mux}
	go func() {
		_ = srv.Serve(ln)
	}()

	fmt.Printf("PROBE http://%s\n", ln.Addr().String())
	<-done
}
