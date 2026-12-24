package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	json "encoding/json/v2"
	"errors"
	"flag"
	"fmt"
	"io"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"time"

	"github.com/qinyuanj/kacha/desktop/internal/updateservice"
)

const (
	privateKeyEnv     = "MYGO_UPDATER_PRIVATE_KEY"
	publisherKeyFile  = "desktop/internal/updateservice/publisher_key.txt"
	checksumsFile     = "SHA256SUMS"
	maxChecksumsBytes = 64 << 10
	maxSigFileBytes   = 64 << 10
	maxChangelogBytes = 4 << 20
	maxReleaseHistory = 20 // MyGo internal/update/changelog.go 的 maxReleaseHistory
)

var (
	formalVersionPattern = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)
	historyVerPattern    = regexp.MustCompile(`^\S+$`)
	sha256HexPattern     = regexp.MustCompile(`^[0-9a-f]{64}$`)
	h1LinePattern        = regexp.MustCompile(`(?m)^#\s+\S`)
)

// manifest 字段名与 MyGo internal/update.Manifest 的 JSON tag 完全一致。
// 使用 encoding/json/v2（与 mygo.Updater.checkUpdate 相同）解析：
// 默认区分大小写、拒绝重复键、拒绝非法 UTF-8，并显式开启 RejectUnknownMembers 拒绝未知/大小写或 Unicode 折叠键。
type manifest struct {
	Version    string         `json:"version"`
	Notes      string         `json:"notes,omitempty"`
	Changelog  []releaseNote  `json:"changelog,omitempty"`
	Date       string         `json:"date,omitempty"`
	URL        string         `json:"url"`
	Size       int64          `json:"size"`
	Signature  string         `json:"signature"`
	Signature2 string         `json:"signature2,omitempty"`
	Signatures []pqSignature  `json:"signatures,omitempty"`
	AppImage   *appImageEntry `json:"appImage,omitempty"`
	Deltas     []deltaEntry   `json:"deltas,omitempty"`
	Previous   []archiveEntry `json:"previous,omitempty"`
}

type releaseNote struct {
	Version string `json:"version"`
	Notes   string `json:"notes"`
}

type pqSignature struct {
	Algorithm string `json:"algorithm"`
	Signature string `json:"signature"`
}

type deltaEntry struct {
	From       string        `json:"from"`
	URL        string        `json:"url"`
	Size       int64         `json:"size"`
	Signature  string        `json:"signature"`
	Signature2 string        `json:"signature2,omitempty"`
	Signatures []pqSignature `json:"signatures,omitempty"`
}

type archiveEntry struct {
	Version    string `json:"version"`
	URL        string `json:"url"`
	Size       int64  `json:"size"`
	Signature  string `json:"signature"`
	Signature2 string `json:"signature2,omitempty"`
}

type appImageEntry struct {
	URL        string        `json:"url"`
	Size       int64         `json:"size"`
	Signature  string        `json:"signature"`
	Signature2 string        `json:"signature2,omitempty"`
	Signatures []pqSignature `json:"signatures,omitempty"`
}

func main() {
	dir := flag.String("dir", "", "五件套发布产物目录（-check-private-key 之外必填）")
	version := flag.String("version", "", "期望版本号 X.Y.Z（可选；提供时必须与更新描述 version 一致）")
	changelog := flag.String("changelog", "", "派生更新说明路径（发布验签必填，如 build/derived/updater-changelog.md；核对 ## <版本> 节正文）")
	checkPrivateKeyOnly := flag.Bool("check-private-key", false,
		"只核对 "+privateKeyEnv+" 的私钥与内置发布者公钥是否配对（构建前先跑，无需 -changelog）")
	flag.Parse()
	if *checkPrivateKeyOnly {
		publicText, err := checkPrivateKey(os.Getenv(privateKeyEnv), updateservice.PublisherKey())
		if err != nil {
			fmt.Fprintln(os.Stderr, "私钥预检失败："+err.Error())
			os.Exit(1)
		}
		fmt.Println("私钥预检通过：私钥与内置发布者公钥配对（公钥 " + publicText + "），可以开始构建")
		return
	}
	if strings.TrimSpace(*changelog) == "" {
		fmt.Fprintln(os.Stderr, "验签失败：发布验签必须提供 -changelog 派生更新说明路径（如 build/derived/updater-changelog.md），不能只核对说明形状")
		os.Exit(1)
	}
	if err := verifyReleaseDir(updateservice.PublisherKey(), *dir, *version, *changelog); err != nil {
		fmt.Fprintln(os.Stderr, "验签失败："+err.Error())
		os.Exit(1)
	}
	fmt.Println("验签通过：五件套齐全、SHA256SUMS 一致，安装器 .exe.sig、更新描述 signature2 与派生更新说明均通过核对")
}

