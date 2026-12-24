package updateservice

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/httpclient/httpclienttest"
)

// #317 AC2 集成测试（发布产物三契约的唯一 owner，真实执行 `go run ./tools/signrelease`）：
//   - 执行前写入框架更新归档、框架 update-windows-amd64.json（含 signature2）与 NSIS 安装器；
//   - 执行后框架 update-windows-amd64.json 字节完全未被改动；
//   - 读回的 .exe.sig 严格为 <canonical base64>\n 且用内置同源 Verify 验签通过（换安装器字节失败），
//     signature2 以实际从磁盘读回的描述字段经 VerifySignature2 验签通过；
//   - SHA256SUMS 覆盖归档、更新描述、安装器、.exe.sig 四者且哈希与真实字节逐一一致。
func TestSignedFiveAssetBundleFromReleaseToolVerifies(t *testing.T) {
	if _, err := exec.LookPath("go"); err != nil {
		t.Skip("没有 go 工具链，跳过发布端兼容性验证")
	}
	pub := newTestKey(t)
	work := t.TempDir()
	version := "1.9.7"
	installerName := "kacha-setup-" + version + "-amd64.exe"
	archiveName := ArchiveName(version)
	installer := filepath.Join(work, installerName)
	archive := filepath.Join(work, archiveName)
	descriptor := filepath.Join(work, ManifestName)

	pkg := []byte("真实安装器字节（测试替身）")
	archBytes := []byte("真实框架 tar.gz 归档字节（测试替身）")
	if err := os.WriteFile(installer, pkg, 0o644); err != nil {
		t.Fatalf("WriteFile installer: %v", err)
	}
	if err := os.WriteFile(archive, archBytes, 0o644); err != nil {
		t.Fatalf("WriteFile archive: %v", err)
	}

	archDigest := sha256.Sum256(archBytes)
	stmt := fmt.Sprintf("mygo-update-file-2\napp %s\nkind %s\ntarget %s\nversion %s\nfrom \nsha256 %x\n",
		statementApp, statementKind, statementTarget, version, archDigest[:])
	sig2 := base64.StdEncoding.EncodeToString(ed25519.Sign(pub.priv, []byte(stmt)))
	beforeDesc, err := json.MarshalIndent(map[string]any{
		"version":    version,
		"url":        "https://updates.kacha.invalid/updates/" + archiveName,
		"size":       len(archBytes),
		"signature2": sig2,
		"notes":      "### 改进\n\n- 测试更新说明。",
	}, "", "  ")
	if err != nil {
		t.Fatalf("Marshal descriptor: %v", err)
	}
	beforeDesc = append(beforeDesc, '\n')
	if err := os.WriteFile(descriptor, beforeDesc, 0o644); err != nil {
		t.Fatalf("WriteFile descriptor: %v", err)
	}

	cmd := exec.Command("go", "run", "./tools/signrelease",
		"-installer", installer,
		"-version", version,
		"-out", work,
	)
	cmd.Dir = filepath.Join("..", "..", "..")
	cmd.Env = httpclienttest.ToolchainEnv(append(os.Environ(), "MYGO_UPDATER_PRIVATE_KEY="+pub.privText()))
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("签名工具失败：%v\n%s", err, out)
	}

	afterDesc, err := os.ReadFile(descriptor)
	if err != nil {
		t.Fatalf("ReadFile descriptor: %v", err)
	}
	if !bytes.Equal(beforeDesc, afterDesc) {
		t.Fatalf("signrelease 不得改写框架 update-windows-amd64.json")
	}

	sigBytes, err := os.ReadFile(installer + ".sig")
	if err != nil {
		t.Fatalf("ReadFile sig: %v", err)
	}
	key, err := ParsePublicKey(pub.keyText())
	if err != nil {
		t.Fatalf("ParsePublicKey: %v", err)
	}
	rawSig := string(sigBytes)
	if !strings.HasSuffix(rawSig, "\n") || strings.Contains(rawSig[:len(rawSig)-1], "\n") || strings.Contains(rawSig, "\r") {
		t.Fatalf(".exe.sig 必须是恰好一个 LF 行尾的文本，实际为 %q", rawSig)
	}
	sigText := rawSig[:len(rawSig)-1]
	decodedSig, err := base64.StdEncoding.Strict().DecodeString(sigText)
	if err != nil || len(decodedSig) != ed25519.SignatureSize || base64.StdEncoding.EncodeToString(decodedSig) != sigText {
		t.Fatalf(".exe.sig 必须是 canonical base64 的 64 字节签名：err=%v len=%d", err, len(decodedSig))
	}
	pkgDigest := sha256.Sum256(pkg)
	if err := Verify(key, pkgDigest[:], sigText); err != nil {
		t.Fatalf("安装器 .exe.sig 验签失败：%v", err)
	}
	otherDigest := sha256.Sum256([]byte("换掉的内容"))
	if err := Verify(key, otherDigest[:], sigText); err == nil {
		t.Fatalf("签名必须绑定到安装器的字节")
	}
	var readBackDesc struct {
		Version    string `json:"version"`
		Signature2 string `json:"signature2"`
	}
	if err := json.Unmarshal(afterDesc, &readBackDesc); err != nil {
		t.Fatalf("解析读回的描述失败：%v", err)
	}
	if readBackDesc.Version != version {
		t.Fatalf("读回的描述版本 = %q，期望 %q", readBackDesc.Version, version)
	}
	if err := VerifySignature2(key, readBackDesc.Version, archDigest[:], readBackDesc.Signature2); err != nil {
		t.Fatalf("读回描述的框架 signature2 验签失败：%v", err)
	}

	sumsBytes, err := os.ReadFile(filepath.Join(work, "SHA256SUMS"))
	if err != nil {
		t.Fatalf("ReadFile SHA256SUMS: %v", err)
	}
	gotSums := map[string]string{}
	for _, line := range strings.Split(strings.TrimSpace(string(sumsBytes)), "\n") {
		parts := strings.SplitN(line, "  ", 2)
		if len(parts) != 2 {
			t.Fatalf("SHA256SUMS 行格式错误：%q", line)
		}
		gotSums[parts[1]] = parts[0]
	}
	wantFiles := map[string][]byte{
		archiveName:            archBytes,
		ManifestName:           afterDesc,
		installerName:          pkg,
		installerName + ".sig": sigBytes,
	}
	if len(gotSums) != len(wantFiles) {
		t.Fatalf("SHA256SUMS 应恰好有 %d 项，实际 %d 项：%v", len(wantFiles), len(gotSums), gotSums)
	}
	for name, content := range wantFiles {
		sum := sha256.Sum256(content)
		if gotSums[name] != hex.EncodeToString(sum[:]) {
			t.Fatalf("SHA256SUMS[%s] = %q，期望 %q", name, gotSums[name], hex.EncodeToString(sum[:]))
		}
	}
}
