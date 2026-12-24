// Package updateservice 通过 mygo.Updater（SetSource）与 <数据根>/更新/ 两阶段本地缓存
// 提供应用内更新服务：后台流式预下载并预验 signature2 后才进入 ready，安装时经 SetSource.Open
// 把本地已验签缓存交给框架原子替换，成功后清理缓存并 Relaunch。
package updateservice

import (
	"context"
	"crypto/ed25519"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/httpclient"
)

const (
	DefaultBaseURL         = "http://lzxsvn:3000"
	OwnerRepo              = "qinyuanj/kacha-cd"
	MaxPackageBytes        = 512 << 20
	MaxDescriptorBytes     = 1 << 20
	metadataRequestTimeout = 30 * time.Second
	archiveDownloadTimeout = 10 * time.Minute
)

// knownUpdateArtifactRe 限定历史缓存清理仅删除本应用更新产物（含旧版 NSIS 安装器及签名），
// 不误删用户放进 <数据根>/更新/ 的其他无关文件。
var knownUpdateArtifactRe = regexp.MustCompile(
	`^(?:kacha-[0-9A-Za-z._-]+-windows-amd64\.tar\.gz(?:\.part)?|kacha-setup-[0-9A-Za-z._-]+-amd64\.exe(?:\.sig|\.part)?)$`,
)

// Options 是更新服务的构造参数；默认值全部走真实 mygo.Updater 与桌面 httpclient，
// 选项注入点供单元测试、MYGO_GENERATE 绑定生成与集成探针隔离外部环境。
type Options struct {
	Current    string
	Root       string
	RootFunc   func() string
	Roots      *dataroot.Roots
	BaseURL    string
	Client     *http.Client
	PublicKey  string
	Enabled    func() bool
	Backend    UpdaterBackend
	Relaunch   func()
	RolledBack func() string
	Log        func(kind string, fields map[string]string)
	// DeferRollback 为 true 时不在 New 内读取回滚标记，交由启动完成后的 ObserveRolledBack 显式触发。
	DeferRollback bool
}

// Service 是对外暴露给页面（BindAs "Update"）与 wiring 的更新服务。
type Service struct {
	current      string
	root         string
	rootFunc     func() string
	roots        *dataroot.Roots
	base         string
	client       *http.Client
	key          ed25519.PublicKey
	keyErrText   string
	enabledFn    func() bool
	backend      UpdaterBackend
	relaunchFn   func()
	rolledBackFn func() string
	customRB     bool
	logFn        func(kind string, fields map[string]string)

	mu                sync.Mutex
	snap              Snapshot
	checking          bool
	installing        bool
	generation        int64
	candidate         UpdateCandidate
	source            *giteaSource
	targetVersion     string
	pkgSize           int64
	pkgSig2           string
	rolledBackVersion string
	rollbackNotice    string
	rollbackObserved  bool
}

func New(opts Options) *Service {
	base := strings.TrimRight(strings.TrimSpace(opts.BaseURL), "/")
	if base == "" {
		base = strings.TrimRight(strings.TrimSpace(os.Getenv("KACHA_GITEA_URL")), "/")
	}
	if base == "" {
		base = DefaultBaseURL
	}
	client := opts.Client
	if client == nil {
		client = httpclient.NewClient(0)
	}
	backend := opts.Backend
	if backend == nil {
		backend = mygoUpdaterBackend{}
	}
	s := &Service{
		current:      opts.Current,
		root:         opts.Root,
		rootFunc:     opts.RootFunc,
		roots:        opts.Roots,
		base:         base,
		client:       client,
		backend:      backend,
		enabledFn:    opts.Enabled,
		relaunchFn:   opts.Relaunch,
		rolledBackFn: opts.RolledBack,
		customRB:     opts.RolledBack != nil,
		logFn:        opts.Log,
	}
	if s.enabledFn == nil {
		s.enabledFn = func() bool { return s.backend.Enabled() }
	}
	if s.relaunchFn == nil {
		s.relaunchFn = func() { mygo.App.Relaunch() }
	}
	if s.rolledBackFn == nil {
		s.rolledBackFn = func() string { return s.backend.RolledBack() }
	}
	if s.logFn == nil {
		s.logFn = func(kind string, fields map[string]string) {
			log.Printf("kacha: %s %v", kind, fields)
		}
	}

	keyText := strings.TrimSpace(opts.PublicKey)
	if keyText == "" {
		keyText = PublisherKey()
	}
	if keyText == "" {
		s.keyErrText = "这次构建没有内置发布者公钥，自动更新尚不可用"
	} else if key, err := ParsePublicKey(keyText); err != nil {
		s.keyErrText = "内置的发布者公钥不可用，自动更新尚不可用"
	} else {
		s.key = key
	}

	s.snap = Snapshot{Phase: PhaseIdle, Current: s.current}
	if !s.Enabled() {
		s.snap.Phase = PhaseDisabled
		s.snap.Error = s.disabledReason()
	}

	if !opts.DeferRollback {
		ObserveRolledBack(s)
	}
	return s
}