func verifyReleaseDir(keyText, dir, expectedVersion, changelogPath string) error {
	if strings.TrimSpace(dir) == "" {
		return fmt.Errorf("-dir 必填")
	}
	if strings.TrimSpace(changelogPath) == "" {
		return fmt.Errorf("必须提供 -changelog 派生更新说明路径：发布验签必须核对 ## <版本> 节正文与更新描述 notes 一致")
	}
	if strings.TrimSpace(keyText) == "" {
		return fmt.Errorf("这次构建没有内置发布者公钥（%s 只有注释），无法确认发布者", publisherKeyFile)
	}
	key, err := updateservice.ParsePublicKey(keyText)
	if err != nil {
		return fmt.Errorf("内置发布者公钥不可用：%w", err)
	}

	// 读取前先限长（与客户端 MaxDescriptorBytes = 1 MiB 一致），绝不把超限清单整体读入内存。
	descPath := filepath.Join(dir, updateservice.ManifestName)
	descBytes, err := readBoundedNonEmptyFile(descPath, updateservice.ManifestName, updateservice.MaxDescriptorBytes)
	if err != nil {
		return err
	}
	var m manifest
	if err := json.Unmarshal(descBytes, &m, json.RejectUnknownMembers(true)); err != nil {
		return fmt.Errorf("更新描述格式不合法（严格 JSON 校验：区分大小写、禁重复键、禁未知键）：%w", err)
	}
	if err := validateManifestShape(m); err != nil {
		return err
	}
	if !formalVersionPattern.MatchString(m.Version) {
		return fmt.Errorf("更新描述格式不合法：版本 %q 不是 X.Y.Z 形式的正式版本", m.Version)
	}
	if expectedVersion != "" && m.Version != expectedVersion {
		return fmt.Errorf("更新描述版本（%s）与期望版本（%s）不一致", m.Version, expectedVersion)
	}
	version := m.Version

	archiveName := updateservice.ArchiveName(version)
	installerName := "kacha-setup-" + version + "-amd64.exe"
	sigName := installerName + ".sig"

	if err := validateManifestMetadata(m, archiveName); err != nil {
		return err
	}
	if err := validateManifestNotes(m.Notes, version, changelogPath); err != nil {
		return err
	}

	// 归档与安装器按上限流式读取计算 SHA-256 与真实字节数，不全量载入内存。
	archiveDigest, archiveSize, err := hashFileBounded(filepath.Join(dir, archiveName), archiveName, updateservice.MaxPackageBytes)
	if err != nil {
		return err
	}
	installerDigest, _, err := hashFileBounded(filepath.Join(dir, installerName), installerName, updateservice.MaxPackageBytes)
	if err != nil {
		return err
	}
	sigBytes, err := readBoundedNonEmptyFile(filepath.Join(dir, sigName), sigName, maxSigFileBytes)
	if err != nil {
		return err
	}
	sumsBytes, err := readBoundedNonEmptyFile(filepath.Join(dir, checksumsFile), checksumsFile, maxChecksumsBytes)
	if err != nil {
		return err
	}

	if archiveSize != m.Size {
		return fmt.Errorf("更新描述 size（%d）与归档 %s 实际字节数（%d）不一致", m.Size, archiveName, archiveSize)
	}

	hashes := map[string][]byte{
		archiveName:                digestBytes(archiveDigest),
		updateservice.ManifestName: hashBytes(descBytes),
		installerName:              digestBytes(installerDigest),
		sigName:                    hashBytes(sigBytes),
	}
	if err := verifyChecksumsStrict(string(sumsBytes), hashes); err != nil {
		return err
	}

	// 两路签名独立验算、最后合并错误：既不因安装器签名先坏而短路 signature2，也不因 signature2 坏而掩盖安装器问题。
	var sigErrs []error

	// 验签 1：NSIS 安装器 .exe.sig（Ed25519 对安装器 SHA-256 摘要签名）。
	// signrelease 写出的文件末尾带一个换行符，去掉行尾换行后必须是 canonical base64（无任何空白）。
	installerSigText := strings.TrimSuffix(string(sigBytes), "\n")
	installerSigText = strings.TrimSuffix(installerSigText, "\r")
	if sig, ok := canonicalSignature(installerSigText); !ok || !ed25519.Verify(key, installerDigest[:], sig) {
		sigErrs = append(sigErrs, fmt.Errorf("安装器签名 %s 不是这份安装器的发布者签名（或非 canonical base64）", sigName))
	}

	// 验签 2：更新描述 signature2（原样字段、不 TrimSpace，canonical base64 + mygo-update-file-2 声明）。
	if err := updateservice.VerifySignature2(key, version, archiveDigest[:], m.Signature2); err != nil {
		sigErrs = append(sigErrs, fmt.Errorf("更新描述 signature2 不是这份归档的发布者签名：%w", err))
	}
	if m.Signature != "" {
		if sig, ok := canonicalSignature(m.Signature); !ok || !ed25519.Verify(key, archiveDigest[:], sig) {
			sigErrs = append(sigErrs, errors.New("更新描述旧字段 signature 与归档摘要不匹配或非 canonical base64"))
		}
	}
	return errors.Join(sigErrs...)
}

