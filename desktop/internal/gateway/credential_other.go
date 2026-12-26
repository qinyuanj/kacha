//go:build !windows

package gateway

type credentialStore interface {
	Load() (string, error)
	Save(secret string) error
	Delete() error
}

type unsupportedStore struct{}

func newCredentialStore(string) credentialStore         { return unsupportedStore{} }
func protectCredentialBytes(string) ([]byte, error)     { return nil, ErrUnsupported }
func (unsupportedStore) Load() (string, error)          { return "", nil }
func (unsupportedStore) Save(string) error              { return ErrUnsupported }
func (unsupportedStore) Delete() error                  { return ErrUnsupported }
