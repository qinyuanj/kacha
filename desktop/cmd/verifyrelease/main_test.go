package main

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

type fixtureBundle struct {
	dir           string
	version       string
	pub           ed25519.PublicKey
	priv          ed25519.PrivateKey
	keyText       string
	installerName string
	sigName       string
	archiveName   string
	descName      string
	changelogPath string
	installerData []byte
	archiveData   []byte
}

func signArchiveStatement(priv ed25519.PrivateKey, app, kind, target, version, from string, archiveDigest []byte) string {
	stmt := fmt.Sprintf(
		"mygo-update-file-2\napp %s\nkind %s\ntarget %s\nversion %s\nfrom %s\nsha256 %x\n",
		app, kind, target, version, from, archiveDigest,
	)
	return base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte(stmt)))
}

func writeChecksums(t *testing.T, dir string, names []string) {
	t.Helper()
	sorted := append([]string(nil), names...)
	slices.Sort(sorted)
	var b strings.Builder
	for _, name := range sorted {
		data, err := os.ReadFile(filepath.Join(dir, name))
		if err != nil {
			t.Fatalf("ReadFile %s: %v", name, err)
		}
		sum := sha256.Sum256(data)
		fmt.Fprintf(&b, "%s  %s\n", hex.EncodeToString(sum[:]), name)
	}
	if err := os.WriteFile(filepath.Join(dir, "SHA256SUMS"), []byte(b.String()), 0o644); err != nil {
		t.Fatalf("WriteFile SHA256SUMS: %v", err)
	}
}

func newValidFixture(t *testing.T, version string) fixtureBundle {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	dir := t.TempDir()
	fb := fixtureBundle{
		dir:           dir,
		version:       version,
		pub:           pub,
		priv:          priv,
		keyText:       base64.StdEncoding.EncodeToString(pub),
		installerName: "kacha-setup-" + version + "-amd64.exe",
		sigName:       "kacha-setup-" + version + "-amd64.exe.sig",
		archiveName:   "kacha-" + version + "-windows-amd64.tar.gz",
		descName:      "update-windows-amd64.json",
		changelogPath: filepath.Join(t.TempDir(), "updater-changelog.md"),
		installerData: []byte("NSIS 安装器字节"),
		archiveData:   []byte("MyGo tar.gz 归档字节"),
	}
	if err := os.WriteFile(fb.changelogPath, []byte("## "+version+"\n\n### 新增\n\n- 支持五件套双验签。\n"), 0o644); err != nil {
		t.Fatalf("WriteFile changelog: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, fb.installerName), fb.installerData, 0o644); err != nil {
		t.Fatalf("WriteFile installer: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, fb.archiveName), fb.archiveData, 0o644); err != nil {
		t.Fatalf("WriteFile archive: %v", err)
	}
	pkgSum := sha256.Sum256(fb.installerData)
	pkgSig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, pkgSum[:]))
	if err := os.WriteFile(filepath.Join(dir, fb.sigName), []byte(pkgSig+"\n"), 0o644); err != nil {
		t.Fatalf("WriteFile sig: %v", err)
	}
	archSum := sha256.Sum256(fb.archiveData)
	archSig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, archSum[:]))
	archSig2 := signArchiveStatement(priv, "app.kacha.desktop", "archive", "windows-amd64", version, "", archSum[:])
	fb.writeManifestAndSums(t, map[string]any{
		"version":    version,
		"url":        "https://updates.kacha.invalid/updates/" + fb.archiveName,
		"size":       len(fb.archiveData),
		"signature":  archSig,
		"signature2": archSig2,
		"notes":      "### 新增\n\n- 支持五件套双验签。",
	})
	return fb
}

func (fb fixtureBundle) writeManifestAndSums(t *testing.T, manifest map[string]any) {
	t.Helper()
	raw, err := json.MarshalIndent(manifest, "", "  ")
	if err != nil {
		t.Fatalf("Marshal: %v", err)
	}
	if err := os.WriteFile(filepath.Join(fb.dir, fb.descName), append(raw, '\n'), 0o644); err != nil {
		t.Fatalf("WriteFile manifest: %v", err)
	}
	writeChecksums(t, fb.dir, []string{fb.archiveName, fb.descName, fb.installerName, fb.sigName})
}

