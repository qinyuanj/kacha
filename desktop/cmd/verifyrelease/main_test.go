package main

import (
	"bytes"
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

	"github.com/qinyuanj/kacha/desktop/internal/updateservice"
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
	// -version 可省略（由描述推导并绑定版本化归档名），但发布验签必须绑定 -changelog 派生说明。
	if err := verifyReleaseDir(fb.keyText, fb.dir, "", fb.changelogPath); err != nil {
		t.Fatalf("合法五件套省略 -version 时必须验过：%v", err)
	}
	if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, ""); err == nil {
		t.Fatalf("发布验签省略派生说明 -changelog 时必须拒绝，不能降级为只看形状")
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
		{"trailing_space_signature2", func(fb fixtureBundle, d []byte) string {
			return signArchiveStatement(fb.priv, "app.kacha.desktop", "archive", "windows-amd64", fb.version, "", d) + " "
		}},
		{"trailing_newline_signature2", func(fb fixtureBundle, d []byte) string {
			return signArchiveStatement(fb.priv, "app.kacha.desktop", "archive", "windows-amd64", fb.version, "", d) + "\n"
		}},
		{"leading_space_signature2", func(fb fixtureBundle, d []byte) string {
			return " " + signArchiveStatement(fb.priv, "app.kacha.desktop", "archive", "windows-amd64", fb.version, "", d)
		}},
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
			} else if !strings.Contains(err.Error(), "signature2") {
				t.Fatalf("signature2 负例（%s）必须真实命中 signature2 校验而非其他原因：%v", tc.name, err)
			}
		})
	}

	for _, tc := range []struct {
		name string
		raw  func(good string) string
	}{
		{"trailing_space", func(good string) string { return good + " \n" }},
		{"crlf_line_ending", func(good string) string { return good + "\r\n" }},
		{"bare_cr_line_ending", func(good string) string { return good + "\r" }},
		{"double_lf_line_ending", func(good string) string { return good + "\n\n" }},
		{"missing_trailing_lf", func(good string) string { return good }},
	} {
		t.Run("installer_sig_"+tc.name+"_rejected", func(t *testing.T) {
			fb := newValidFixture(t, "1.9.7")
			sum := sha256.Sum256(fb.installerData)
			good := base64.StdEncoding.EncodeToString(ed25519.Sign(fb.priv, sum[:]))
			_ = os.WriteFile(filepath.Join(fb.dir, fb.sigName), []byte(tc.raw(good)), 0o644)
			writeChecksums(t, fb.dir, []string{fb.archiveName, fb.descName, fb.installerName, fb.sigName})
			if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err == nil {
				t.Fatalf(".exe.sig 非约定行尾（%s）时必须拒绝", tc.name)
			} else if !strings.Contains(err.Error(), ".sig") {
				t.Fatalf("应指向 .exe.sig 错误：%v", err)
			}
		})
	}
}

func writeRawManifestAndSums(t *testing.T, fb fixtureBundle, raw string) {
	t.Helper()
	if err := os.WriteFile(filepath.Join(fb.dir, fb.descName), []byte(raw), 0o644); err != nil {
		t.Fatalf("WriteFile raw manifest: %v", err)
	}
	writeChecksums(t, fb.dir, []string{fb.archiveName, fb.descName, fb.installerName, fb.sigName})
}

