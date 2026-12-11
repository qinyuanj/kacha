//go:build !windows

package gateway

type credentialStore interface {
	Load() (string, error)
	Save(secret string) error
	Delete() error
}

type unsupportedStore struct{}

func newCredentialStore(string) credentialStore { return unsupportedStore{} }
func (unsupportedStore) Load() (string, error)  { return "", nil }
func (unsupportedStore) Save(string) error      { return ErrUnsupported }
func (unsupportedStore) Delete() error          { return ErrUnsupported }