func TestVerifyReleaseDirAcceptsValidFiveAssetBundle(t *testing.T) {
	fb := newValidFixture(t, "1.9.7")
	if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err != nil {
		t.Fatalf("合法五件套必须验过：%v", err)
	}
	// 不传 -changelog 与 -version 时也应基于目录自检通过。
	if err := verifyReleaseDir(fb.keyText, fb.dir, "", ""); err != nil {
		t.Fatalf("合法五件套不带外部 changelog 时也必须验过：%v", err)
	}
}

func TestVerifyReleaseDirRejectsMissingEmptyOrBadChecksums(t *testing.T) {
	files := []string{
		"kacha-1.9.7-windows-amd64.tar.gz",
		"update-windows-amd64.json",
		"kacha-setup-1.9.7-amd64.exe",
		"kacha-setup-1.9.7-amd64.exe.sig",
		"SHA256SUMS",
	}
	for _, name := range files {
		t.Run("missing_"+name, func(t *testing.T) {
			fb := newValidFixture(t, "1.9.7")
			_ = os.Remove(filepath.Join(fb.dir, name))
			if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err == nil {
				t.Fatalf("缺少 %s 时必须拒绝", name)
			}
		})
		t.Run("empty_"+name, func(t *testing.T) {
			fb := newValidFixture(t, "1.9.7")
			_ = os.WriteFile(filepath.Join(fb.dir, name), nil, 0o644)
			if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err == nil {
				t.Fatalf("%s 为空时必须拒绝", name)
			}
		})
	}

	t.Run("extra_checksum_entry", func(t *testing.T) {
		fb := newValidFixture(t, "1.9.7")
		p := filepath.Join(fb.dir, "SHA256SUMS")
		old, _ := os.ReadFile(p)
		extra := strings.Repeat("a", 64) + "  extra.bin\n"
		_ = os.WriteFile(p, append(old, []byte(extra)...), 0o644)
		if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err == nil {
			t.Fatalf("SHA256SUMS 有多余条目时必须拒绝")
		}
	})

	t.Run("checksum_mismatch", func(t *testing.T) {
		fb := newValidFixture(t, "1.9.7")
		p := filepath.Join(fb.dir, "SHA256SUMS")
		old, _ := os.ReadFile(p)
		tampered := strings.Replace(string(old), "  "+fb.archiveName, "  "+fb.archiveName, 1)
		lines := strings.Split(strings.TrimSpace(tampered), "\n")
		for i, line := range lines {
			if strings.HasSuffix(line, "  "+fb.archiveName) {
				lines[i] = strings.Repeat("0", 64) + "  " + fb.archiveName
			}
		}
		_ = os.WriteFile(p, []byte(strings.Join(lines, "\n")+"\n"), 0o644)
		if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err == nil {
			t.Fatalf("SHA256SUMS 哈希不符时必须拒绝")
		}
	})
}

