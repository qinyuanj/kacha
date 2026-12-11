package gateway

import (
	"errors"
	"path/filepath"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
)

var ErrUnsupported = errors.New("当前平台不支持 Windows 系统保护")

var ErrMoving = errors.New("正在迁移数据位置，完成前不能改密钥")

const keyFile = "api-key.protected"

type credentialStore interface {
	Load() (string, error)
	Save(secret string) error
	Delete() error
}

type Service struct {
	roots *dataroot.Roots
}

func NewFollowing(roots *dataroot.Roots) *Service {
	return &Service{roots: roots}
}

func (s *Service) credFile() string {
	return filepath.Join(s.roots.Current(), keyFile)
}

func (s *Service) store() credentialStore {
	return newCredentialStore(s.credFile())
}

func (s *Service) ReadApiKey() (string, error) {
	return s.store().Load()
}

func (s *Service) moving() bool {
	return s.roots != nil && s.roots.Moving()
}

func (s *Service) WriteApiKey(key string) error {
	if s.moving() {
		return ErrMoving
	}
	return s.store().Save(key)
}

func (s *Service) DeleteApiKey() error {
	if s.moving() {
		return ErrMoving
	}
	return s.store().Delete()
}