func TestVerifyReleaseDirUsesStrictJSONAlignedWithNativeUpdater(t *testing.T) {
	cases := map[string]func(compact string) string{
		"duplicate_version_key": func(compact string) string {
			return strings.Replace(compact, `"version":"`, `"version":"0.0.0","version":"`, 1)
		},
		"case_folded_Version_only": func(compact string) string {
			return strings.Replace(compact, `"version":`, `"Version":`, 1)
		},
		"case_folded_Version_extra": func(compact string) string {
			return `{"Version":"9.9.9",` + compact[1:]
		},
		"case_folded_URL_key": func(compact string) string {
			return strings.Replace(compact, `"url":`, `"URL":`, 1)
		},
		"unicode_folded_signature2": func(compact string) string {
			return `{"ſignature2":"AAAA",` + compact[1:]
		},
		"unknown_platform_key": func(compact string) string {
			return `{"platform":"windows-amd64",` + compact[1:]
		},
		"unknown_extra_key": func(compact string) string {
			return `{"extra":1,` + compact[1:]
		},
		"changelog_non_array_object": func(compact string) string {
			return `{"changelog":{"1.4.0":"x"},` + compact[1:]
		},
		"changelog_non_array_string": func(compact string) string {
			return `{"changelog":"bad",` + compact[1:]
		},
		"changelog_item_missing_notes": func(compact string) string {
			return `{"changelog":[{"version":"1.4.0"}],` + compact[1:]
		},
		"changelog_item_empty_version": func(compact string) string {
			return `{"changelog":[{"version":"","notes":"x"}],` + compact[1:]
		},
		"deltas_non_empty_array": func(compact string) string {
			return `{"deltas":[{"from":"1.9.6","url":"https://updates.kacha.invalid/a.tar.gz","size":10,"signature":"x"}],` + compact[1:]
		},
		"deltas_non_array_string": func(compact string) string {
			return `{"deltas":"none",` + compact[1:]
		},
		"appImage_non_null": func(compact string) string {
			return `{"appImage":{"url":"https://updates.kacha.invalid/a","size":1,"signature":"x"},` + compact[1:]
		},
		"changelog_non_empty_history": func(compact string) string {
			return `{"changelog":[{"version":"1.4.0","notes":"- 旧版本说明"}],` + compact[1:]
		},
		"date_offset_non_utc": func(compact string) string {
			return `{"date":"2026-12-24T14:35:00+08:00",` + compact[1:]
		},
		"date_plus_zero_offset": func(compact string) string {
			return `{"date":"2026-12-24T14:35:00+00:00",` + compact[1:]
		},
		"date_fractional_seconds": func(compact string) string {
			return `{"date":"2026-12-24T14:35:00.123Z",` + compact[1:]
		},
		"date_space_separator": func(compact string) string {
			return `{"date":"2026-12-24 14:35:00Z",` + compact[1:]
		},
		"date_invalid_text": func(compact string) string {
			return `{"date":"not-a-date",` + compact[1:]
		},
	}
	for name, makeRaw := range cases {
		t.Run(name, func(t *testing.T) {
			fb := newValidFixture(t, "1.9.7")
			raw0, err := os.ReadFile(filepath.Join(fb.dir, fb.descName))
			if err != nil {
				t.Fatal(err)
			}
			compactJSON := string(raw0)
			var compactBuf bytes.Buffer
			if err := json.Compact(&compactBuf, raw0); err != nil {
				t.Fatal(err)
			}
			compactJSON = compactBuf.String()
			writeRawManifestAndSums(t, fb, makeRaw(compactJSON))
			err = verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath)
			if err == nil {
				t.Fatalf("严格 JSON 违规形态 %s 被放行了", name)
			}
			if !strings.Contains(err.Error(), "更新描述格式") {
				t.Fatalf("违规形态 %s 必须由严格 JSON/字段校验拒绝，而不是偶然因签名失败：%v", name, err)
			}
		})
	}
}