func digestBytes(d [sha256.Size]byte) []byte { return d[:] }

func hashBytes(b []byte) []byte {
	sum := sha256.Sum256(b)
	return sum[:]
}

func canonicalSignature(text string) ([]byte, bool) {
	sig, err := base64.StdEncoding.Strict().DecodeString(text)
	if err != nil || len(sig) != ed25519.SignatureSize || base64.StdEncoding.EncodeToString(sig) != text {
		return nil, false
	}
	return sig, true
}

func validateManifestShape(m manifest) error {
	if m.AppImage != nil {
		return errors.New("更新描述格式不合法：appImage 字段不适用于 windows-amd64 发布描述")
	}
	if len(m.Deltas) > 0 {
		return errors.New("更新描述格式不合法：deltas 非空；Kacha 发布只允许经 signature2 验证的全量归档（kind=archive, from 为空）")
	}
	if len(m.Changelog) > maxReleaseHistory {
		return fmt.Errorf("更新描述格式不合法：changelog 历史条数 %d 超过 MyGo 上限 %d", len(m.Changelog), maxReleaseHistory)
	}
	for i, item := range m.Changelog {
		if item.Version == "" || !historyVerPattern.MatchString(item.Version) || strings.TrimSpace(item.Notes) == "" {
			return fmt.Errorf("更新描述格式不合法：changelog 第 %d 项缺少合法 version 或非空 notes", i)
		}
	}
	if m.Date != "" {
		if _, err := time.Parse(time.RFC3339, m.Date); err != nil {
			return fmt.Errorf("更新描述格式不合法：date 不是 RFC3339 时间：%w", err)
		}
	}
	return nil
}

func validateManifestMetadata(m manifest, archiveName string) error {
	parsedURL, err := url.Parse(m.URL)
	if err != nil || (parsedURL.Scheme != "https" && parsedURL.Scheme != "http") || parsedURL.Host == "" || strings.TrimSpace(m.URL) != m.URL {
		return fmt.Errorf("更新描述 url（%q）必须是合法的 http/https 地址（无首尾空白）", m.URL)
	}
	if !strings.HasSuffix(parsedURL.Path, "/"+archiveName) {
		return fmt.Errorf("更新描述 url（%q）必须指向归档 %s", m.URL, archiveName)
	}
	if m.Size <= 0 || m.Size > updateservice.MaxPackageBytes {
		return fmt.Errorf("更新描述 size（%d）不合法", m.Size)
	}
	if strings.TrimSpace(m.Signature2) == "" {
		return fmt.Errorf("更新描述缺少 signature2：不能用哈希或旧签名替代")
	}
	return nil
}

