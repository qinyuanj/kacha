package gateway

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
)

var sourcePrefixPattern = regexp.MustCompile(`^[a-z0-9]+(?:-[a-z0-9]+)*$`)

const sourceCredentialRevisionDomain = "kacha/source-credential-revision/v1"

func validateSourcePrefix(source string) error {
	if !sourcePrefixPattern.MatchString(source) {
		return fmt.Errorf("%w：只能由小写字母、数字和中划线组成", ErrInvalidSource)
	}
	return nil
}

// sourceCredentialRevision derives an opaque, domain-separated revision for a
// saved key. The raw key never crosses the bridge; an absent/empty key has an
// empty revision.
func sourceCredentialRevision(source, key string) string {
	if key == "" {
		return ""
	}
	h := sha256.New()
	_, _ = h.Write([]byte(sourceCredentialRevisionDomain))
	_, _ = h.Write([]byte{0})
	_, _ = h.Write([]byte(source))
	_, _ = h.Write([]byte{0})
	_, _ = h.Write([]byte(key))
	return hex.EncodeToString(h.Sum(nil))
}

func credentialPath(root, source string) (string, error) {
	if err := validateSourcePrefix(source); err != nil {
		return "", err
	}
	if source == DefaultSourcePrefix {
		return filepath.Join(root, keyFile), nil
	}
	name := source + ".protected"
	if !filepath.IsLocal(name) {
		name = "_" + name
	}
	return filepath.Join(root, credentialsDir, name), nil
}

// beginRootIO pins the current root for a short credential or path snapshot.
// Network I/O must never be performed while the returned release is held.
func (s *Service) beginRootIO() (string, func(), error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.moving() {
		return "", nil, ErrMoving
	}
	if s.roots == nil {
		return "", nil, errors.New("数据根未初始化")
	}
	root := strings.TrimSpace(s.roots.Current())
	if root == "" {
		return "", nil, errors.New("数据根未初始化")
	}
	s.ioInFlight++
	var once sync.Once
	release := func() {
		once.Do(func() {
			s.mu.Lock()
			s.ioInFlight--
			s.mu.Unlock()
		})
	}
	return filepath.Clean(root), release, nil
}

func (s *Service) loadSourceKey(source string) (string, error) {
	if err := validateSourcePrefix(source); err != nil {
		return "", err
	}
	s.credWriteMu.RLock()
	defer s.credWriteMu.RUnlock()
	root, release, err := s.beginRootIO()
	if err != nil {
		return "", err
	}
	defer release()
	path, err := credentialPath(root, source)
	if err != nil {
		return "", err
	}
	return newCredentialStore(path).Load()
}

// HasApiKey reports only whether a source has a decryptable non-empty key.
func (s *Service) HasApiKey(source string) (bool, error) {
	key, err := s.loadSourceKey(source)
	if err != nil {
		return false, err
	}
	return key != "", nil
}

func (s *Service) WriteApiKeyForSource(source, key string) error {
	if err := validateSourcePrefix(source); err != nil {
		return err
	}
	s.credWriteMu.Lock()
	defer s.credWriteMu.Unlock()
	root, release, err := s.beginRootIO()
	if err != nil {
		return err
	}
	defer release()
	path, err := credentialPath(root, source)
	if err != nil {
		return err
	}
	return newCredentialStore(path).Save(key)
}

func (s *Service) DeleteApiKeyForSource(source string) error {
	if err := validateSourcePrefix(source); err != nil {
		return err
	}
	s.credWriteMu.Lock()
	defer s.credWriteMu.Unlock()
	root, release, err := s.beginRootIO()
	if err != nil {
		return err
	}
	defer release()
	path, err := credentialPath(root, source)
	if err != nil {
		return err
	}
	return newCredentialStore(path).Delete()
}

// SourceCredentialRevision returns an opaque revision of the saved credential
// for sourcePrefix, or "" when no key is configured. It never returns the key.
func (s *Service) SourceCredentialRevision(sourcePrefix string) (string, error) {
	if err := validateSourcePrefix(sourcePrefix); err != nil {
		return "", err
	}
	s.credWriteMu.RLock()
	defer s.credWriteMu.RUnlock()
	root, release, err := s.beginRootIO()
	if err != nil {
		return "", err
	}
	defer release()
	key, err := s.loadStoredSourceKey(root, sourcePrefix)
	if err != nil {
		return "", err
	}
	return sourceCredentialRevision(sourcePrefix, key), nil
}

// StoredSecrets is internal to the desktop process (never bound to the page).
// It enumerates the legacy key and every protected credential file so
// diagnostics can redact arbitrary key formats exactly.
func (s *Service) StoredSecrets() ([]string, error) {
	s.credWriteMu.RLock()
	defer s.credWriteMu.RUnlock()
	root, release, err := s.beginRootIO()
	if err != nil {
		return nil, err
	}
	defer release()
	return s.storedSecretsAt(root)
}

func (s *Service) storedSecretsAt(root string) ([]string, error) {
	paths := []string{filepath.Join(root, keyFile)}
	entries, readErr := os.ReadDir(filepath.Join(root, credentialsDir))
	if readErr != nil && !os.IsNotExist(readErr) {
		return nil, fmt.Errorf("读取来源凭据目录失败: %w", readErr)
	}
	for _, entry := range entries {
		if !entry.IsDir() && strings.HasSuffix(entry.Name(), ".protected") {
			paths = append(paths, filepath.Join(root, credentialsDir, entry.Name()))
		}
	}
	var secrets []string
	var loadErrs []error
	for _, path := range paths {
		key, loadErr := newCredentialStore(path).Load()
		if loadErr != nil {
			loadErrs = append(loadErrs, loadErr)
			continue
		}
		if key != "" {
			secrets = append(secrets, key)
		}
	}
	return secrets, errors.Join(loadErrs...)
}
