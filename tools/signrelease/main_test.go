package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func sha256Of(b []byte) []byte {
	sum := sha256.Sum256(b)
	return sum[:]
}

func sha256Hex(b []byte) string {
	return hex.EncodeToString(sha256Of(b))
}

func parseChecksums(t *testing.T, text string) map[string]string {
	t.Helper()
	got := make(map[string]string)
	for _, line := range strings.Split(strings.TrimSpace(text), "\n") {
		if line == "" {
			continue
		}
		parts := strings.SplitN(line, "  ", 2)
		if len(parts) != 2 {
			t.Fatalf("SHA256SUMS 行格式不对：%q", line)
		}
		got[parts[1]] = parts[0]
	}
	return got
}

func writeFrameworkFixture(t *testing.T, dir, version string) (installer, archive, descriptor string, descBytes []byte) {
	t.Helper()
	installer = filepath.Join(dir, "kacha-setup-"+version+"-amd64.exe")
	archive = filepath.Join(dir, "kacha-"+version+"-windows-amd64.tar.gz")
	descriptor = filepath.Join(dir, "update-windows-amd64.json")
	descBytes = []byte("{\n  \"version\": \"" + version + "\",\n  \"url\": \"https://updates.kacha.invalid/updates/kacha-" + version + "-windows-amd64.tar.gz\",\n  \"size\": 12,\n  \"signature2\": \"framework-sig2-sentinel\"\n}\n")
	if err := os.WriteFile(installer, []byte("安装器字节"), 0o644); err != nil {
		t.Fatalf("WriteFile installer: %v", err)
	}
	if err := os.WriteFile(archive, []byte("archivebytes"), 0o644); err != nil {
		t.Fatalf("WriteFile archive: %v", err)
	}
	if err := os.WriteFile(descriptor, descBytes, 0o644); err != nil {
		t.Fatalf("WriteFile descriptor: %v", err)
	}
	return installer, archive, descriptor, descBytes
}

// AC2：仅签名 NSIS 安装器并写出覆盖四者的 SHA256SUMS，框架 update-windows-amd64.json 字节完全不被改动。
func TestRunSignsInstallerWritesChecksumsAndPreservesDescriptor(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	t.Setenv("MYGO_UPDATER_PRIVATE_KEY", base64.StdEncoding.EncodeToString(priv))
	dir := t.TempDir()
	installer, archive, descriptor, beforeDesc := writeFrameworkFixture(t, dir, "1.6.0")

	if err := run(installer, "1.6.0", dir); err != nil {
		t.Fatalf("run: %v", err)
	}

	afterDesc, err := os.ReadFile(descriptor)
	if err != nil {
		t.Fatalf("ReadFile descriptor: %v", err)
	}
	if !bytes.Equal(beforeDesc, afterDesc) {
		t.Fatalf("框架 update-windows-amd64.json 被改动了：\nbefore=%q\nafter =%q", beforeDesc, afterDesc)
	}

	sigPath := installer + ".sig"
	sigBytes, err := os.ReadFile(sigPath)
	if err != nil {
		t.Fatalf("ReadFile sig: %v", err)
	}
	sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(string(sigBytes)))
	if err != nil {
		t.Fatalf("DecodeString sig: %v", err)
	}
	pkgBytes, _ := os.ReadFile(installer)
	if !ed25519.Verify(pub, sha256Of(pkgBytes), sig) {
		t.Fatalf(".exe.sig 验签失败")
	}

	sumsBytes, err := os.ReadFile(filepath.Join(dir, "SHA256SUMS"))
	if err != nil {
		t.Fatalf("ReadFile SHA256SUMS: %v", err)
	}
	got := parseChecksums(t, string(sumsBytes))
	archBytes, _ := os.ReadFile(archive)
	want := map[string]string{
		"kacha-1.6.0-windows-amd64.tar.gz": sha256Hex(archBytes),
		"kacha-setup-1.6.0-amd64.exe":      sha256Hex(pkgBytes),
		"kacha-setup-1.6.0-amd64.exe.sig":  sha256Hex(sigBytes),
		"update-windows-amd64.json":        sha256Hex(afterDesc),
	}
	if len(got) != len(want) {
		t.Fatalf("SHA256SUMS 条目数 = %d，期望 %d：%v", len(got), len(want), got)
	}
	for name, hash := range want {
		if got[name] != hash {
			t.Fatalf("SHA256SUMS[%s] = %q，期望 %q", name, got[name], hash)
		}
	}
}

