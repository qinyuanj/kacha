package updateservice

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// signStatementLiteral 在测试侧按协议字面格式独立构造声明（不复用被测 archiveStatement，防止自证）。
func signStatementLiteral(priv ed25519.PrivateKey, app, kind, target, version, from, hexDigest string) string {
	stmt := fmt.Sprintf(
		"mygo-update-file-2\napp %s\nkind %s\ntarget %s\nversion %s\nfrom %s\nsha256 %s\n",
		app, kind, target, version, from, hexDigest,
	)
	return base64.StdEncoding.EncodeToString(ed25519.Sign(priv, []byte(stmt)))
}

func TestArchiveStatementMatchesMyGoWireFormatByteForByte(t *testing.T) {
	// "hello" 的 SHA-256 十六进制是公开已知常量（独立期望值）。
	knownHex := "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
	sum := sha256.Sum256([]byte("hello"))
	got := string(archiveStatement("1.6.0", sum[:]))
	want := "mygo-update-file-2\n" +
		"app app.kacha.desktop\n" +
		"kind archive\n" +
		"target windows-amd64\n" +
		"version 1.6.0\n" +
		"from \n" +
		"sha256 " + knownHex + "\n"
	if got != want {
		t.Fatalf("archiveStatement =\n%q\nwant =\n%q", got, want)
	}
}

func TestVerifyArchiveFileAcceptsRealEd25519Signature2AndRejectsTampering(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	otherPub, otherPriv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	archive := []byte("真实 .tar.gz 归档字节内容：Kacha windows-amd64")
	sum := sha256.Sum256(archive)
	hexSum := fmt.Sprintf("%x", sum[:])
	goodSig := signStatementLiteral(priv, "app.kacha.desktop", "archive", "windows-amd64", "1.6.0", "", hexSum)

	dir := t.TempDir()
	goodPath := filepath.Join(dir, "good.tar.gz")
	if err := os.WriteFile(goodPath, archive, 0o644); err != nil {
		t.Fatal(err)
	}

	if err := verifyArchiveFile(goodPath, int64(len(archive)), "1.6.0", pub, goodSig); err != nil {
		t.Fatalf("合法归档与 signature2 必须预验通过：%v", err)
	}
	if err := verifySignature2(pub, "1.6.0", sum[:], goodSig); err != nil {
		t.Fatalf("verifySignature2 合法签名必须验过：%v", err)
	}

	cases := []struct {
		name string
		sig  string
		ver  string
	}{
		{"wrong_app_declaration", signStatementLiteral(priv, "com.other.app", "archive", "windows-amd64", "1.6.0", "", hexSum), "1.6.0"},
		{"wrong_kind_delta", signStatementLiteral(priv, "app.kacha.desktop", "delta", "windows-amd64", "1.6.0", "", hexSum), "1.6.0"},
		{"wrong_target", signStatementLiteral(priv, "app.kacha.desktop", "archive", "darwin-arm64", "1.6.0", "", hexSum), "1.6.0"},
		{"wrong_version_field", signStatementLiteral(priv, "app.kacha.desktop", "archive", "windows-amd64", "1.6.1", "", hexSum), "1.6.0"},
		{"target_version_mismatch", signStatementLiteral(priv, "app.kacha.desktop", "archive", "windows-amd64", "1.6.0", "", hexSum), "1.6.1"},
		{"non_empty_from_field", signStatementLiteral(priv, "app.kacha.desktop", "archive", "windows-amd64", "1.6.0", "1.5.0", hexSum), "1.6.0"},
		{"digest_of_other_bytes", signStatementLiteral(priv, "app.kacha.desktop", "archive", "windows-amd64", "1.6.0", "", fmt.Sprintf("%x", sha256.Sum256([]byte("别的字节")))), "1.6.0"},
		{"signed_by_other_private_key", signStatementLiteral(otherPriv, "app.kacha.desktop", "archive", "windows-amd64", "1.6.0", "", hexSum), "1.6.0"},
		{"empty_signature2", "", "1.6.0"},
		{"garbage_base64_signature2", "!!!not-base64!!!", "1.6.0"},
		{"short_signature_bytes", base64.StdEncoding.EncodeToString([]byte("too short")), "1.6.0"},
		{"trailing_newline_in_signature2", goodSig + "\n", "1.6.0"},
		{"leading_space_in_signature2", " " + goodSig, "1.6.0"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if err := verifyArchiveFile(goodPath, int64(len(archive)), tc.ver, pub, tc.sig); err == nil {
				t.Fatalf("%s 必须拒绝进入 ready，但验签通过了", tc.name)
			}
		})
	}

	// 错公钥（用另一把公钥验真签名）必须失败。
	if err := verifyArchiveFile(goodPath, int64(len(archive)), "1.6.0", otherPub, goodSig); err == nil {
		t.Fatal("错公钥验签必须失败")
	}
	// 私钥当作公钥传入、坏 base64 公钥也不许 panic。
	if err := verifyArchiveFile(goodPath, int64(len(archive)), "1.6.0", ed25519.PublicKey(make([]byte, 5)), goodSig); err == nil {
		t.Fatal("非法长度公钥必须失败")
	}

	// 归档字节被篡改（大小不变）：sha256 变化 -> 原 signature2 必须验不过。
	tampered := append([]byte(nil), archive...)
	tampered[len(tampered)/2] ^= 0x40
	tamperedPath := filepath.Join(dir, "tampered.tar.gz")
	if err := os.WriteFile(tamperedPath, tampered, 0o644); err != nil {
		t.Fatal(err)
	}
	if err := verifyArchiveFile(tamperedPath, int64(len(archive)), "1.6.0", pub, goodSig); err == nil {
		t.Fatal("篡改归档字节必须验签失败")
	}

	// 截断与超长文件：大小不符必须拒绝，且 message 说明原因。
	truncatedPath := filepath.Join(dir, "truncated.tar.gz")
	if err := os.WriteFile(truncatedPath, archive[:len(archive)-7], 0o644); err != nil {
		t.Fatal(err)
	}
	overlongPath := filepath.Join(dir, "overlong.tar.gz")
	if err := os.WriteFile(overlongPath, append(append([]byte(nil), archive...), 0x00), 0o644); err != nil {
		t.Fatal(err)
	}
	for _, path := range []string{truncatedPath, overlongPath} {
		err := verifyArchiveFile(path, int64(len(archive)), "1.6.0", pub, goodSig)
		if err == nil || !strings.Contains(err.Error(), "大小") {
			t.Fatalf("大小不符（%s）应报大小错误，got %v", filepath.Base(path), err)
		}
	}

	// 文件不存在：明确报错。
	if err := verifyArchiveFile(filepath.Join(dir, "missing.tar.gz"), int64(len(archive)), "1.6.0", pub, goodSig); err == nil {
		t.Fatal("缓存文件不存在必须失败")
	}
}
