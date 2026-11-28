package updateservice

import (
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"sync"
	"testing"
	"time"
)

// 选版只认更高正式版本，且描述、包与签名三件齐全。
func TestCheckSelectsOnlyHigherFormalReleaseWithCompleteAssets(t *testing.T) {
	pub := newPublisher(t)
	f := buildFixture(t, pub,
		// latest 指向 Web 发行（无桌面资产）时，不能遮蔽后面的桌面发行。
		releaseSpec{Version: "1.9.0", Omit: []string{ManifestName, InstallerName("1.9.0"), InstallerName("1.9.0") + ".sig"}},
		// 与当前同版本：不算更新。
		releaseSpec{Version: "1.5.0"},
		// 预发布：不进正式通道。
		releaseSpec{Version: "1.9.0", Tag: "v1.9.0-beta.1", Prerelease: true},
		// 草稿：不发布。
		releaseSpec{Version: "1.8.0", Draft: true},
		// 缺签名附件：半套资产。
		releaseSpec{Version: "1.7.0", Omit: []string{InstallerName("1.7.0") + ".sig"}},
		// 描述缺一级标题：说明不完整。
		releaseSpec{Version: "1.6.5", Notes: "修复若干问题"},
		// 描述平台不对：不是本平台的包。
		releaseSpec{Version: "1.6.4", Platform: "darwin-arm64"},
		// 说明里的版本标题必须精确：更长的标题、丢掉 #、空说明都不算完整。
		releaseSpec{Version: "1.6.2", Notes: "# 1.6.2-beta"},
		releaseSpec{Version: "1.6.1", Notes: "1.6.1\n"},
		releaseSpec{Version: "1.6.6", Notes: "\n"},
		// 这个才是该选的。
		releaseSpec{Version: "1.6.0"},
	)
	svc, _ := newService(t, f, pub, "1.5.0")
	svc.Check()
	snap := waitPhase(t, svc, PhaseReady)
	if snap.Phase != PhaseReady {
		t.Fatalf("phase = %q (error %q), want ready", snap.Phase, snap.Error)
	}
	if snap.Version != "1.6.0" {
		t.Fatalf("version = %q, want 1.6.0", snap.Version)
	}
	if !snap.Verified || !snap.Installable {
		t.Fatalf("verified = %v, installable = %v, want both true", snap.Verified, snap.Installable)
	}
}

// 没有更高的完整正式版本时是「已是最新」，不是错误。
func TestCheckReportsUpToDateWithoutCandidate(t *testing.T) {
	pub := newPublisher(t)
	f := buildFixture(t, pub, releaseSpec{Version: "1.5.0"})
	svc, _ := newService(t, f, pub, "1.5.0")
	svc.Check()
	snap := waitPhase(t, svc, PhaseUpToDate)
	if snap.Phase != PhaseUpToDate {
		t.Fatalf("phase = %q (error %q), want up_to_date", snap.Phase, snap.Error)
	}
	if snap.Installable || snap.Verified {
		t.Fatalf("up to date must not be installable")
	}
}

// 篡改签名：包完整、长度也对，但不是发布者签的，不能进入可安装状态。
func TestTamperedSignatureIsNotInstallable(t *testing.T) {
	pub := newPublisher(t)
	other := newPublisher(t)
	pkg := []byte("installer-1.6.0")
	forged := other.sign(pkg)
	f := buildFixture(t, pub, releaseSpec{Version: "1.6.0", Package: pkg, Signature: forged})
	svc, rec := newService(t, f, pub, "1.5.0")
	svc.Check()
	snap := waitPhase(t, svc, PhaseError)
	if snap.Phase != PhaseError {
		t.Fatalf("phase = %q, want error", snap.Phase)
	}
	if snap.Verified || snap.Installable {
		t.Fatalf("a forged signature must not be installable")
	}
	if err := svc.Install(); err == nil {
		t.Fatalf("Install must refuse an unverified package")
	}
	if len(rec.launched) != 0 {
		t.Fatalf("installer launched %d times, want 0", len(rec.launched))
	}
	entries, err := os.ReadDir(filepath.Join(svc.root, "更新"))
	if err == nil && len(entries) != 0 {
		t.Fatalf("forged signature left files in update dir: %v", entries)
	}
}

// 损坏包：描述说的大小对不上（内容被改），验签必须失败。
func TestCorruptPackageIsNotInstallable(t *testing.T) {
	pub := newPublisher(t)
	pkg := []byte("installer-1.6.0")
	sig := pub.sign(pkg)
	// 签名对应原包，实际发布的是被改过的字节。
	f := buildFixture(t, pub, releaseSpec{Version: "1.6.0", Package: []byte("installer-1.6.0-corrupted"), Signature: sig})
	svc, rec := newService(t, f, pub, "1.5.0")
	svc.Check()
	snap := waitPhase(t, svc, PhaseError)
	if snap.Verified || snap.Installable {
		t.Fatalf("a corrupted package must not be installable (phase %q)", snap.Phase)
	}
	if err := svc.Install(); err == nil {
		t.Fatalf("Install must refuse a corrupted package")
	}
	if len(rec.launched) != 0 {
		t.Fatalf("installer launched %d times, want 0", len(rec.launched))
	}
	entries, err := os.ReadDir(filepath.Join(svc.root, "更新"))
	if err == nil && len(entries) != 0 {
		t.Fatalf("forged signature left files in update dir: %v", entries)
	}
}