// ObserveRolledBack 在正式启动进入就绪态后读取一次框架回滚标记：
// 同步更新内存状态与坏版本跳过规则，并将诊断落盘放到异步协程以免阻塞首窗创建。
// 采用包级函数而非 *Service 导出方法，保持前端 BindAs("Update") 绑定面不变。
func ObserveRolledBack(s *Service) {
	if s == nil {
		return
	}
	s.mu.Lock()
	if s.rollbackObserved {
		s.mu.Unlock()
		return
	}
	if !s.customRB && !s.Enabled() {
		s.mu.Unlock()
		return
	}
	s.rollbackObserved = true
	fn := s.rolledBackFn
	s.mu.Unlock()

	if rb := fn(); rb != "" {
		s.noteRollback(rb)
	}
}
func (s *Service) dataRoot() string {
	if s.rootFunc != nil {
		if r := strings.TrimSpace(s.rootFunc()); r != "" {
			return r
		}
	}
	return s.root
}

func (s *Service) claimRoot(reason string) (string, func()) {
	if s.roots != nil {
		return s.roots.TryUse(reason)
	}
	return s.dataRoot(), func() {}
}

func (s *Service) disabledReason() string {
	if s.key == nil && s.keyErrText != "" {
		return s.keyErrText
	}
	return "当前环境不支持自动更新（开发模式、调试参数或安装目录不可写时更新不可用）"
}

func (s *Service) Enabled() bool {
	if s.key == nil || s.enabledFn == nil {
		return false
	}
	return s.enabledFn()
}

func (s *Service) Status() Snapshot {
	s.mu.Lock()
	snap := s.snap
	if s.checking && snap.Phase != PhaseDownloading {
		snap.Phase = PhaseChecking
		snap.Verified, snap.Installable = false, false
	}
	s.mu.Unlock()
	if !s.Enabled() {
		snap.Phase = PhaseDisabled
		snap.Installable = false
		snap.Verified = false
		if snap.Error == "" {
			snap.Error = s.disabledReason()
		}
	}
	return snap
}

func (s *Service) Check() {
	s.mu.Lock()
	if !s.Enabled() {
		s.snap.Phase = PhaseDisabled
		s.snap.Installable = false
		if s.snap.Error == "" {
			s.snap.Error = s.disabledReason()
		}
		s.mu.Unlock()
		return
	}
	if s.checking || s.installing {
		s.mu.Unlock()
		return
	}
	root, release := s.claimRoot("正在检查或下载应用更新，请等它结束再迁移数据位置")
	if release == nil {
		// A previously verified cache remains usable after the move completes.
		if s.snap.Phase != PhaseReady {
			s.snap.Phase = PhaseError
		}
		s.snap.Error = "正在迁移数据位置，请等它结束再检查更新"
		s.ensurePageURLLocked()
		s.mu.Unlock()
		return
	}
	s.checking = true
	s.generation++
	gen := s.generation
	s.snap.Phase = PhaseChecking
	s.snap.Error = ""
	s.snap.Verified = false
	s.snap.Installable = false
	s.mu.Unlock()
	go s.runCheck(gen, root, release)
}

