package updateservice

import (
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	_ "embed"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/qinyuanj/kacha/desktop/internal/httpclient"
)

const (
	DefaultBaseURL         = "http://lzxsvn:3000"
	OwnerRepo              = "qinyuanj/kacha-cd"
	MaxPackageBytes        = 512 << 20
	MaxDescriptorBytes     = 1 << 20
	metadataRequestTimeout = 30 * time.Second
	relaunchFlag           = "--relaunch"
)

//go:embed publisher_key.txt
var publisherKeyFile string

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

type Options struct {
	Current   string
	Root      string
	RootFunc  func() string
	BaseURL   string
	PublicKey string
	Client    *http.Client
	Launch    func(path string, args []string) error
	Quit      func()
}

func (s *Service) dataRoot() string {
	if s.rootFunc != nil {
		return s.rootFunc()
	}
	return s.root
}

type Service struct {
	current  string
	root     string
	rootFunc func() string
	base     string
	key      ed25519.PublicKey
	client   *http.Client
	launch   func(string, []string) error
	quit     func()

	mu         sync.Mutex
	snap       Snapshot
	cand       *Candidate
	pkgPath    string
	checking   bool
	generation int64
}

func New(opts Options) *Service {
	base := strings.TrimRight(strings.TrimSpace(opts.BaseURL), "/")
	if base == "" {
		base = strings.TrimRight(strings.TrimSpace(os.Getenv("KACHA_GITEA_URL")), "/")
	}
	if base == "" {
		base = DefaultBaseURL
	}
	keyText := strings.TrimSpace(opts.PublicKey)
	if keyText == "" {
		keyText = PublisherKey()
	}
	client := opts.Client
	if client == nil {
		client = httpclient.NewClient(5 * time.Minute)
	}
	launch := opts.Launch
	if launch == nil {
		launch = launchInstaller
	}
	quit := opts.Quit
	if quit == nil {
		quit = func() {}
	}
	s := &Service{current: opts.Current, root: opts.Root, rootFunc: opts.RootFunc, base: base, client: client, launch: launch, quit: quit}
	s.snap = Snapshot{Phase: PhaseIdle, Current: opts.Current}
	if keyText == "" {
		s.snap.Phase = PhaseDisabled
		s.snap.Error = "这次构建没有内置发布者公钥，自动更新尚不可用"
		return s
	}
	key, err := ParsePublicKey(keyText)
	if err != nil {
		s.snap.Phase = PhaseDisabled
		s.snap.Error = "内置的发布者公钥不可用，自动更新尚不可用"
		return s
	}
	s.key = key
	return s
}

func (s *Service) Enabled() bool { return s.key != nil }

func (s *Service) Status() Snapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.snap
}

func (s *Service) Check() {
	s.mu.Lock()
	if !s.Enabled() || s.checking || s.snap.Phase == PhaseInstalling {
		s.mu.Unlock()
		return
	}
	s.checking = true
	s.generation++
	gen := s.generation
	s.snap.Phase = PhaseChecking
	s.snap.Error = ""
	s.mu.Unlock()
	go s.runCheck(gen)
}

func (s *Service) runCheck(gen int64) {
	defer func() {
		s.mu.Lock()
		if s.generation == gen {
			s.checking = false
			s.snap.CheckedAt = time.Now()
		}
		s.mu.Unlock()
	}()
	releases, err := s.fetchReleases()
	if err != nil {
		s.fail(gen, "检查更新失败："+err.Error())
		return
	}
	cand, err := s.selectCandidate(releases)
	if errors.Is(err, ErrNoUpdate) {
		s.markUpToDate(gen)
		return
	}
	if err != nil {
		s.fail(gen, "检查更新失败："+err.Error())
		return
	}
	s.mu.Lock()
	if s.generation != gen {
		s.mu.Unlock()
		return
	}
	s.cand = cand
	s.pkgPath = ""
	s.snap.Phase = PhaseAvailable
	s.snap.Version = cand.Version
	s.snap.Notes = cand.Notes
	s.snap.PageURL = ReleaseURL(s.base, OwnerRepo, cand.Version)
	s.snap.Verified = false
	s.snap.Installable = false
	s.snap.Downloaded = 0
	s.snap.Total = cand.Size
	s.mu.Unlock()
	s.download(gen, cand)
}

