package updateservice

import (
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"testing"
)

// ReleaseURL 是手动下载入口，格式钉死为 Gitea tag 发布页（独立于实现手写期望值）。
func TestReleaseURLPointsToVersionTagPage(t *testing.T) {
	got := ReleaseURL("http://lzxsvn:3000/", "qinyuanj/kacha-cd", "1.9.7")
	want := "http://lzxsvn:3000/qinyuanj/kacha-cd/releases/tag/v1.9.7"
	if got != want {
		t.Fatalf("ReleaseURL = %q, want %q", got, want)
	}
}

func TestVerifyRejectsHashInPlaceOfSignature(t *testing.T) {
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha256.Sum256([]byte("pkg"))
	// 真实 Ed25519 签名通过；把摘要或 hex 摘要在代签名位置时拒绝。
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(priv, sum[:]))
	if err := Verify(pub, sum[:], sig); err != nil {
		t.Fatalf("真实签名必须验过：%v", err)
	}
	if err := Verify(pub, sum[:], base64.StdEncoding.EncodeToString(sum[:])); err == nil {
		t.Fatal("哈希不能冒充签名")
	}
	if err := Verify(pub, sum[:], hex.EncodeToString([]byte(sig))); err == nil {
		t.Fatal("签名必须是标准 base64，不是 hex")
	}
}

func TestParsePublicKeyRejectsBadInput(t *testing.T) {
	for _, text := range []string{"", "not-base64", "AA==", hex.EncodeToString(make([]byte, 20))} {
		if _, err := ParsePublicKey(text); err == nil {
			t.Fatalf("坏公钥 %q 必须拒绝", text)
		}
	}
}