func (s *Service) runCheck(gen int64, root string, release func()) {
	defer func() {
		if r := recover(); r != nil {
			s.fail(gen, fmt.Sprintf("检查更新发生异常：%v", r))
		}
		s.mu.Lock()
		release()
		if s.generation == gen {
			s.checking = false
			s.snap.CheckedAt = time.Now()
		}
		s.mu.Unlock()
	}()

	ctx := context.Background()
	src := newGiteaSource(s.base, s.client)
	s.backend.SetSource(src)
	cand, err := s.backend.Check(ctx)
	if err != nil {
		if errors.Is(err, mygo.ErrUpdatesDisabled) {
			s.mu.Lock()
			if s.generation == gen {
				s.snap.Phase = PhaseDisabled
				s.snap.Verified = false
				s.snap.Installable = false
				s.snap.Error = err.Error()
			}
			s.mu.Unlock()
			return
		}
		s.fail(gen, "检查更新失败："+err.Error())
		return
	}
	if cand == nil {
		s.cleanHistoricalCache(root, "", "检查已是最新")
		s.mu.Lock()
		if s.generation == gen {
			s.clearCandidateLocked()
			s.snap.Version = ""
			s.snap.Notes = ""
			s.snap.Downloaded = 0
			s.snap.Total = 0
			s.snap.Verified = false
			s.snap.Installable = false
			if s.rollbackNotice != "" {
				s.snap.Phase = PhaseError
				s.snap.Error = s.rollbackNotice
			} else {
				s.snap.Phase = PhaseUpToDate
				s.snap.Error = ""
			}
		}
		s.mu.Unlock()
		return
	}

	version := cand.Version()
	s.mu.Lock()
	skipBad := s.rolledBackVersion != "" && mygo.CompareUpdateVersions(version, s.rolledBackVersion) <= 0
	s.mu.Unlock()
	if skipBad {
		s.cleanHistoricalCache(root, "", "跳过坏版本")
		s.mu.Lock()
		if s.generation == gen {
			s.clearCandidateLocked()
			s.snap.Verified = false
			s.snap.Installable = false
			if s.rollbackNotice != "" {
				s.snap.Phase = PhaseError
				s.snap.Error = s.rollbackNotice
			} else {
				s.snap.Phase = PhaseUpToDate
			}
		}
		s.mu.Unlock()
		return
	}

	m := src.snapshotManifest()
	if m.Version != version {
		s.fail(gen, fmt.Sprintf("更新清单版本（%s）与框架返回版本（%s）不一致", m.Version, version))
		return
	}
	if m.Size <= 0 || m.Size > MaxPackageBytes {
		s.fail(gen, fmt.Sprintf("更新清单声明的归档大小不合法：%d", m.Size))
		return
	}
	if strings.TrimSpace(m.Signature2) == "" {
		s.fail(gen, "更新清单缺少 signature2 发布者签名，拒绝下载安装")
		return
	}

	s.mu.Lock()
	if s.generation != gen {
		s.mu.Unlock()
		return
	}
	s.candidate = cand
	s.source = src
	s.targetVersion = version
	s.pkgSize = m.Size
	s.pkgSig2 = m.Signature2
	s.rollbackNotice = ""
	s.snap.Phase = PhaseDownloading
	s.snap.Version = version
	s.snap.Notes = cand.Notes()
	s.snap.PageURL = ReleaseURL(s.base, OwnerRepo, version)
	s.snap.Downloaded = 0
	s.snap.Total = m.Size
	s.snap.Verified = false
	s.snap.Installable = false
	s.snap.Error = ""
	s.mu.Unlock()

	s.predownload(gen, root, src, m, version)
}

