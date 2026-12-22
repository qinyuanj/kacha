package gateway

import (
	"context"
	"errors"
	"net"
	"net/http"
	"path/filepath"
	"sync"
	"time"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/httpclient"
)

var ErrUnsupported = errors.New("当前平台不支持 Windows 系统保护")

var ErrMoving = errors.New("正在迁移数据位置，完成前不能改密钥")

const keyFile = "api-key.protected"

type credentialStore interface {
	Load() (string, error)
	Save(secret string) error
	Delete() error
}

type Options struct {
	MaxDownloadBytes int64
	DownloadTimeout  time.Duration
}

type Service struct {
	roots            *dataroot.Roots
	maxDownloadBytes int64
	downloadTimeout  time.Duration
	transport        *http.Transport
	dialContext      func(context.Context, string, string) (net.Conn, error)

	mu       sync.Mutex
	commitMu sync.Mutex
	active   map[string]context.CancelFunc
	inFlight int
}

func NewFollowing(roots *dataroot.Roots) *Service {
	return NewWithOptions(roots, Options{})
}

func NewWithOptions(roots *dataroot.Roots, opts Options) *Service {
	return &Service{
		roots:            roots,
		maxDownloadBytes: opts.MaxDownloadBytes,
		downloadTimeout:  opts.DownloadTimeout,
		active:           map[string]context.CancelFunc{},
		transport:        httpclient.NewTransport(),
	}
}

func (s *Service) Downloading() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.inFlight > 0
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
