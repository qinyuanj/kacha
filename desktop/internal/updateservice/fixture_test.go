package updateservice

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"crypto/ed25519"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/egoist/mygo"
)

const testLatestManifestPath = "/qinyuanj/kacha-cd/releases/download/latest/update-windows-amd64.json"

type roundTripFunc func(*http.Request) (*http.Response, error)

func (fn roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return fn(req) }

// testKey 是测试期临时生成的 Ed25519 密钥对（与 mygo keygen 同为 Ed25519 密钥格式）。
type testKey struct {
	pub  ed25519.PublicKey
	priv ed25519.PrivateKey
}

func newTestKey(t *testing.T) *testKey {
	t.Helper()
	pub, priv, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return &testKey{pub: pub, priv: priv}
}

func (k *testKey) keyText() string { return base64.StdEncoding.EncodeToString(k.pub) }

func (k *testKey) privText() string { return base64.StdEncoding.EncodeToString(k.priv) }

// signArchive 在测试侧按协议字面格式独立签名（不调用被测代码），避免自证。
func (k *testKey) signArchive(archive []byte, version string) string {
	sum := sha256.Sum256(archive)
	return k.signLiteral("app.kacha.desktop", "archive", "windows-amd64", version, "", fmt.Sprintf("%x", sum[:]))
}

func (k *testKey) signLiteral(app, kind, target, version, from, hexDigest string) string {
	stmt := fmt.Sprintf(
		"mygo-update-file-2\napp %s\nkind %s\ntarget %s\nversion %s\nfrom %s\nsha256 %s\n",
		app, kind, target, version, from, hexDigest,
	)
	return base64.StdEncoding.EncodeToString(ed25519.Sign(k.priv, []byte(stmt)))
}

func makeTarGz(t *testing.T, files map[string][]byte) []byte {
	t.Helper()
	var buf bytes.Buffer
	gz := gzip.NewWriter(&buf)
	tw := tar.NewWriter(gz)
	names := make([]string, 0, len(files))
	for name := range files {
		names = append(names, name)
	}
	sort.Strings(names)
	for _, name := range names {
		data := files[name]
		if err := tw.WriteHeader(&tar.Header{Name: name, Mode: 0o755, Size: int64(len(data)), Typeflag: tar.TypeReg}); err != nil {
			t.Fatal(err)
		}
		if _, err := tw.Write(data); err != nil {
			t.Fatal(err)
		}
	}
	if err := tw.Close(); err != nil {
		t.Fatal(err)
	}
	if err := gz.Close(); err != nil {
		t.Fatal(err)
	}
	return buf.Bytes()
}

// giteaFixture 模拟内网 Gitea 的静态 Release 下载路径：latest 清单 + 不可变标签附件路径。
type giteaFixture struct {
	t      *testing.T
	server *httptest.Server

	mu           sync.Mutex
	version      string
	notes        string
	size         int64 // <=0 时取 len(archiveBody)
	sig2         string
	omitSig2     bool
	manifestCode int
	manifestURL  string
	archiveBody  []byte
	onArchive    func(w http.ResponseWriter, r *http.Request)
	manifestHits int
	archiveHits  int
	archivePaths []string
}

func newGiteaFixture(t *testing.T, version string, archive []byte, sig2 string) *giteaFixture {
	t.Helper()
	f := &giteaFixture{
		t:            t,
		version:      version,
		notes:        "### 改进\n\n- 改进体验与稳定性。",
		size:         int64(len(archive)),
		sig2:         sig2,
		archiveBody:  archive,
		manifestCode: http.StatusOK,
	}
	f.server = httptest.NewServer(http.HandlerFunc(f.handle))
	t.Cleanup(f.server.Close)
	return f
}

func (f *giteaFixture) base() string { return f.server.URL }

func (f *giteaFixture) handle(w http.ResponseWriter, r *http.Request) {
	f.mu.Lock()
	version := f.version
	notes := f.notes
	sig2 := f.sig2
	omitSig2 := f.omitSig2
	code := f.manifestCode
	size := f.size
	mURL := f.manifestURL
	body := f.archiveBody
	onArchive := f.onArchive
	f.mu.Unlock()

	switch {
	case r.URL.Path == testLatestManifestPath:
		f.mu.Lock()
		f.manifestHits++
		f.mu.Unlock()
		if code != http.StatusOK {
			http.Error(w, "upstream failed", code)
			return
		}
		if size <= 0 {
			size = int64(len(body))
		}
		if mURL == "" {
			mURL = "https://updates.kacha.invalid/updates/" + ArchiveName(version)
		}
		payload := map[string]any{
			"version": version,
			"url":     mURL,
			"size":    size,
			"notes":   notes,
		}
		if !omitSig2 {
			payload["signature2"] = sig2
		}
		w.Header().Set("Content-Type", "application/json")
		_ = json.NewEncoder(w).Encode(payload)
	case strings.HasPrefix(r.URL.Path, "/qinyuanj/kacha-cd/releases/download/"):
		f.mu.Lock()
		f.archiveHits++
		f.archivePaths = append(f.archivePaths, r.URL.Path)
		f.mu.Unlock()
		if onArchive != nil {
			onArchive(w, r)
			return
		}
		w.Header().Set("Content-Type", "application/octet-stream")
		_, _ = w.Write(body)
	default:
		http.NotFound(w, r)
	}
}