func validateManifestNotes(notes, version, changelogPath string) error {
	trimmed := strings.TrimSpace(strings.ReplaceAll(notes, "\r\n", "\n"))
	if trimmed == "" {
		return fmt.Errorf("更新描述缺少说明内容（notes 为空）")
	}
	if h1LinePattern.MatchString(trimmed) {
		return fmt.Errorf("更新描述 notes 不得包含旧版一级标题（# ...），必须来自 ## %s 节的派生说明正文", version)
	}
	raw, err := readBoundedNonEmptyFile(changelogPath, "派生更新说明", maxChangelogBytes)
	if err != nil {
		return err
	}
	sectionBody, ok := extractH2Section(string(raw), version)
	if !ok {
		return fmt.Errorf("派生更新说明 %s 缺少「## %s」标题或非空正文节", changelogPath, version)
	}
	if strings.ReplaceAll(notes, "\r\n", "\n") != sectionBody {
		return fmt.Errorf("更新描述 notes 与派生说明 %s 的「## %s」节正文不一致（MyGo 原生 notes 不含标题行）", changelogPath, version)
	}
	return nil
}

func extractH2Section(changelog, version string) (string, bool) {
	text := strings.ReplaceAll(changelog, "\r\n", "\n")
	lines := strings.Split(text, "\n")
	start := -1
	for i, line := range lines {
		if !strings.HasPrefix(line, "## ") {
			continue
		}
		if start >= 0 {
			body := strings.TrimSpace(strings.Join(lines[start:i], "\n"))
			return body, body != ""
		}
		fields := strings.Fields(strings.TrimSpace(line[3:]))
		if len(fields) > 0 && strings.TrimPrefix(fields[0], "v") == version {
			start = i + 1
		}
	}
	if start < 0 {
		return "", false
	}
	body := strings.TrimSpace(strings.Join(lines[start:], "\n"))
	return body, body != ""
}

func verifyChecksumsStrict(text string, hashes map[string][]byte) error {
	normalized := strings.ReplaceAll(text, "\r\n", "\n")
	normalized = strings.TrimSuffix(normalized, "\n")
	if normalized == "" {
		return fmt.Errorf("%s 为空", checksumsFile)
	}
	seen := make(map[string]string, len(hashes))
	for i, line := range strings.Split(normalized, "\n") {
		parts := strings.SplitN(line, "  ", 2)
		if len(parts) != 2 || !sha256HexPattern.MatchString(parts[0]) || strings.TrimSpace(parts[1]) == "" || strings.ContainsAny(parts[1], " \t") {
			return fmt.Errorf("%s 第 %d 行格式非法：%q（期望「64位小写hex  文件名」）", checksumsFile, i+1, line)
		}
		name := parts[1]
		if _, dup := seen[name]; dup {
			return fmt.Errorf("%s 存在重复条目：%s", checksumsFile, name)
		}
		if _, expected := hashes[name]; !expected {
			return fmt.Errorf("%s 包含多余条目：%s", checksumsFile, name)
		}
		seen[name] = parts[0]
	}
	for name, digest := range hashes {
		want, ok := seen[name]
		if !ok {
			return fmt.Errorf("%s 缺少条目：%s", checksumsFile, name)
		}
		got := hex.EncodeToString(digest)
		if got != want {
			return fmt.Errorf("%s 校验失败：%s 实际为 %s，清单记录为 %s", checksumsFile, name, got, want)
		}
	}
	return nil
}