// predownload 流式写入 .part、核对大小、用内置公钥预验 signature2，全部通过才原子改名进 ready。
func (s *Service) predownload(gen int64, root string, src *giteaSource, m mygoManifest, version string) {
	if root == "" {
		s.fail(gen, "数据位置不可用，无法缓存更新")
		return
	}
	dir := filepath.Join(root, cacheDirName)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		s.fail(gen, "创建更新缓存目录失败："+err.Error())
		return
	}
	name := ArchiveName(version)
	partPath := filepath.Join(dir, name+".part")
	finalPath := filepath.Join(dir, name)
	_ = os.Remove(partPath)

	dlCtx, cancel := context.WithTimeout(context.Background(), archiveDownloadTimeout)
	defer cancel()
	rc, err := src.Open(dlCtx, m.URL)
	if err != nil {
		_ = os.Remove(partPath)
		s.fail(gen, "下载更新失败："+err.Error())
		return
	}
	f, err := os.OpenFile(partPath, os.O_CREATE|os.O_TRUNC|os.O_WRONLY, 0o644)
	if err != nil {
		_ = rc.Close()
		_ = os.Remove(partPath)
		s.fail(gen, "写入更新缓存临时文件失败："+err.Error())
		return
	}

	pw := &progressWriter{
		w: f,
		onBytes: func(n int64) {
			s.mu.Lock()
			if s.generation == gen {
				s.snap.Downloaded = n
			}
			s.mu.Unlock()
		},
	}
	n, copyErr := io.Copy(pw, io.LimitReader(rc, m.Size+1))
	closeFileErr := f.Close()
	_ = rc.Close()

	if copyErr != nil || closeFileErr != nil {
		_ = os.Remove(partPath)
		if copyErr != nil {
			s.fail(gen, "下载更新失败："+copyErr.Error())
		} else {
			s.fail(gen, "写入更新缓存失败："+closeFileErr.Error())
		}
		return
	}
	if n != m.Size || n > MaxPackageBytes {
		_ = os.Remove(partPath)
		s.fail(gen, fmt.Sprintf("更新包大小不符：期望 %d 字节，实际下载 %d 字节", m.Size, n))
		return
	}
	if err := verifyArchiveFile(partPath, m.Size, version, s.key, m.Signature2); err != nil {
		_ = os.Remove(partPath)
		s.fail(gen, "更新包 signature2 预验失败："+err.Error())
		return
	}

	// Windows 上 os.Rename 不覆盖已存在的目标，先移除同名旧缓存再原子落盘。
	_ = os.Remove(finalPath)
	if err := os.Rename(partPath, finalPath); err != nil {
		_ = os.Remove(partPath)
		s.fail(gen, "更新缓存原子落盘失败："+err.Error())
		return
	}
	// 新版本缓存验签完成后清理不属于当前待装版本的历史缓存（旧安装器、.sig、旧 .tar.gz、.part 等）。
	s.cleanHistoricalCache(root, name, "新版本验签完成")

	s.mu.Lock()
	if s.generation == gen {
		s.snap.Phase = PhaseReady
		s.snap.Verified = true
		s.snap.Installable = true
		s.snap.Downloaded = n
		s.snap.Total = m.Size
		s.snap.Error = ""
	}
	s.mu.Unlock()
}

type progressWriter struct {
	w       io.Writer
	written int64
	onBytes func(int64)
}

func (p *progressWriter) Write(b []byte) (int, error) {
	n, err := p.w.Write(b)
	p.written += int64(n)
	p.onBytes(p.written)
	return n, err
}

func (s *Service) Install() error {
	if !s.Enabled() {
		return errors.New("自动更新当前不可用，不能安装")
	}

	s.mu.Lock()
	if s.installing || s.snap.Phase == PhaseInstalling {
		s.mu.Unlock()
		return errors.New("更新正在安装中，请勿重复提交")
	}
	if s.checking || s.snap.Phase != PhaseReady || !s.snap.Verified || !s.snap.Installable || s.candidate == nil || s.source == nil || s.targetVersion == "" {
		s.mu.Unlock()
		return errors.New("更新尚未下载并验签完成，不能安装")
	}
	root, release := s.claimRoot("正在安装应用更新，请等它结束再迁移数据位置")
	if release == nil {
		s.mu.Unlock()
		return errors.New("正在迁移数据位置，请等它结束再安装更新")
	}
	dir := filepath.Join(root, cacheDirName)
	cand := s.candidate
	src := s.source
	version := s.targetVersion
	size := s.pkgSize
	sig2 := s.pkgSig2
	localPath := filepath.Join(dir, ArchiveName(version))
	s.installing = true
	s.snap.Phase = PhaseInstalling
	s.snap.Installable = false
	s.snap.Error = ""
	s.mu.Unlock()

	defer func() {
		s.mu.Lock()
		release()
		s.installing = false
		s.mu.Unlock()
	}()

	// 1. 替换前复核本地缓存完整性（大小 + SHA-256 + signature2），不过绝不启动替换。
	if err := verifyArchiveFile(localPath, size, version, s.key, sig2); err != nil {
		_ = os.Remove(localPath)
		msg := "本地更新缓存完整性复核未通过，已拒绝替换，请重新检查更新：" + err.Error()
		s.mu.Lock()
		s.snap.Phase = PhaseError
		s.snap.Verified = false
		s.snap.Installable = false
		s.snap.Error = msg
		s.clearCandidateLocked()
		s.mu.Unlock()
		return errors.New(msg)
	}

	// 2. 通过 SetSource.Open 直接读本地已验签缓存，交给框架原子替换。
	src.setLocalArchive(localPath)
	s.backend.SetSource(src)
	err := cand.Install(context.Background())
	if err != nil {
		s.handleInstallFailure(localPath, size, version, sig2, err)
		return fmt.Errorf("安装更新失败：%w", err)
	}

	// 3. 替换成功：清理该缓存文件与历史残留，再触发框架 Relaunch。
	s.cleanHistoricalCache(root, "", "安装成功")
	s.mu.Lock()
	s.clearCandidateLocked()
	s.snap.Phase = PhaseInstalling
	s.snap.Verified = true
	s.snap.Installable = false
	s.snap.Error = ""
	s.mu.Unlock()

	s.relaunchFn()
	return nil
}

