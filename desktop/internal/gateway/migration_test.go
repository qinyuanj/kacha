package gateway

import (
	"io"
	"net/http"
	"net/http/httptest"
	"path/filepath"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/storage"
)

func TestShortCredentialIOBlocksStorageMoveAndFollowsNewRoot(t *testing.T) {
	src := t.TempDir()
	roots := dataroot.NewRoots(src)
	t.Cleanup(func() { _ = roots.ReleaseGuard() })
	svc := NewFollowing(roots)
	if err := svc.WriteApiKeyForSource("openai", "move-follow-secret"); err != nil {
		t.Fatal(err)
	}
	_, release, err := svc.beginRootIO()
	if err != nil {
		t.Fatal(err)
	}
	storageSvc := storage.NewWithBusy(roots, filepath.Join(t.TempDir(), "shell-state.json"), func() string {
		if svc.IOMoving() {
			return "正在读写来源凭据，请等它结束再迁移数据位置"
		}
		return ""
	})
	dst := filepath.Join(t.TempDir(), "moved")
	if out := storageSvc.Move(dst); out.OK || out.Kind != "busy" {
		t.Fatalf("凭据 I/O 期间的 Move = %+v, want busy", out)
	}
	release()
	release()
	if out := storageSvc.Move(dst); !out.OK || roots.Current() != dst {
		t.Fatalf("释放后的 Move = %+v, root=%q", out, roots.Current())
	}
	if ok, err := svc.HasApiKey("openai"); err != nil || !ok {
		t.Fatalf("迁移后未跟随新根读取凭据: HasApiKey = %v, %v", ok, err)
	}
}

func TestSourceNetworkDoesNotHoldRootIO(t *testing.T) {
	started := make(chan struct{})
	release := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		close(started)
		<-release
		w.Header().Set("Content-Type", "application/json")
		_, _ = io.WriteString(w, `{"ok":true}`)
	}))
	defer srv.Close()
	root := t.TempDir()
	writeTestModelSources(t, root, testModelSource{Prefix: "lzxsvn", BaseURL: srv.URL, Protocol: "openai-compatible"})
	roots := dataroot.NewRoots(root)
	svc := NewFollowing(roots)
	if err := svc.WriteApiKeyForSource("lzxsvn", "network-not-under-root-lease"); err != nil {
		t.Fatal(err)
	}
	done := make(chan error, 1)
	go func() {
		_, err := svc.RequestForSource(srv.URL+"/v1/models", http.MethodGet, nil, "", "lzxsvn", "")
		done <- err
	}()
	<-started
	if svc.IOMoving() {
		t.Fatal("来源网络请求进行中仍占用数据根短 I/O 租约")
	}
	if !roots.BeginMove() {
		t.Fatal("网络进行中不应阻止进入数据根迁移")
	}
	roots.EndMove()
	close(release)
	if err := <-done; err != nil {
		t.Fatalf("RequestForSource: %v", err)
	}
}
