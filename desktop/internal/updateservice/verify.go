package updateservice

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"errors"
	"fmt"
	"strings"
)

var ErrBadSignature = errors.New("updateservice: the package is not signed by the publisher")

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

func sameSignature(descriptor, asset string) error {
	a := strings.TrimSpace(descriptor)
	b := strings.TrimSpace(asset)
	if a == "" || b == "" || a != b {
		return fmt.Errorf("描述里的签名与 .sig 附件不一致")
	}
	return nil
}
