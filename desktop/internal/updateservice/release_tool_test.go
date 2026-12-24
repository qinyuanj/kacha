package updateservice

import (
	"crypto/sha256"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/httpclient/httpclienttest"
)

// tools/signrelease 的 NSIS 安装器签名契约（#317 改造前保持不动）：
// 这里直接跑真实签名工具，用本包独立的 Ed25519 Verify 验它的 .sig 与描述字段。
// 文件名与描述结构在测试侧手写字面量，避免与客户端新 tar.gz 链路互相掩盖。
func TestSignedInstallerFromReleaseToolVerifies(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("没有 go 工具链，跳过发布端兼容性验证")
	}
	pub := newTestKey(t)
	work := t.TempDir()
	installerName := "kacha-setup-1.6.0-amd64.exe"
	installer := filepath.Join(work, installerName)
	pkg := []byte("真实安装器字节（测试替身）")
	if err := os.WriteFile(installer, pkg, 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	notesPath := filepath.Join(work, "notes.md")
	if err := os.WriteFile(notesPath, []byte("# 1.6.0\n\n## 改进\n\n- 测试更新说明。\n"), 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	cmd := exec.Command("go", "run", "./tools/signrelease",
		"-installer", installer,
		"-version", "1.6.0",
		"-notes", notesPath,
		"-base-url", "http://lzxsvn:3000",
		"-out", work,
	)
	cmd.Dir = filepath.Join("..", "..", "..")
	cmd.Env = httpclienttest.ToolchainEnv(append(os.Environ(), "MYGO_UPDATER_PRIVATE_KEY="+pub.privText()))
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("签名工具失败：%v\n%s", err, out)
	}
	desc, err := os.ReadFile(filepath.Join(work, "update-windows-amd64.json"))
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	var m struct {
		Version   string `json:"version"`
		Platform  string `json:"platform"`
		Signature string `json:"signature"`
	}
	if err := json.Unmarshal(desc, &m); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	if m.Version != "1.6.0" || m.Platform != "windows-amd64" {
		t.Fatalf("描述字段不对：%+v", m)
	}
	key, err := ParsePublicKey(pub.keyText())
	if err != nil {
		t.Fatalf("ParsePublicKey: %v", err)
	}
	digest := sha256.Sum256(pkg)
	if err := Verify(key, digest[:], m.Signature); err != nil {
		t.Fatalf("发布工具产出的签名客户端验不过：%v", err)
	}
	otherDigest := sha256.Sum256([]byte("换掉的内容"))
	if err := Verify(key, otherDigest[:], m.Signature); err == nil {
		t.Fatalf("签名必须绑定到安装器的字节")
	}
}