func (s *Service) handleInstallFailure(localPath string, size int64, version string, sig2 string, installErr error) {
	// 复核本地缓存可能涉及大文件哈希，必须在持有状态锁之外执行，避免阻塞 Status() 轮询。
	cacheIntact := verifyArchiveFile(localPath, size, version, s.key, sig2) == nil
	if !cacheIntact {
		_ = os.Remove(localPath)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	s.ensurePageURLLocked()
	if cacheIntact && s.candidate != nil {
		// 本地缓存仍完好：回到可重试 ready 态，前端解除提交守护后可重试或手动下载。
		s.snap.Phase = PhaseReady
		s.snap.Verified = true
		s.snap.Installable = true
		s.snap.Error = "安装更新失败，已保持当前版本不变，可重试或手动下载：" + installErr.Error()
		return
	}
	s.clearCandidateLocked()
	s.snap.Phase = PhaseError
	s.snap.Verified = false
	s.snap.Installable = false
	s.snap.Error = "安装更新失败，且本地缓存不可用，请重新检查更新或手动下载：" + installErr.Error()
}

func (s *Service) fail(gen int64, msg string) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.generation != gen {
		return
	}
	s.clearCandidateLocked()
	s.snap.Phase = PhaseError
	s.snap.Verified = false
	s.snap.Installable = false
	s.snap.Error = msg
	s.ensurePageURLLocked()
}

func (s *Service) ensurePageURLLocked() {
	if s.snap.PageURL == "" {
		s.snap.PageURL = strings.TrimRight(s.base, "/") + "/" + OwnerRepo + "/releases/latest"
	}
}

func (s *Service) clearCandidateLocked() {
	s.candidate = nil
	s.source = nil
	s.targetVersion = ""
	s.pkgSize = 0
	s.pkgSig2 = ""
}

func (s *Service) noteRollback(badVersion string) {
	s.mu.Lock()
	s.rolledBackVersion = badVersion
	s.rollbackNotice = fmt.Sprintf("更新后首次启动异常，已自动恢复到上一版本，并跳过有问题的版本 %s", badVersion)
	s.clearCandidateLocked()
	s.snap.Phase = PhaseError
	s.snap.Verified = false
	s.snap.Installable = false
	s.snap.Error = s.rollbackNotice
	s.ensurePageURLLocked()
	s.mu.Unlock()

	// 诊断落盘涉及凭据扫描与写文件，放到后台执行以免阻塞首窗显示；只写脱敏字段。
	logFn := s.logFn
	current := s.current
	go logFn("update_rollback", map[string]string{
		"version": badVersion,
		"current": current,
		"message": "框架检测到新版本首窗显示前异常，已自动回滚到上一版本并跳过该版本",
	})
}

func (s *Service) cleanHistoricalCache(root, keepName, reason string) {
	if root != "" {
		dir := filepath.Join(root, cacheDirName)
		if err := cleanCacheDir(dir, keepName); err != nil {
			s.logFn("update_cache_cleanup", map[string]string{"reason": reason, "result": err.Error()})
		}
	}
}

// cleanCacheDir 仅删除 dir 下除 keepName（非空时）以外的本应用已知更新产物（含旧 .exe、.sig、旧 .tar.gz、残留 .part）。
// 不删除无关用户文件，也不递归删除目录，避免误伤数据根里的其他内容。
func cleanCacheDir(dir, keepName string) error {
	entries, err := os.ReadDir(dir)
	if err != nil {
		if os.IsNotExist(err) {
			return nil
		}
		return err
	}
	var firstErr error
	for _, entry := range entries {
		name := entry.Name()
		if entry.IsDir() || (keepName != "" && name == keepName) || !knownUpdateArtifactRe.MatchString(name) {
			continue
		}
		if err := os.Remove(filepath.Join(dir, name)); err != nil && !os.IsNotExist(err) && firstErr == nil {
			firstErr = err
		}
	}
	return firstErr
}