// 描述里的签名与 .sig 附件不一致：资产是半套，不能装。
func TestMismatchedDescriptorSignatureIsNotInstallable(t *testing.T) {
	pub := newPublisher(t)
	pkg := []byte("installer-1.6.0")
	sig := pub.sign(pkg)
	f := buildFixture(t, pub, releaseSpec{Version: "1.6.0", Package: pkg, Signature: sig, DescriptorSignature: "not-the-same-signature"})
	svc, _ := newService(t, f, pub, "1.5.0")
	svc.Check()
	snap := waitPhase(t, svc, PhaseError)
	if snap.Installable || snap.Verified {
		t.Fatalf("mismatched signatures must not be installable")
	}
}

// 离线：检查失败，旧版本照常可用，不安装也不崩。
func TestOfflineCheckFailsWithoutInstalling(t *testing.T) {
	pub := newPublisher(t)
	f := buildFixture(t, pub, releaseSpec{Version: "1.6.0"})
	svc, rec := newService(t, f, pub, "1.5.0")
	// 服务器先关掉：网络不可达。
	f.server.Close()
	svc.Check()
	snap := waitPhase(t, svc, PhaseError)
	if snap.Phase != PhaseError {
		t.Fatalf("phase = %q, want error", snap.Phase)
	}
	if snap.Error == "" {
		t.Fatalf("offline failure must carry a reason")
	}
	if snap.Installable {
		t.Fatalf("offline must not be installable")
	}
	if len(rec.launched) != 0 {
		t.Fatalf("offline must not launch the installer")
	}
}

// 下载到的字节数与描述声明的 Size 不一致时拒绝，且不留 .part 或未验签 .exe。
func TestSizeMismatchIsRejectedWithoutResidualFiles(t *testing.T) {
	pub := newPublisher(t)
	fullPkg := []byte("installer-1.6.0-complete-payload")
	sig := pub.sign(fullPkg)

	var base string
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/repos/"+OwnerRepo+"/releases", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode([]Release{{
			Tag: "v1.6.0",
			Assets: []Asset{
				{Name: ManifestName, URL: base + "/assets/v1.6.0/" + ManifestName},
				{Name: InstallerName("1.6.0"), URL: base + "/assets/v1.6.0/" + InstallerName("1.6.0")},
				{Name: InstallerName("1.6.0") + ".sig", URL: base + "/assets/v1.6.0/" + InstallerName("1.6.0") + ".sig"},
			},
		}})
	})
	mux.HandleFunc("/assets/v1.6.0/"+ManifestName, func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(Manifest{
			Version:   "1.6.0",
			Platform:  "windows-amd64",
			URL:       base + "/assets/v1.6.0/" + InstallerName("1.6.0"),
			Size:      int64(len(fullPkg)),
			Signature: sig,
			Notes:     defaultNotes("1.6.0"),
		})
	})
	mux.HandleFunc("/assets/v1.6.0/"+InstallerName("1.6.0"), func(w http.ResponseWriter, r *http.Request) {
		// 故意只返回半截字节：长度小于描述声明的 Size。
		_, _ = w.Write(fullPkg[:len(fullPkg)/2])
	})
	mux.HandleFunc("/assets/v1.6.0/"+InstallerName("1.6.0")+".sig", func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write([]byte(sig))
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	base = srv.URL

	root := t.TempDir()
	svc := New(Options{
		Current:   "1.5.0",
		Root:      root,
		BaseURL:   base,
		PublicKey: pub.keyText(),
		Client:    srv.Client(),
	})
	svc.Check()
	snap := waitPhase(t, svc, PhaseError)
	if snap.Phase != PhaseError || snap.Verified || snap.Installable {
		t.Fatalf("truncated download must fail: %+v", snap)
	}
	entries, err := os.ReadDir(filepath.Join(root, "更新"))
	if err == nil && len(entries) != 0 {
		t.Fatalf("size mismatch left residual files: %v", entries)
	}
}

type roundTripFunc func(*http.Request) (*http.Response, error)

func (fn roundTripFunc) RoundTrip(req *http.Request) (*http.Response, error) { return fn(req) }