// readBoundedNonEmptyFile 最多读取 maxBytes+1 字节即判断超限，不把超大文件整体加载进内存。
func readBoundedNonEmptyFile(path, label string, maxBytes int64) ([]byte, error) {
	f, err := os.Open(path)
	if err != nil {
		return nil, fmt.Errorf("读不了 %s：%w", label, err)
	}
	defer func() { _ = f.Close() }()
	data, err := io.ReadAll(io.LimitReader(f, maxBytes+1))
	if err != nil {
		return nil, fmt.Errorf("读取 %s 失败：%w", label, err)
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("%s 为空文件", label)
	}
	if int64(len(data)) > maxBytes {
		return nil, fmt.Errorf("%s 大小超过上限（最大 %d 字节，与客户端限制一致）", label, maxBytes)
	}
	return data, nil
}

func hashFileBounded(path, label string, maxBytes int64) ([sha256.Size]byte, int64, error) {
	f, err := os.Open(path)
	if err != nil {
		return [sha256.Size]byte{}, 0, fmt.Errorf("读不了 %s：%w", label, err)
	}
	defer func() { _ = f.Close() }()
	h := sha256.New()
	n, err := io.Copy(h, io.LimitReader(f, maxBytes+1))
	if err != nil {
		return [sha256.Size]byte{}, 0, fmt.Errorf("读取 %s 失败：%w", label, err)
	}
	if n == 0 {
		return [sha256.Size]byte{}, 0, fmt.Errorf("%s 为空文件", label)
	}
	if n > maxBytes {
		return [sha256.Size]byte{}, 0, fmt.Errorf("%s 大小超过上限（最大 %d 字节）", label, maxBytes)
	}
	var sum [sha256.Size]byte
	copy(sum[:], h.Sum(nil))
	return sum, n, nil
}

func checkPrivateKey(privateKeyText, builtinKeyText string) (string, error) {
	text := strings.TrimSpace(privateKeyText)
	if text == "" {
		return "", fmt.Errorf("没有设置 %s：发布者私钥只在发布环境提供。下一步：在受限发布环境设好该变量（PowerShell 用 $env:%s）再重跑；私钥不要写进仓库、命令行参数或脚本", privateKeyEnv, privateKeyEnv)
	}
	raw, decodeErr := base64.StdEncoding.DecodeString(text)
	if decodeErr != nil {
		return "", fmt.Errorf("%s 不是 base64 的 mygo keygen 私钥：%w。下一步：用 go tool mygo keygen -o <目录> 生成一对密钥，把 mygo-update.key 的全部内容设进 %s", privateKeyEnv, decodeErr, privateKeyEnv)
	}
	if len(raw) != ed25519.PrivateKeySize {
		return "", fmt.Errorf("%s 解出 %d 字节，期望 %d 字节（mygo keygen 的 mygo-update.key）。下一步：重新生成密钥对，或改用正确的 mygo-update.key 内容", privateKeyEnv, len(raw), ed25519.PrivateKeySize)
	}
	publicText := base64.StdEncoding.EncodeToString(ed25519.PrivateKey(raw).Public().(ed25519.PublicKey))
	builtin := strings.TrimSpace(builtinKeyText)
	if builtin == "" {
		return publicText, fmt.Errorf("这次构建没有内置发布者公钥（%s 只有注释），更新入口因此关闭。下一步：把公钥 %s 写进 %s 的第一行，再重建客户端；是否采用这一对密钥由发布负责人决定", publisherKeyFile, publicText, publisherKeyFile)
	}
	key, err := updateservice.ParsePublicKey(builtin)
	if err != nil {
		return publicText, fmt.Errorf("内置发布者公钥不可用（%s 里不是 base64 的 %d 字节 Ed25519 公钥）：%w。下一步：把公钥 %s 写进该文件的第一行，再重建客户端", publisherKeyFile, ed25519.PublicKeySize, err, publicText)
	}
	if !bytes.Equal(key, ed25519.PrivateKey(raw).Public().(ed25519.PublicKey)) {
		return publicText, fmt.Errorf("私钥与内置公钥不配对：私钥推导出的公钥是 %s，内置的是 %s。下一步：先确认要发的是哪一对——沿用内置公钥就换回与它配对的私钥；改用这对新密钥就把 %s 写进 %s 并重建客户端。改好后重跑本命令，通过再开始构建", publicText, builtin, publicText, publisherKeyFile)
	}
	return publicText, nil
}