func (f *giteaFixture) counts() (manifestHits, archiveHits int) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.manifestHits, f.archiveHits
}

// testBackend 按 mygo.Updater 的真实契约调用 SetSource/Manifest 与 Open 的 Backend 替身：
// - Check 通过 src.Manifest 真实读取并解析清单，复用 mygo.CompareUpdateVersions 比较版本；
// - 缺 signature2 时与框架一样拒绝；Install 默认通过捕获的 source.Open 读取归档字节并核对大小与签名。
type testBackend struct {
	mu                 sync.Mutex
	enabled            bool
	currentVersion     string
	rolledBack         string
	checkErr           error
	skipVersionCompare bool
	source             mygo.UpdateSource
	lastGS             *giteaSource

	pubKey          ed25519.PublicKey
	installCalls    int
	lastInstallData []byte
	installHook     func(ctx context.Context, data []byte) error
}

func newTestBackend(current string, pub ed25519.PublicKey) *testBackend {
	return &testBackend{enabled: true, currentVersion: current, pubKey: pub}
}

func (b *testBackend) Enabled() bool {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.enabled
}

func (b *testBackend) SetSource(src mygo.UpdateSource) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.source = src
	if gs, ok := src.(*giteaSource); ok {
		b.lastGS = gs
	}
}

func (b *testBackend) Check(ctx context.Context) (UpdateCandidate, error) {
	b.mu.Lock()
	src := b.source
	checkErr := b.checkErr
	current := b.currentVersion
	b.mu.Unlock()
	if checkErr != nil {
		return nil, checkErr
	}
	if src == nil {
		return nil, errors.New("testBackend: source not set")
	}
	rc, err := src.Manifest(ctx, false)
	if err != nil {
		return nil, err
	}
	data, err := io.ReadAll(rc)
	_ = rc.Close()
	if err != nil {
		return nil, err
	}
	var m mygoManifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, err
	}
	if m.Version == "" || m.URL == "" || m.Signature2 == "" {
		return nil, errors.New("mygo: manifest incomplete or missing signature2")
	}
	if !b.skipVersionCompare && mygo.CompareUpdateVersions(m.Version, current) <= 0 {
		return nil, nil
	}
	gs, _ := src.(*giteaSource)
	return &testCandidate{
		version: m.Version,
		notes:   m.Notes,
		url:     m.URL,
		size:    m.Size,
		sig2:    m.Signature2,
		src:     gs,
		backend: b,
		pub:     b.pubKey,
	}, nil
}

func (b *testBackend) RolledBack() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	rb := b.rolledBack
	b.rolledBack = "" // 与 mygo.Updater.RolledBack 一致：只报一次
	return rb
}

type testCandidate struct {
	version string
	notes   string
	url     string
	size    int64
	sig2    string
	src     *giteaSource
	backend *testBackend
	pub     ed25519.PublicKey
}

func (c *testCandidate) Version() string { return c.version }

func (c *testCandidate) Notes() string { return c.notes }

func (c *testCandidate) Install(ctx context.Context) error {
	b := c.backend
	b.mu.Lock()
	b.installCalls++
	hook := b.installHook
	b.mu.Unlock()

	var data []byte
	// 真实框架 Install 同样经 up.source.Open 取包并复核签名与大小。
	if c.src != nil {
		rc, err := c.src.Open(ctx, c.url)
		if err != nil {
			return err
		}
		blob, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			return err
		}
		if int64(len(blob)) != c.size {
			return errors.New("mygo: downloaded size mismatch")
		}
		if err := verifySignature2(c.pub, c.version, sha256Sum(blob), c.sig2); err != nil {
			return err
		}
		data = blob
		b.mu.Lock()
		b.lastInstallData = data
		b.mu.Unlock()
	}
	if hook != nil {
		return hook(ctx, data)
	}
	return nil
}

func sha256Sum(b []byte) []byte {
	s := sha256.Sum256(b)
	return s[:]
}

func waitFor(t *testing.T, timeout time.Duration, desc string, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		if cond() {
			return
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("等待超时（%s）：%s", timeout, desc)
}

// waitPhaseNeverReady 等到目标阶段（默认 PhaseError 或指定阶段），同时若中途出现 ready 立即失败。
func waitPhaseNeverReady(t *testing.T, svc *Service, target Phase, timeout time.Duration) Snapshot {
	t.Helper()
	var last Snapshot
	deadline := time.Now().Add(timeout)
	for time.Now().Before(deadline) {
		last = svc.Status()
		if last.Phase == PhaseReady && target != PhaseReady {
			t.Fatalf("本不应进入 ready 却进入了 ready：%+v", last)
		}
		if last.Phase == target {
			return last
		}
		time.Sleep(5 * time.Millisecond)
	}
	t.Fatalf("等待阶段 %q 超时，最后状态 = %+v", target, last)
	return last
}

func waitPhase(t *testing.T, svc *Service, phases ...Phase) Snapshot {
	t.Helper()
	var last Snapshot
	waitFor(t, 10*time.Second, fmt.Sprintf("进入阶段 %v", phases), func() bool {
		last = svc.Status()
		for _, p := range phases {
			if last.Phase == p {
				return true
			}
		}
		return false
	})
	return last
}
