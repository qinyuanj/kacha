package updateservice

import (
	"crypto/ed25519"
	"crypto/sha256"
	_ "embed"
	"encoding/base64"
	"errors"
	"strings"
)

var ErrBadSignature = errors.New("updateservice: the package is not signed by the publisher")

//go:embed publisher_key.txt
var publisherKeyFile string

// PublisherKey 返回编进客户端的内置发布者公钥（base64，取第一条非空非注释行）。
func PublisherKey() string {
	for _, line := range strings.Split(publisherKeyFile, "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		return line
	}
	return ""
}

func ParsePublicKey(text string) (ed25519.PublicKey, error) {
	b, err := base64.StdEncoding.DecodeString(strings.TrimSpace(text))
	if err != nil || len(b) != ed25519.PublicKeySize {
		return nil, errors.New("invalid publisher public key")
	}
	return ed25519.PublicKey(b), nil
}

func Verify(key ed25519.PublicKey, digest []byte, signature string) error {
	if len(key) != ed25519.PublicKeySize {
		return ErrBadSignature
	}
	sig, err := base64.StdEncoding.DecodeString(strings.TrimSpace(signature))
	if err != nil || len(sig) != ed25519.SignatureSize {
		return ErrBadSignature
	}
	if len(digest) != sha256.Size || !ed25519.Verify(key, digest, sig) {
		return ErrBadSignature
	}
	return nil
}
