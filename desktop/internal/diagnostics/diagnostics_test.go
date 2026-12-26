package diagnostics

import (
	"archive/zip"
	"bytes"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"

	"github.com/egoist/mygo"
	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/gateway"
)

func zipText(t *testing.T, data []byte) (map[string]string, string) {
	t.Helper()
	zr, err := zip.NewReader(bytes.NewReader(data), int64(len(data)))
	if err != nil {
		t.Fatalf("open zip: %v", err)
	}
	files := map[string]string{}
	var all strings.Builder
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatal(err)
		}
		b, _ := io.ReadAll(rc)
		_ = rc.Close()
		files[f.Name] = string(b)
		all.WriteString(f.Name)
		all.Write(b)
	}
	return files, all.String()
}

func TestExportBundleRedactionAllowlistAndFollowRoot(t *testing.T) {
	r1, r2 := t.TempDir(), t.TempDir()
	roots := dataroot.NewRoots(r1)
	const secret = "sk-live-super-secret-value-99999"
	currentSecret := secret

	// 写入受保护凭据与画板内容，验证导出不泄密也不打包创作数据
	gw := gateway.NewFollowing(roots)
	_ = gw.WriteApiKey(secret)
	_ = os.MkdirAll(filepath.Join(r1, "画板"), 0o755)
	_ = os.WriteFile(filepath.Join(r1, "画板", "secret-board.ugcboard.json"), []byte("PRIVATE_PROMPT"), 0o644)

	svc := NewFollowing("1.8.6", roots, func() []string { return []string{currentSecret} })
	svc.Log("connection", map[string]string{"msg": "Bearer " + secret, "key": secret})
	// 换掉密钥后旧密钥仍应脱敏
	currentSecret = "sk-replaced-key-88888"
	svc.Log("system", map[string]string{"note": "ok"})

	// Bundle（内存包）检查允许清单与脱敏
	b := svc.Bundle()
	if !b.OK || b.Kind != "saved" {
		t.Fatalf("Bundle = %+v", b)
	}
	files, all := zipText(t, b.Data)
	if strings.Contains(all, secret) || strings.Contains(all, "PRIVATE_PROMPT") || strings.Contains(all, "secret-board") {
		t.Fatalf("bundle leaked secret or board data")
	}
	if _, ok := files["logs.jsonl"]; !ok {
		t.Fatalf("bundle missing logs.jsonl: %v", files)
	}

	// Export（落盘 + 取消 + 失败）
	origSave := saveDialog
	t.Cleanup(func() { saveDialog = origSave })

	target := filepath.Join(t.TempDir(), "diag.zip")
	saveDialog = func(mygo.SaveDialogOptions) (string, error) { return target, nil }
	if o, err := svc.Export(); err != nil || !o.OK || o.Bytes == 0 {
		t.Fatalf("Export = %+v, %v", o, err)
	}
	diskZip, err := os.ReadFile(target)
	if err != nil {
		t.Fatal(err)
	}
	if _, allDisk := zipText(t, diskZip); strings.Contains(allDisk, secret) {
		t.Fatal("exported zip leaked secret")
	}

	saveDialog = func(mygo.SaveDialogOptions) (string, error) { return "", nil }
	if o, err := svc.Export(); err != nil || o.Kind != "cancelled" {
		t.Fatalf("Export cancel = %+v, %v", o, err)
	}

	// 切换数据根后跟随新根
	roots.Switch(r2)
	if svc.Root() != r2 {
		t.Fatalf("Root = %q, want %q", svc.Root(), r2)
	}
}

func TestExportConcurrentWithLoggingIsRaceFree(t *testing.T) {
	roots := dataroot.NewRoots(t.TempDir())
	svc := NewFollowing("1.8.6", roots, func() []string { return []string{"sk-race-secret"} })
	origSave := saveDialog
	t.Cleanup(func() { saveDialog = origSave })
	outDir := t.TempDir()
	var n int
	var mu sync.Mutex
	saveDialog = func(mygo.SaveDialogOptions) (string, error) {
		mu.Lock()
		n++
		p := filepath.Join(outDir, "diag-"+string(rune('a'+n))+".zip")
		mu.Unlock()
		return p, nil
	}

	var wg sync.WaitGroup
	for g := 0; g < 4; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 60; i++ {
				svc.Log("task", map[string]string{"v": "sk-race-secret"})
			}
		}()
	}
	for g := 0; g < 2; g++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			for i := 0; i < 5; i++ {
				_ = svc.Bundle()
				_, _ = svc.Export()
			}
		}()
	}
	wg.Wait()
}

func TestDiagnosticsRedactsAllCurrentAndHistoricalSecrets(t *testing.T) {
	roots := dataroot.NewRoots(t.TempDir())
	current := []string{}
	svc := NewFollowing("1.9.10", roots, func() []string { return current })
	var historical []string
	for i := 0; i < 12; i++ {
		secret := fmt.Sprintf("arbitrary-provider-secret-%02d", i)
		historical = append(historical, secret)
		current = []string{secret}
		svc.Log("system", map[string]string{"note": "rotation"})
	}
	current = []string{"final-arbitrary-provider-secret"}
	svc.Log("task", map[string]string{"message": "oldest=" + historical[0] + "; second=" + historical[1]})

	b := svc.Bundle()
	if !b.OK {
		t.Fatalf("Bundle = %+v", b)
	}
	_, all := zipText(t, b.Data)
	for _, secret := range append(historical, current...) {
		if strings.Contains(all, secret) {
			t.Fatalf("诊断包泄露当前或历史密钥 %q", secret)
		}
	}
	if !strings.Contains(all, redacted) {
		t.Fatal("诊断包没有出现脱敏标记")
	}
}

func TestDiagnosticsBundleAndExportScrubEndpointsAndKeepBenignFilenames(t *testing.T) {
	roots := dataroot.NewRoots(t.TempDir())
	svc := NewFollowing("1.9.10", roots, func() []string { return []string{"diag-secret-token"} })
	svc.Log("gateway", map[string]string{
		"error": `Get "https://private-byok.internal:8443/v1/models": dial tcp 10.9.8.7:8443: lookup hidden-relay.corp: lzxsvn:3001 localhost:9999`,
		"file":  "task.json",
	})

	b := svc.Bundle()
	if !b.OK {
		t.Fatalf("Bundle = %+v", b)
	}
	files, all := zipText(t, b.Data)
	for _, leak := range []string{
		"private-byok.internal",
		"8443",
		"/v1/models",
		"10.9.8.7",
		"hidden-relay.corp",
		"lzxsvn:3001",
		"localhost:9999",
		"https://",
	} {
		if strings.Contains(all, leak) {
			t.Fatalf("诊断包 ZIP 泄露端点 %q: %s", leak, files["logs.jsonl"])
		}
	}
	if !strings.Contains(files["logs.jsonl"], "task.json") {
		t.Fatalf("诊断日志误脱敏普通文件名 task.json: %s", files["logs.jsonl"])
	}
}