func TestVerifyReleaseDirBoundsDescriptorToClientLimit(t *testing.T) {
	limit := updateservice.MaxDescriptorBytes
	if limit <= 0 {
		t.Fatalf("MaxDescriptorBytes 必须为正")
	}

	fbExact := newValidFixture(t, "1.9.7")
	p, _ := os.ReadFile(filepath.Join(fbExact.dir, fbExact.descName))
	compact := strings.TrimSpace(string(p))
	// 恰好 1 MiB（用合法 JSON 尾随空白填充）允许通过。
	padded := compact + strings.Repeat(" ", limit-len(compact))
	writeRawManifestAndSums(t, fbExact, padded)
	if err := verifyReleaseDir(fbExact.keyText, fbExact.dir, fbExact.version, fbExact.changelogPath); err != nil {
		t.Fatalf("恰好 %d 字节的清单应通过体积上限：%v", limit, err)
	}

	// 超过 1 MiB 一字节即拒绝。
	fbOver := newValidFixture(t, "1.9.7")
	over := padded + " "
	writeRawManifestAndSums(t, fbOver, over)
	if err := verifyReleaseDir(fbOver.keyText, fbOver.dir, fbOver.version, fbOver.changelogPath); err == nil {
		t.Fatalf("超过 %d 字节上限的清单必须拒绝", limit)
	} else if !strings.Contains(err.Error(), "上限") && !strings.Contains(err.Error(), "大小") {
		t.Fatalf("超限错误应说明体积上限：%v", err)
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
		if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err == nil {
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
		if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err == nil {
			t.Fatalf("仅有 ## 版本标题无正文时必须拒绝")
		}
	})

	t.Run("notes_with_backfilled_version_heading_rejected", func(t *testing.T) {
		fb := newValidFixture(t, "1.9.7")
		archSum := sha256.Sum256(fb.archiveData)
		fb.writeManifestAndSums(t, map[string]any{
			"version":    fb.version,
			"url":        "https://updates.kacha.invalid/updates/" + fb.archiveName,
			"size":       len(fb.archiveData),
			"signature2": signArchiveStatement(fb.priv, "app.kacha.desktop", "archive", "windows-amd64", fb.version, "", archSum[:]),
			"notes":      "## 1.9.7\n\n### 新增\n\n- 支持五件套双验签。",
		})
		if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err == nil {
			t.Fatalf("MyGo 原生 notes 不含 ## <版本> 标题行，人工回填标题导致与派生正文不符时必须拒绝")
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

func TestVerifyReleaseDirChecksExpectedVersionSizeAndURL(t *testing.T) {
	t.Run("expected_version_mismatch", func(t *testing.T) {
		fb := newValidFixture(t, "1.9.7")
		if err := verifyReleaseDir(fb.keyText, fb.dir, "1.9.8", fb.changelogPath); err == nil {
			t.Fatalf("描述版本与 -version 期望不一致必须拒绝")
		}
	})
	t.Run("size_mismatch", func(t *testing.T) {
		fb := newValidFixture(t, "1.9.7")
		archSum := sha256.Sum256(fb.archiveData)
		fb.writeManifestAndSums(t, map[string]any{
			"version":    fb.version,
			"url":        "https://updates.kacha.invalid/updates/" + fb.archiveName,
			"size":       len(fb.archiveData) + 1,
			"signature2": signArchiveStatement(fb.priv, "app.kacha.desktop", "archive", "windows-amd64", fb.version, "", archSum[:]),
			"notes":      "### 新增\n\n- 支持五件套双验签。",
		})
		if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err == nil {
			t.Fatalf("描述 size 与归档字节数不符必须拒绝")
		}
	})
	t.Run("url_points_to_wrong_artifact", func(t *testing.T) {
		fb := newValidFixture(t, "1.9.7")
		archSum := sha256.Sum256(fb.archiveData)
		fb.writeManifestAndSums(t, map[string]any{
			"version":    fb.version,
			"url":        "https://updates.kacha.invalid/updates/kacha-1.9.6-windows-amd64.tar.gz",
			"size":       len(fb.archiveData),
			"signature2": signArchiveStatement(fb.priv, "app.kacha.desktop", "archive", "windows-amd64", fb.version, "", archSum[:]),
			"notes":      "### 新增\n\n- 支持五件套双验签。",
		})
		if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err == nil {
			t.Fatalf("描述 url 未指向当前版本归档必须拒绝")
		}
	})
}

func TestVerifyReleaseDirAcceptsMyGoCanonicalUTCDate(t *testing.T) {
	fb := newValidFixture(t, "1.9.7")
	archSum := sha256.Sum256(fb.archiveData)
	fb.writeManifestAndSums(t, map[string]any{
		"version":    fb.version,
		"date":       "2026-12-24T14:35:00Z",
		"url":        "https://updates.kacha.invalid/updates/" + fb.archiveName,
		"size":       len(fb.archiveData),
		"signature2": signArchiveStatement(fb.priv, "app.kacha.desktop", "archive", "windows-amd64", fb.version, "", archSum[:]),
		"notes":      "### 新增\n\n- 支持五件套双验签。",
	})
	if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err != nil {
		t.Fatalf("MyGo time.Now().UTC().Format(time.RFC3339) 输出必须验过：%v", err)
	}
}

func TestVerifyReleaseDirStrictSHA256SUMSEntries(t *testing.T) {
	for _, tc := range []struct {
		name string
		mod  func(sums string, names []string) string
	}{
		{"duplicate_entry", func(sums string, names []string) string {
			line := ""
			for _, l := range strings.Split(sums, "\n") {
				if strings.HasSuffix(l, "  "+names[0]) {
					line = l
				}
			}
			return sums + line + "\n"
		}},
		{"missing_entry", func(sums string, names []string) string {
			lines := []string{}
			for _, l := range strings.Split(sums, "\n") {
				if l != "" && !strings.HasSuffix(l, "  "+names[1]) {
					lines = append(lines, l)
				}
			}
			return strings.Join(lines, "\n") + "\n"
		}},
		{"uppercase_hex", func(sums string, names []string) string {
			lines := strings.Split(sums, "\n")
			for i, l := range lines {
				if strings.HasSuffix(l, "  "+names[0]) {
					lines[i] = strings.ToUpper(l[:64]) + l[64:]
				}
			}
			return strings.Join(lines, "\n")
		}},
		{"binary_star_separator", func(sums string, names []string) string {
			return strings.Replace(sums, "  "+names[0], " *"+names[0], 1)
		}},
		{"single_space_separator", func(sums string, names []string) string {
			return strings.Replace(sums, "  "+names[0], " "+names[0], 1)
		}},
	} {
		t.Run(tc.name, func(t *testing.T) {
			fb := newValidFixture(t, "1.9.7")
			p := filepath.Join(fb.dir, "SHA256SUMS")
			raw, _ := os.ReadFile(p)
			names := []string{fb.archiveName, fb.descName, fb.installerName, fb.sigName}
			_ = os.WriteFile(p, []byte(tc.mod(string(raw), names)), 0o644)
			if err := verifyReleaseDir(fb.keyText, fb.dir, fb.version, fb.changelogPath); err == nil {
				t.Fatalf("SHA256SUMS %s 必须拒绝", tc.name)
			} else if !strings.Contains(err.Error(), "SHA256SUMS") {
				t.Fatalf("错误应明确指向 SHA256SUMS：%v", err)
			}
		})
	}
}

func TestExtractH2SectionFollowsMyGoHeadingAndFenceSemantics(t *testing.T) {
	text := "前置说明\n\n```markdown\n## 9.9.9\n\n- 代码围栏里的标题不是版本节\n```\n\n## [1.9.7] (2026-12-24)\n\n### 新增\n\n- 带方括号与日期的标题。\n\n## 1.9.6\n\n### 修复\n\n- 上一版。\n"
	if fenced, ok := extractH2Section(text, "9.9.9"); ok || fenced != "" {
		t.Fatalf("代码围栏内的 ## 9.9.9 绝不能被当作版本节提取：ok=%v body=%q", ok, fenced)
	}
	if prev, ok := extractH2Section(text, "1.9.6"); !ok || prev != "### 修复\n\n- 上一版。" {
		t.Fatalf("围栏关闭后应继续解析到后续版本节 1.9.6：ok=%v body=%q", ok, prev)
	}
	body, ok := extractH2Section(text, "1.9.7")
	if !ok {
		t.Fatal("MyGo 支持 ## [1.9.7] 带方括号/后缀的标题")
	}
	want := "### 新增\n\n- 带方括号与日期的标题。"
	if body != want {
		t.Fatalf("sectionBody = %q, want %q", body, want)
	}
}

func TestVerifyDescriptorFileChecksMyGoFormatWithoutOtherAssets(t *testing.T) {
	validSig2 := base64.StdEncoding.EncodeToString(bytes.Repeat([]byte{0x2a}, ed25519.SignatureSize))
	valid := `{"version":"0.1.0","notes":"### 新增\n\n- 一条。","url":"https://updates.kacha.invalid/updates/kacha-0.1.0-windows-amd64.tar.gz","size":7,"signature2":"` + validSig2 + `"}` + "\n"
	legacy := `{"version":"0.1.0","platform":"windows-amd64","url":"http://lzxsvn:3000/qinyuanj/kacha-cd/releases/download/v0.1.0/kacha-setup-0.1.0-amd64.exe","size":7,"signature":"old"}`
	writeDesc := func(t *testing.T, content string) string {
		t.Helper()
		dir := t.TempDir()
		if err := os.WriteFile(filepath.Join(dir, "update-windows-amd64.json"), []byte(content), 0o644); err != nil {
			t.Fatalf("WriteFile descriptor: %v", err)
		}
		return dir
	}

	t.Run("valid_descriptor_alone_passes", func(t *testing.T) {
		dir := writeDesc(t, valid)
		m, _, err := verifyDescriptorFile(dir, "0.1.0")
		if err != nil {
			t.Fatalf("仅含合法 MyGo 描述（无其余四件套资产）应通过构建后描述检查：%v", err)
		}
		if m.Version != "0.1.0" || m.Signature2 != validSig2 {
			t.Fatalf("返回的描述内容不符：%+v", m)
		}
	})

	descriptorWithSig2 := func(sig2 string) string {
		raw, err := json.Marshal(map[string]any{
			"version":    "0.1.0",
			"url":        "https://updates.kacha.invalid/kacha-0.1.0-windows-amd64.tar.gz",
			"size":       7,
			"signature2": sig2,
		})
		if err != nil {
			t.Fatalf("Marshal descriptor: %v", err)
		}
		return string(raw)
	}
	for _, tc := range []struct {
		name    string
		content string
		version string
		want    string
	}{
		{"legacy_four_asset_descriptor", legacy, "0.1.0", "更新描述"},
		{"invalid_json", `{"version":`, "0.1.0", "JSON"},
		{"missing_signature2", `{"version":"0.1.0","url":"https://updates.kacha.invalid/kacha-0.1.0-windows-amd64.tar.gz","size":7}`, "0.1.0", "signature2"},
		{"short_signature2", descriptorWithSig2("c2ln"), "0.1.0", "signature2"},
		{"non_base64_signature2", descriptorWithSig2("not-base64!!"), "0.1.0", "signature2"},
		{"trailing_space_signature2", descriptorWithSig2(validSig2 + " "), "0.1.0", "signature2"},
		{"embedded_newline_signature2", descriptorWithSig2(validSig2[:40] + "\n" + validSig2[40:]), "0.1.0", "signature2"},
		{"wrong_version", valid, "0.2.0", "不一致"},
	} {
		t.Run(tc.name, func(t *testing.T) {
			dir := writeDesc(t, tc.content)
			if _, _, err := verifyDescriptorFile(dir, tc.version); err == nil {
				t.Fatalf("非法或非预期描述必须拒绝：%s", tc.name)
			} else if !strings.Contains(err.Error(), tc.want) {
				t.Fatalf("错误应包含 %q，实际：%v", tc.want, err)
			}
		})
	}
}

// #317 AC1：私钥 64 字节内部种子与尾部附带公钥不一致（或种子损坏）时，即使 PrivateKey.Public()
// 恰好等于内置公钥也必须拒绝——否则签名阶段才暴露失败，甚至构建出无法更新的客户端。
func TestCheckPrivateKeyRefusesCorruptedPrivateKeyMaterial(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("GenerateKey: %v", err)
	}
	_, otherPriv, err := ed25519.GenerateKey(nil)
	if err != nil {
		t.Fatalf("GenerateKey other: %v", err)
	}
	builtin := base64.StdEncoding.EncodeToString(pub)

	// 尾部恰好是内置公钥（旧实现 PrivateKey.Public() 检查会误判配对），但种子来自另一把私钥。
	mismatchedSeed := append(append([]byte(nil), otherPriv[:ed25519.SeedSize]...), pub...)
	// 尾部恰好是内置公钥，但原种子被翻转 1 位。
	corruptedSeed := append(ed25519.PrivateKey(nil), priv...)
	corruptedSeed[0] ^= 0x01
	// 尾部附带公钥本身被损坏。
	corruptedTail := append(ed25519.PrivateKey(nil), priv...)
	corruptedTail[ed25519.SeedSize] ^= 0x01

	for _, tc := range []struct {
		name    string
		priv    ed25519.PrivateKey
		builtin string
	}{
		{"seed_from_other_key_with_matching_public_tail", mismatchedSeed, builtin},
		{"corrupted_seed_byte", corruptedSeed, builtin},
		{"corrupted_attached_public_half", corruptedTail, base64.StdEncoding.EncodeToString(pub)},
	} {
		t.Run(tc.name, func(t *testing.T) {
			text := base64.StdEncoding.EncodeToString(tc.priv)
			_, err := checkPrivateKey(text, tc.builtin)
			if err == nil {
				t.Fatalf("内部不一致或损坏的私钥材料必须被拒绝")
			}
			if strings.Contains(err.Error(), text) {
				t.Fatalf("错误文案泄漏了私钥")
			}
		})
	}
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