// 验证三件事：
// 1. current 为 "dev" 且候选版本为 "0.1.0" 时不越界 panic；
// 2. 下载过程中计数 Writer 实时推进 Downloaded，且验签完成前只存在 .part、不存在 .exe；
// 3. 列表、描述与签名请求均携带 30s 请求级超时。
func TestDevVersionProgressAndAtomicRenameAfterVerify(t *testing.T) {
	pub := newPublisher(t)
	chunkA := []byte("first-half-of-installer-")
	chunkB := []byte("second-half-of-installer")
	fullPkg := append(append([]byte(nil), chunkA...), chunkB...)
	sig := pub.sign(fullPkg)

	chunkASent := make(chan struct{})
	allowChunkB := make(chan struct{})
	sigReached := make(chan struct{})
	allowSig := make(chan struct{})

	var deadlineMu sync.Mutex
	deadlines := map[string]bool{}
	recordDeadline := func(kind string, r *http.Request) {
		dl, ok := r.Context().Deadline()
		rem := time.Until(dl)
		deadlineMu.Lock()
		deadlines[kind] = ok && rem > 0 && rem <= 30*time.Second+time.Second
		deadlineMu.Unlock()
	}

	var base string
	version := "0.1.0"
	pkgName := InstallerName(version)
	mux := http.NewServeMux()
	mux.HandleFunc("/api/v1/repos/"+OwnerRepo+"/releases", func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode([]Release{{
			Tag: "v" + version,
			Assets: []Asset{
				{Name: ManifestName, URL: base + "/assets/v" + version + "/" + ManifestName},
				{Name: pkgName, URL: base + "/assets/v" + version + "/" + pkgName},
				{Name: pkgName + ".sig", URL: base + "/assets/v" + version + "/" + pkgName + ".sig"},
			},
		}})
	})
	mux.HandleFunc("/assets/v"+version+"/"+ManifestName, func(w http.ResponseWriter, r *http.Request) {
		_ = json.NewEncoder(w).Encode(Manifest{
			Version:   version,
			Platform:  "windows-amd64",
			URL:       base + "/assets/v" + version + "/" + pkgName,
			Size:      int64(len(fullPkg)),
			Signature: sig,
			Notes:     defaultNotes(version),
		})
	})
	mux.HandleFunc("/assets/v"+version+"/"+pkgName, func(w http.ResponseWriter, r *http.Request) {
		_, _ = w.Write(chunkA)
		if f, ok := w.(http.Flusher); ok {
			f.Flush()
		}
		close(chunkASent)
		<-allowChunkB
		_, _ = w.Write(chunkB)
	})
	mux.HandleFunc("/assets/v"+version+"/"+pkgName+".sig", func(w http.ResponseWriter, r *http.Request) {
		close(sigReached)
		<-allowSig
		_, _ = w.Write([]byte(sig))
	})
	srv := httptest.NewServer(mux)
	defer srv.Close()
	base = srv.URL

	baseTransport := srv.Client().Transport
	if baseTransport == nil {
		baseTransport = http.DefaultTransport
	}
	client := &http.Client{
		Timeout: 5 * time.Minute,
		Transport: roundTripFunc(func(req *http.Request) (*http.Response, error) {
			switch req.URL.Path {
			case "/api/v1/repos/" + OwnerRepo + "/releases":
				recordDeadline("releases", req)
			case "/assets/v" + version + "/" + ManifestName:
				recordDeadline("descriptor", req)
			case "/assets/v" + version + "/" + pkgName + ".sig":
				recordDeadline("signature", req)
			}
			return baseTransport.RoundTrip(req)
		}),
	}

	root := t.TempDir()
	svc := New(Options{
		Current:   "dev",
		Root:      root,
		BaseURL:   base,
		PublicKey: pub.keyText(),
		Client:    client,
	})
	svc.Check()

	// 等待第一段字节写出，轮询直到计数 Writer 推进 Downloaded。
	<-chunkASent
	deadline := time.Now().Add(2 * time.Second)
	for time.Now().Before(deadline) {
		if svc.Status().Downloaded == int64(len(chunkA)) {
			break
		}
		time.Sleep(2 * time.Millisecond)
	}
	if got := svc.Status().Downloaded; got != int64(len(chunkA)) {
		t.Fatalf("mid-download Downloaded = %d, want %d", got, len(chunkA))
	}
	close(allowChunkB)

	// 安装器已写盘但签名尚未返回：此时必须只有 .part，绝不能提前出现 .exe。
	<-sigReached
	finalExe := filepath.Join(root, "更新", pkgName)
	partFile := finalExe + ".part"
	if _, err := os.Stat(partFile); err != nil {
		t.Fatalf("expected .part file before signature verification: %v", err)
	}
	if _, err := os.Stat(finalExe); !os.IsNotExist(err) {
		t.Fatalf("unverified .exe must not exist before signature verification: %v", err)
	}
	close(allowSig)

	snap := waitPhase(t, svc, PhaseReady)
	if snap.Phase != PhaseReady || !snap.Verified || !snap.Installable {
		t.Fatalf("phase = %+v, want ready", snap)
	}
	if _, err := os.Stat(finalExe); err != nil {
		t.Fatalf("verified .exe missing after ready: %v", err)
	}
	if _, err := os.Stat(partFile); !os.IsNotExist(err) {
		t.Fatalf(".part file should be renamed away after ready: %v", err)
	}

	deadlineMu.Lock()
	defer deadlineMu.Unlock()
	for _, kind := range []string{"releases", "descriptor", "signature"} {
		if !deadlines[kind] {
			t.Fatalf("%s request missing <=30s context timeout (got %v)", kind, deadlines)
		}
	}
}