func (s *Service) markUpToDate(gen int64) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.generation != gen {
		return
	}
	s.cand = nil
	s.pkgPath = ""
	s.snap.Phase = PhaseUpToDate
	s.snap.Version = ""
	s.snap.Notes = ""
	s.snap.PageURL = ""
	s.snap.Verified = false
	s.snap.Installable = false
	s.snap.Downloaded = 0
	s.snap.Total = 0
}

func (s *Service) fail(gen int64, message string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.generation != gen {
		return
	}
	s.pkgPath = ""
	s.snap.Phase = PhaseError
	s.snap.Error = message
	s.snap.Verified = false
	s.snap.Installable = false
}

func (s *Service) download(gen int64, cand *Candidate) {
	s.mu.Lock()
	if s.generation != gen {
		s.mu.Unlock()
		return
	}
	s.snap.Phase = PhaseDownloading
	dir := filepath.Join(s.dataRoot(), "更新")
	s.mu.Unlock()
	if err := os.MkdirAll(dir, 0o755); err != nil {
		s.fail(gen, "下载更新失败：建下载目录失败："+err.Error())
		return
	}
	target := filepath.Join(dir, InstallerName(cand.Version))
	tmp := target + ".part"
	digest, written, err := s.fetchPackage(gen, cand.PackageURL, tmp, cand.Size)
	if err != nil {
		_ = os.Remove(tmp)
		s.fail(gen, "下载更新失败："+err.Error())
		return
	}
	sig, err := s.fetchSignature(cand.SignatureURL)
	if err != nil {
		_ = os.Remove(tmp)
		s.fail(gen, "下载更新签名失败："+err.Error())
		return
	}
	if err := sameSignature(cand.Descriptor.Signature, sig); err != nil {
		_ = os.Remove(tmp)
		s.fail(gen, "更新签名不可用："+err.Error())
		return
	}
	if err := Verify(s.key, digest, sig); err != nil {
		_ = os.Remove(tmp)
		s.fail(gen, "更新包验签失败，已拒绝安装："+err.Error())
		return
	}
	if err := os.Rename(tmp, target); err != nil {
		_ = os.Remove(tmp)
		s.fail(gen, "下载更新失败："+err.Error())
		return
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.generation != gen {
		return
	}
	s.pkgPath = target
	s.snap.Verified = true
	s.snap.Installable = true
	s.snap.Phase = PhaseReady
	s.snap.Downloaded = written
}

func (s *Service) fetchReleases() ([]Release, error) {
	ctx, cancel := context.WithTimeout(context.Background(), metadataRequestTimeout)
	defer cancel()
	url := s.base + "/api/v1/repos/" + OwnerRepo + "/releases?limit=50"
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return nil, err
	}
	req.Header.Set("Accept", "application/json")
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("列出发行返回 %d", resp.StatusCode)
	}
	var releases []Release
	if err := json.NewDecoder(io.LimitReader(resp.Body, 8<<20)).Decode(&releases); err != nil {
		return nil, err
	}
	return releases, nil
}

func (s *Service) selectCandidate(releases []Release) (*Candidate, error) {
	picks := candidates(releases, s.current)
	for _, pick := range picks {
		desc, err := s.fetchDescriptor(pick.Release)
		if err != nil {
			continue
		}
		if err := validateDescriptor(desc, pick.Version, pick.Release); err != nil {
			continue
		}
		pkg, _ := findAsset(pick.Release, InstallerName(pick.Version))
		_, _, sigName := assetNames(pick.Version)
		sigAsset, _ := findAsset(pick.Release, sigName)
		return &Candidate{
			Version:      pick.Version,
			Notes:        desc.Notes,
			PackageURL:   pkg.URL,
			SignatureURL: sigAsset.URL,
			Size:         desc.Size,
			Descriptor:   desc,
		}, nil
	}
	return nil, ErrNoUpdate
}