func TestVerifyReleaseDirRejectsInstallerAndSignature2Tampering(t *testing.T) {
	_, otherPriv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatal(err)
	}

	t.Run("installer_sig_wrong_key", func(t *testing.T) {
		fb := newValidFixture(t, "1.9.7")
		sum := sha256.Sum256(fb.installerData)
		badSig := base64.StdEncoding.EncodeToString(ed25519.Sign(otherPriv, sum[:]))
		_ = os.WriteFile(filepath.Join(fb.dir, fb.sigName), []byte(badSig+"\n"), 0o644)
		writeChecksums(t, fb.dir, []string{fb.archiveName, fb.descName, fb.installerName, fb.sigName})
		if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err == nil {
			t.Fatalf("安装器 .exe.sig 用错私钥签名时必须拒绝")
		}
	})

	t.Run("installer_bytes_tampered_even_with_updated_checksums", func(t *testing.T) {
		fb := newValidFixture(t, "1.9.7")
		_ = os.WriteFile(filepath.Join(fb.dir, fb.installerName), []byte("被篡改的 NSIS 安装器字节"), 0o644)
		writeChecksums(t, fb.dir, []string{fb.archiveName, fb.descName, fb.installerName, fb.sigName})
		if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err == nil {
			t.Fatalf("安装器字节被篡改时即便 SHA256SUMS 更新也必须因 .exe.sig 拒绝")
		}
	})

	t.Run("archive_bytes_tampered_even_with_updated_size_and_checksums", func(t *testing.T) {
		fb := newValidFixture(t, "1.9.7")
		tamperedArchive := []byte("被篡改的归档字节!")
		_ = os.WriteFile(filepath.Join(fb.dir, fb.archiveName), tamperedArchive, 0o644)
		origSum := sha256.Sum256(fb.archiveData)
		fb.writeManifestAndSums(t, map[string]any{
			"version":    fb.version,
			"url":        "https://updates.kacha.invalid/updates/" + fb.archiveName,
			"size":       len(tamperedArchive),
			"signature2": signArchiveStatement(fb.priv, "app.kacha.desktop", "archive", "windows-amd64", fb.version, "", origSum[:]),
			"notes":      "### 新增\n\n- 支持五件套双验签。",
		})
		if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err == nil {
			t.Fatalf("归档字节被篡改时即便 size 与 SHA256SUMS 更新也必须因 signature2 拒绝")
		}
	})

	t.Run("no_builtin_key", func(t *testing.T) {
		fb := newValidFixture(t, "1.9.7")
		if err := verifyReleaseDir("", fb.dir, fb.version, fb.changelogPath); err == nil {
			t.Fatalf("没有内置公钥时必须拒绝")
		}
	})

	sig2Cases := []struct {
		name string
		sig2 func(fb fixtureBundle, digest []byte) string
	}{
		{"wrong_app", func(fb fixtureBundle, d []byte) string {
			return signArchiveStatement(fb.priv, "com.other.app", "archive", "windows-amd64", fb.version, "", d)
		}},
		{"wrong_kind", func(fb fixtureBundle, d []byte) string {
			return signArchiveStatement(fb.priv, "app.kacha.desktop", "delta", "windows-amd64", fb.version, "", d)
		}},
		{"wrong_target", func(fb fixtureBundle, d []byte) string {
			return signArchiveStatement(fb.priv, "app.kacha.desktop", "archive", "darwin-arm64", fb.version, "", d)
		}},
		{"wrong_version", func(fb fixtureBundle, d []byte) string {
			return signArchiveStatement(fb.priv, "app.kacha.desktop", "archive", "windows-amd64", "1.9.8", "", d)
		}},
		{"non_empty_from", func(fb fixtureBundle, d []byte) string {
			return signArchiveStatement(fb.priv, "app.kacha.desktop", "archive", "windows-amd64", fb.version, "1.9.6", d)
		}},
		{"wrong_digest", func(fb fixtureBundle, _ []byte) string {
			other := sha256.Sum256([]byte("other archive"))
			return signArchiveStatement(fb.priv, "app.kacha.desktop", "archive", "windows-amd64", fb.version, "", other[:])
		}},
		{"wrong_key", func(fb fixtureBundle, d []byte) string {
			return signArchiveStatement(otherPriv, "app.kacha.desktop", "archive", "windows-amd64", fb.version, "", d)
		}},
		{"empty_signature2", func(_ fixtureBundle, _ []byte) string { return "" }},
	}

	for _, tc := range sig2Cases {
		t.Run("sig2_"+tc.name, func(t *testing.T) {
			fb := newValidFixture(t, "1.9.7")
			archSum := sha256.Sum256(fb.archiveData)
			fb.writeManifestAndSums(t, map[string]any{
				"version":    fb.version,
				"url":        "https://updates.kacha.invalid/updates/" + fb.archiveName,
				"size":       len(fb.archiveData),
				"signature2": tc.sig2(fb, archSum[:]),
				"notes":      "### 新增\n\n- 支持五件套双验签。",
			})
			if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err == nil {
				t.Fatalf("signature2 异常（%s）时必须拒绝", tc.name)
			}
		})
	}
}

