package updateservice

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"io"
	"os"

	"github.com/qinyuanj/kacha/internal/releaseasset"
)

// signature2 声明字段与 MyGo internal/update.File.Statement 同形（mygo-update-file-2）。
// 归档 kind 固定为 archive、from 为空（全量归档）、app 与 target 固定为 Kacha Windows 发布身份。
const (
	statementApp    = "app.kacha.desktop"
	statementKind   = "archive"
	statementTarget = releaseasset.Target
)

func archiveStatement(version string, digest []byte) []byte {
	return fmt.Appendf(nil, "mygo-update-file-2\napp %s\nkind %s\ntarget %s\nversion %s\nfrom %s\nsha256 %x\n",
		statementApp, statementKind, statementTarget, version, "", digest)
}

// VerifySignature2 用发布者公钥核对归档摘要的 mygo-update-file-2 签名（客户端与发布验签共用同一实现）。
func VerifySignature2(key ed25519.PublicKey, version string, digest []byte, signature2 string) error {
	return verifySignature2(key, version, digest, signature2)
}

// verifySignature2 用内置发布者公钥对 mygo-update-file-2 声明字节做 Ed25519 验签。
// 注意：MyGo SignFile 直接对声明文本字节 ed25519.Sign，而不是再取一次 sha256。
func verifySignature2(key ed25519.PublicKey, version string, digest []byte, signature2 string) error {
	if len(key) != ed25519.PublicKeySize || len(digest) != sha256.Size || version == "" {
		return ErrBadSignature
	}
	// 与发布门禁一致使用 canonical base64：拒绝首尾空白、内嵌换行或非零填充位。
	sig, err := base64.StdEncoding.Strict().DecodeString(signature2)
	if err != nil || len(sig) != ed25519.SignatureSize || base64.StdEncoding.EncodeToString(sig) != signature2 {
		return ErrBadSignature
	}
	if !ed25519.Verify(key, archiveStatement(version, digest), sig) {
		return ErrBadSignature
	}
	return nil
}

// verifyArchiveFile 从磁盘读取归档核对字节大小、SHA-256 摘要与 signature2，任一不符即拒绝。
func verifyArchiveFile(path string, size int64, version string, key ed25519.PublicKey, signature2 string) error {
	if size <= 0 || size > MaxPackageBytes {
		return fmt.Errorf("归档大小不合法：期望 %d 字节", size)
	}
	f, err := os.Open(path)
	if err != nil {
		return fmt.Errorf("打开更新归档失败：%w", err)
	}
	defer func() { _ = f.Close() }()

	info, err := f.Stat()
	if err != nil {
		return fmt.Errorf("读取归档属性失败：%w", err)
	}
	if info.Size() != size {
		return fmt.Errorf("归档大小不符：期望 %d 字节，实际 %d 字节", size, info.Size())
	}
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, size+1))
	if err != nil {
		return fmt.Errorf("读取更新归档失败：%w", err)
	}
	if n != size {
		return fmt.Errorf("归档大小不符：期望 %d 字节，实际读取 %d 字节", size, n)
	}
	if err := verifySignature2(key, version, h.Sum(nil), signature2); err != nil {
		return fmt.Errorf("signature2 验签失败：%w", err)
	}
	return nil
}