func TestRunRefusesMissingOrEmptyFrameworkAssets(t *testing.T) {
	_, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	t.Setenv("MYGO_UPDATER_PRIVATE_KEY", base64.StdEncoding.EncodeToString(priv))

	cases := []struct {
		name   string
		mutate func(dir string)
		want   string
	}{
		{"missing archive", func(dir string) { _ = os.Remove(filepath.Join(dir, "kacha-1.6.0-windows-amd64.tar.gz")) }, "kacha-1.6.0-windows-amd64.tar.gz"},
		{"empty archive", func(dir string) { _ = os.WriteFile(filepath.Join(dir, "kacha-1.6.0-windows-amd64.tar.gz"), nil, 0o644) }, "kacha-1.6.0-windows-amd64.tar.gz"},
		{"missing descriptor", func(dir string) { _ = os.Remove(filepath.Join(dir, "update-windows-amd64.json")) }, "update-windows-amd64.json"},
		{"empty descriptor", func(dir string) { _ = os.WriteFile(filepath.Join(dir, "update-windows-amd64.json"), nil, 0o644) }, "update-windows-amd64.json"},
		{"legacy descriptor without signature2", func(dir string) {
			_ = os.WriteFile(filepath.Join(dir, "update-windows-amd64.json"), []byte(`{"version":"1.6.0","signature":"old"}`), 0o644)
		}, "signature2"},
		{"wrong version descriptor", func(dir string) {
			_ = os.WriteFile(filepath.Join(dir, "update-windows-amd64.json"), []byte(`{"version":"1.5.0","signature2":"sig2"}`), 0o644)
		}, "1.5.0"},
		{"empty installer", func(dir string) { _ = os.WriteFile(filepath.Join(dir, "kacha-setup-1.6.0-amd64.exe"), nil, 0o644) }, "kacha-setup-1.6.0-amd64.exe"},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			dir := t.TempDir()
			installer, _, _, _ := writeFrameworkFixture(t, dir, "1.6.0")
			tc.mutate(dir)
			err := run(installer, "1.6.0", dir)
			if err == nil {
				t.Fatalf("期望失败，但成功了")
			}
			if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("错误消息 %q 应提及 %q", err.Error(), tc.want)
			}
			if _, statErr := os.Stat(installer + ".sig"); !os.IsNotExist(statErr) {
				t.Fatalf("前置检查失败时不应写出 .sig")
			}
			if _, statErr := os.Stat(filepath.Join(dir, "SHA256SUMS")); !os.IsNotExist(statErr) {
				t.Fatalf("前置检查失败时不应写出 SHA256SUMS")
			}
		})
	}
}

func TestRunRefusesWithoutPrivateKey(t *testing.T) {
	t.Setenv("MYGO_UPDATER_PRIVATE_KEY", "")
	dir := t.TempDir()
	installer, _, _, _ := writeFrameworkFixture(t, dir, "1.6.0")
	if err := run(installer, "1.6.0", dir); err == nil {
		t.Fatalf("没有私钥时必须失败")
	}
}

func TestRunRefusesPrereleaseVersion(t *testing.T) {
	_, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	t.Setenv("MYGO_UPDATER_PRIVATE_KEY", base64.StdEncoding.EncodeToString(priv))
	if err := run("kacha-setup-1.6.0-beta.1-amd64.exe", "1.6.0-beta.1", ""); err == nil {
		t.Fatalf("预发布版本必须被拒绝")
	}
}

func TestRunRefusesWrongInstallerName(t *testing.T) {
	_, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	t.Setenv("MYGO_UPDATER_PRIVATE_KEY", base64.StdEncoding.EncodeToString(priv))
	dir := t.TempDir()
	writeFrameworkFixture(t, dir, "1.6.0")
	wrong := filepath.Join(dir, "wrong-name.exe")
	_ = os.WriteFile(wrong, []byte("x"), 0o644)
	if err := run(wrong, "1.6.0", dir); err == nil {
		t.Fatalf("安装器文件名不对时必须失败")
	}
}