func TestVerifyReleaseDirValidatesNotesAndDerivedHeading(t *testing.T) {
	t.Run("legacy_h1_notes_rejected", func(t *testing.T) {
		fb := newValidFixture(t, "1.9.7")
		archSum := sha256.Sum256(fb.archiveData)
		fb.writeManifestAndSums(t, map[string]any{
			"version":    fb.version,
			"url":        "https://updates.kacha.invalid/updates/" + fb.archiveName,
			"size":       len(fb.archiveData),
			"signature2": signArchiveStatement(fb.priv, "app.kacha.desktop", "archive", "windows-amd64", fb.version, "", archSum[:]),
			"notes":      "# 1.9.7\n\n## 新增\n\n- 旧一级标题格式。",
		})
		if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, ""); err == nil {
			t.Fatalf("一级标题旧格式说明必须被拒绝")
		}
	})

	t.Run("heading_only_notes_rejected", func(t *testing.T) {
		fb := newValidFixture(t, "1.9.7")
		archSum := sha256.Sum256(fb.archiveData)
		fb.writeManifestAndSums(t, map[string]any{
			"version":    fb.version,
			"url":        "https://updates.kacha.invalid/updates/" + fb.archiveName,
			"size":       len(fb.archiveData),
			"signature2": signArchiveStatement(fb.priv, "app.kacha.desktop", "archive", "windows-amd64", fb.version, "", archSum[:]),
			"notes":      "## 1.9.7",
		})
		if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, ""); err == nil {
			t.Fatalf("仅有 ## 版本标题无正文时必须拒绝")
		}
	})

	t.Run("derived_changelog_missing_h2_version_rejected", func(t *testing.T) {
		fb := newValidFixture(t, "1.9.7")
		_ = os.WriteFile(fb.changelogPath, []byte("## 1.9.6\n\n### 新增\n\n- 错版本。\n"), 0o644)
		if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err == nil {
			t.Fatalf("派生说明缺少 ## 1.9.7 标题时必须拒绝")
		}
	})

	t.Run("manifest_notes_drift_from_derived_changelog_rejected", func(t *testing.T) {
		fb := newValidFixture(t, "1.9.7")
		_ = os.WriteFile(fb.changelogPath, []byte("## 1.9.7\n\n### 新增\n\n- 另一段说明。\n"), 0o644)
		if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err == nil {
			t.Fatalf("更新描述 notes 与派生说明不一致时必须拒绝")
		}
	})
}

// 内置公钥为空：拒绝，并且文案要给出下一步——把私钥推导出的公钥写进内置公钥文件。
func TestCheckPrivateKeyRefusesWithoutBuiltinKey(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	publicText, err := checkPrivateKey(base64.StdEncoding.EncodeToString(priv), "")
	if err == nil {
		t.Fatalf("内置公钥为空时必须拒绝：否则构建出的客户端没有可信发布者")
	}
	if want := base64.StdEncoding.EncodeToString(pub); publicText != want {
		t.Fatalf("推导出的公钥 = %q，期望 %q", publicText, want)
	}
	if !strings.Contains(err.Error(), publicText) || !strings.Contains(err.Error(), "publisher_key.txt") {
		t.Fatalf("失败文案要给出该写入的公钥与文件：%v", err)
	}
}

// 私钥与内置公钥不是一对：拒绝，并同时给出两边公钥，让人能判断该换哪一边。
func TestCheckPrivateKeyRefusesMismatch(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	otherPub, _, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	publicText, err := checkPrivateKey(base64.StdEncoding.EncodeToString(priv), base64.StdEncoding.EncodeToString(otherPub))
	if err == nil {
		t.Fatalf("私钥与内置公钥不是一对时必须拒绝")
	}
	if want := base64.StdEncoding.EncodeToString(pub); publicText != want {
		t.Fatalf("推导出的公钥 = %q，期望 %q", publicText, want)
	}
	if strings.Contains(err.Error(), base64.StdEncoding.EncodeToString(priv)) {
		t.Fatalf("失败文案泄漏了私钥")
	}
	for _, want := range []string{publicText, base64.StdEncoding.EncodeToString(otherPub), "publisher_key.txt"} {
		if !strings.Contains(err.Error(), want) {
			t.Fatalf("失败文案缺 %q：%v", want, err)
		}
	}
}

// 配对成功：通过并回显配对的公钥，构建可以开始。
func TestCheckPrivateKeyAcceptsMatchingPair(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	publicText, err := checkPrivateKey(base64.StdEncoding.EncodeToString(priv), base64.StdEncoding.EncodeToString(pub))
	if err != nil {
		t.Fatalf("配对的私钥与公钥必须通过：%v", err)
	}
	if want := base64.StdEncoding.EncodeToString(pub); publicText != want {
		t.Fatalf("公钥 = %q，期望 %q", publicText, want)
	}
}

// 没有私钥：拒绝，并指出私钥只从环境变量来、不要写进仓库或命令行。
func TestCheckPrivateKeyRefusesUnsetPrivateKey(t *testing.T) {
	t.Setenv("MYGO_UPDATER_PRIVATE_KEY", "")
	builtin := base64.StdEncoding.EncodeToString(make([]byte, ed25519.PublicKeySize))
	if _, err := checkPrivateKey(os.Getenv("MYGO_UPDATER_PRIVATE_KEY"), builtin); err == nil {
		t.Fatalf("没有私钥时必须拒绝")
	} else if !strings.Contains(err.Error(), "MYGO_UPDATER_PRIVATE_KEY") {
		t.Fatalf("失败文案要指向环境变量：%v", err)
	}
}
