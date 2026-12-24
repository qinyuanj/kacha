package main

import (
	"crypto/ed25519"
	"encoding/base64"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

func writeFrameworkFixture(t *testing.T, dir, version string) string {
	t.Helper()
	installer := filepath.Join(dir, "kacha-setup-"+version+"-amd64.exe")
	archive := filepath.Join(dir, "kacha-"+version+"-windows-amd64.tar.gz")
	descriptor := filepath.Join(dir, "update-windows-amd64.json")
	descBytes := []byte("{\n  \"version\": \"" + version + "\",\n  \"url\": \"https://updates.kacha.invalid/updates/kacha-" + version + "-windows-amd64.tar.gz\",\n  \"size\": 12,\n  \"signature2\": \"framework-sig2-sentinel\"\n}\n")
	if err := os.WriteFile(installer, []byte("安装器字节"), 0o644); err != nil {
		t.Fatalf("WriteFile installer: %v", err)
	}
	if err := os.WriteFile(archive, []byte("archivebytes"), 0o644); err != nil {
		t.Fatalf("WriteFile archive: %v", err)
	}
	if err := os.WriteFile(descriptor, descBytes, 0o644); err != nil {
		t.Fatalf("WriteFile descriptor: %v", err)
	}
	return installer
}

// AC2 成功产物的描述不变、.exe.sig 验签与格式、SHA256SUMS 一致性契约由集成边界
// desktop/internal/updateservice 的 TestSignedFiveAssetBundleFromReleaseToolVerifies 唯一担保；
// 这里只覆盖 CLI 目录边界（-out 与安装器目录关系）本身。
func TestRunRejectsMismatchedOutputDirAndDefaultsToInstallerDir(t *testing.T) {
	_, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	t.Setenv("MYGO_UPDATER_PRIVATE_KEY", base64.StdEncoding.EncodeToString(priv))
	dir := t.TempDir()
	installer := writeFrameworkFixture(t, dir, "1.6.0")
	otherDir := t.TempDir()
	err = run(installer, "1.6.0", otherDir)
	if err == nil || !strings.Contains(err.Error(), "必须与安装器所在目录") {
		t.Fatalf("-out 与安装器目录不一致必须拒绝，实际错误：%v", err)
	}
	if _, statErr := os.Stat(filepath.Join(otherDir, "kacha-setup-1.6.0-amd64.exe.sig")); !os.IsNotExist(statErr) {
		t.Fatalf("-out 不一致时不应往 -out 写 .sig")
	}

	// out="" 时默认到安装器所在目录找框架归档：删掉归档后报缺归档（而非报安装器目录找不到）。
	if err := os.Remove(filepath.Join(dir, "kacha-1.6.0-windows-amd64.tar.gz")); err != nil {
		t.Fatalf("Remove archive: %v", err)
	}
	err = run(installer, "1.6.0", "")
	if err == nil || !strings.Contains(err.Error(), "kacha-1.6.0-windows-amd64.tar.gz") {
		t.Fatalf("默认输出目录应从安装器目录读取框架归档并报缺归档，实际错误：%v", err)
	}
	if _, statErr := os.Stat(installer + ".sig"); !os.IsNotExist(statErr) {
		t.Fatalf("前置检查失败时不应写出 .sig")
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
			installer := writeFrameworkFixture(t, dir, "1.6.0")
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
	installer := writeFrameworkFixture(t, dir, "1.6.0")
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
	_ = writeFrameworkFixture(t, dir, "1.6.0")
	wrong := filepath.Join(dir, "wrong-name.exe")
	_ = os.WriteFile(wrong, []byte("x"), 0o644)
	if err := run(wrong, "1.6.0", dir); err == nil {
		t.Fatalf("安装器文件名不对时必须失败")
	}
}