func (s *Service) fetchDescriptor(r Release) (Manifest, error) {
	asset, ok := findAsset(r, ManifestName)
	if !ok {
		return Manifest{}, fmt.Errorf("发行缺少 %s", ManifestName)
	}
	ctx, cancel := context.WithTimeout(context.Background(), metadataRequestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, asset.URL, nil)
	if err != nil {
		return Manifest{}, err
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return Manifest{}, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return Manifest{}, fmt.Errorf("读取描述返回 %d", resp.StatusCode)
	}
	var m Manifest
	if err := json.NewDecoder(io.LimitReader(resp.Body, MaxDescriptorBytes)).Decode(&m); err != nil {
		return Manifest{}, err
	}
	return m, nil
}

type progressWriter struct {
	svc   *Service
	gen   int64
	total int64
}

func (pw *progressWriter) Write(p []byte) (int, error) {
	n := len(p)
	pw.total += int64(n)
	pw.svc.mu.Lock()
	if pw.svc.generation == pw.gen {
		pw.svc.snap.Downloaded = pw.total
	}
	pw.svc.mu.Unlock()
	return n, nil
}

func (s *Service) fetchPackage(gen int64, url, tmp string, expectedSize int64) ([]byte, int64, error) {
	if expectedSize > MaxPackageBytes {
		return nil, 0, errors.New("安装器超过字节上限")
	}
	req, err := http.NewRequestWithContext(context.Background(), http.MethodGet, url, nil)
	if err != nil {
		return nil, 0, err
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, 0, err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return nil, 0, fmt.Errorf("下载安装器返回 %d", resp.StatusCode)
	}
	f, err := os.Create(tmp)
	if err != nil {
		return nil, 0, err
	}
	hasher := sha256.New()
	progress := &progressWriter{svc: s, gen: gen}
	written, copyErr := io.Copy(io.MultiWriter(f, hasher, progress), io.LimitReader(resp.Body, MaxPackageBytes+1))
	closeErr := f.Close()
	if copyErr != nil {
		_ = os.Remove(tmp)
		return nil, 0, copyErr
	}
	if closeErr != nil {
		_ = os.Remove(tmp)
		return nil, 0, closeErr
	}
	if written > MaxPackageBytes {
		_ = os.Remove(tmp)
		return nil, 0, errors.New("安装器超过字节上限")
	}
	if expectedSize > 0 && written != expectedSize {
		_ = os.Remove(tmp)
		return nil, 0, fmt.Errorf("安装器字节数与描述不一致：收到 %d，预期 %d", written, expectedSize)
	}
	return hasher.Sum(nil), written, nil
}

func (s *Service) fetchSignature(url string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), metadataRequestTimeout)
	defer cancel()
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, url, nil)
	if err != nil {
		return "", err
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return "", err
	}
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		return "", fmt.Errorf("下载签名返回 %d", resp.StatusCode)
	}
	b, err := io.ReadAll(io.LimitReader(resp.Body, 8<<10))
	if err != nil {
		return "", err
	}
	return strings.TrimSpace(string(b)), nil
}

func (s *Service) Install() error {
	s.mu.Lock()
	if s.snap.Phase != PhaseReady || !s.snap.Verified || !s.snap.Installable || s.pkgPath == "" {
		s.mu.Unlock()
		return errors.New("更新尚未验签通过，不能安装")
	}
	path := s.pkgPath
	s.snap.Phase = PhaseInstalling
	s.snap.Installable = false
	s.mu.Unlock()
	if err := s.launch(path, []string{"/S", relaunchFlag}); err != nil {
		s.mu.Lock()
		s.snap.Phase = PhaseReady
		s.snap.Installable = true
		s.snap.Error = "启动安装器失败：" + err.Error()
		s.mu.Unlock()
		return err
	}
	s.quit()
	return nil
}

func launchInstaller(path string, args []string) error {
	cmd := exec.Command(path, args...)
	cmd.Dir = filepath.Dir(path)
	return cmd.Start()
}
