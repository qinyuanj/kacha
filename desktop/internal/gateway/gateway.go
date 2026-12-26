package gateway

import (
	"context"
	"errors"
	"net"
	"net/http"
	"sync"
	"time"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/httpclient"
)

var ErrUnsupported = errors.New("当前平台不支持 Windows 系统保护")

var ErrMoving = errors.New("正在迁移数据位置，完成前不能改密钥")

var ErrInvalidSource = errors.New("模型来源前缀无效")

const (
	keyFile             = "api-key.protected"
	credentialsDir      = "credentials"
	DefaultSourcePrefix = "lzxsvn"
)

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

	// Package-internal fault injection hooks for transactional source-settings tests.
	protectSecret func(string) ([]byte, error)
	commitRename  func(src, dst string) error
	commitRemove  func(path string) error

	mu          sync.Mutex
	commitMu    sync.Mutex
	active      map[string]context.CancelFunc
	inFlight    int
	ioInFlight  int
	credWriteMu sync.RWMutex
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

// IOMoving reports short credential/target I/O that must not overlap a data-root move.
func (s *Service) IOMoving() bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.ioInFlight > 0
}

func (s *Service) moving() bool {
	return s.roots != nil && s.roots.Moving()
}

func (s *Service) WriteApiKey(key string) error {
	return s.WriteApiKeyForSource(DefaultSourcePrefix, key)
}

func (s *Service) DeleteApiKey() error {
	return s.DeleteApiKeyForSource(DefaultSourcePrefix)
}
