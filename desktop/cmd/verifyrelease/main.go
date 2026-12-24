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
	"github.com/qinyuanj/kacha/internal/releaseasset"
)

const (
	privateKeyEnv     = "MYGO_UPDATER_PRIVATE_KEY"
	publisherKeyFile  = "desktop/internal/updateservice/publisher_key.txt"
	maxChecksumsBytes = 64 << 10
	maxSigFileBytes   = 64 << 10
	maxChangelogBytes = 4 << 20
)

var (
	formalVersionPattern = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)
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
	version := flag.String("version", "", "期望版本号 X.Y.Z（完整验签可选；提供时必须与更新描述 version 一致；-check-descriptor 必填）")
	changelog := flag.String("changelog", "", "派生更新说明路径（发布验签必填，如 build/derived/updater-changelog.md；核对 ## <版本> 节正文）")
	checkPrivateKeyOnly := flag.Bool("check-private-key", false,
		"只核对 "+privateKeyEnv+" 的私钥与内置发布者公钥是否配对（构建前先跑，无需 -changelog）")
	checkDescriptorOnly := flag.Bool("check-descriptor", false,
		"只校验 -dir 下 update-windows-amd64.json 的 MyGo 描述格式与必填字段（构建后使用，需 -version，无需 -changelog 或五件套其余文件）")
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
	if *checkDescriptorOnly {
		if strings.TrimSpace(*dir) == "" || strings.TrimSpace(*version) == "" {
			fmt.Fprintln(os.Stderr, "更新描述检查失败：-check-descriptor 必须同时提供 -dir 与 -version")
			os.Exit(1)
		}
		if _, _, err := verifyDescriptorFile(*dir, *version); err != nil {
			fmt.Fprintln(os.Stderr, "更新描述检查失败："+err.Error())
			os.Exit(1)
		}
		fmt.Println("更新描述检查通过：符合 MyGo 格式，版本、归档地址、size 与 signature2 字段完整")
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

	m, descBytes, err := verifyDescriptorFile(dir, expectedVersion)
	if err != nil {
		return err
	}
	version := m.Version
	archiveName := updateservice.ArchiveName(version)
	installerName := releaseasset.InstallerName(version)
	sigName := releaseasset.InstallerSigName(version)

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
	sumsBytes, err := readBoundedNonEmptyFile(filepath.Join(dir, releaseasset.ChecksumsName), releaseasset.ChecksumsName, maxChecksumsBytes)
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
	// 严格约定与 signrelease 写出的字节格式一致：恰好 <canonical base64>\n（单一 LF 行尾，无 CRLF/多空行/缺换行）。
	rawSig := string(sigBytes)
	if !strings.HasSuffix(rawSig, "\n") {
		sigErrs = append(sigErrs, fmt.Errorf("安装器签名 %s 行尾不符合约定（必须为单一 LF 换行）", sigName))
	} else if sig, ok := canonicalSignature(rawSig[:len(rawSig)-1]); !ok || !ed25519.Verify(key, installerDigest[:], sig) {
		sigErrs = append(sigErrs, fmt.Errorf("安装器签名 %s 不是这份安装器的发布者签名（或内容/行尾非 canonical base64+LF）", sigName))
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

// verifyDescriptorFile 是更新描述本身的唯一校验路径：完整五件套验签与构建后 -check-descriptor 共用。
// 只做限长读取、与客户端一致的严格 JSON 解析、形状/版本/url/size/signature2 元数据检查，不读取其余四件套文件。
func verifyDescriptorFile(dir, expectedVersion string) (manifest, []byte, error) {
	var m manifest
	// 读取前先限长（与客户端 MaxDescriptorBytes = 1 MiB 一致），绝不把超限清单整体读入内存。
	descPath := filepath.Join(dir, updateservice.ManifestName)
	descBytes, err := readBoundedNonEmptyFile(descPath, updateservice.ManifestName, updateservice.MaxDescriptorBytes)
	if err != nil {
		return m, nil, err
	}
	if err := json.Unmarshal(descBytes, &m, json.RejectUnknownMembers(true)); err != nil {
		return m, nil, fmt.Errorf("更新描述格式不合法（严格 JSON 校验：区分大小写、禁重复键、禁未知键）：%w", err)
	}
	if err := validateManifestShape(m); err != nil {
		return m, nil, err
	}
	if !formalVersionPattern.MatchString(m.Version) {
		return m, nil, fmt.Errorf("更新描述格式不合法：版本 %q 不是 X.Y.Z 形式的正式版本", m.Version)
	}
	if expectedVersion != "" && m.Version != expectedVersion {
		return m, nil, fmt.Errorf("更新描述版本（%s）与期望版本（%s）不一致", m.Version, expectedVersion)
	}
	if err := validateManifestMetadata(m, updateservice.ArchiveName(m.Version)); err != nil {
		return m, nil, err
	}
	return m, descBytes, nil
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
	// Kacha 构建前从 changelog.md 派生仅含当前版本一节的 updater-changelog.md，
	// 按钉版 MyGo update.ReleaseNotes 计算出的 history 必为空，故原生 MyGo 清单不会带非空 changelog 历史。
	if len(m.Changelog) != 0 {
		return errors.New("更新描述格式不合法：changelog 历史必须为空或缺省（派生说明只含当前版本一节）")
	}
	if m.Date != "" {
		t, err := time.Parse(time.RFC3339, m.Date)
		// MyGo 写出的 Date 固定是 time.Now().UTC().Format(time.RFC3339)（如 2026-12-24T14:35:00Z）：
		// 校验解析后的规范表示与原串逐字节一致，拒绝 +08:00、+00:00、小数秒或非 UTC 偏移形态。
		if err != nil || t.UTC().Format(time.RFC3339) != m.Date {
			return fmt.Errorf("更新描述格式不合法：date %q 不是 MyGo 规范的 UTC RFC3339 时间（YYYY-MM-DDTHH:MM:SSZ）", m.Date)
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
	if _, ok := canonicalSignature(m.Signature2); !ok {
		return fmt.Errorf("更新描述缺少有效的 signature2（必须是 canonical base64 编码的 %d 字节 Ed25519 签名，无首尾空白或换行）：不能用哈希、短串或旧签名替代", ed25519.SignatureSize)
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
	if notes != sectionBody {
		return fmt.Errorf("更新描述 notes 与派生说明 %s 的「## %s」节正文（LF 行尾）不一致（MyGo 原生 notes 不含标题行）", changelogPath, version)
	}
	return nil
}

// extractH2Section 按钉版 MyGo internal/update/changelog.go 的 ReleaseNotes 解析规则提取
// 「## <version>」节正文：识别 ``` / ~~~ 代码围栏（围栏内的 ## 标题不算）、支持 ## [1.2.0] 或带后缀标题，
// 输出统一使用 LF 行尾（strings.ReplaceAll(changelog, "\\r\\n", "\\n")）。
func extractH2Section(changelog, version string) (string, bool) {
	text := strings.ReplaceAll(changelog, "\r\n", "\n")
	version = strings.TrimPrefix(version, "v")
	notes := ""
	start, pos := 0, 0
	found := false
	section := ""
	save := func(end int) {
		if section == "" {
			return
		}
		body := strings.TrimSpace(text[start:end])
		if section == version && !found {
			notes, found = body, true
		}
	}
	var fence byte
	var width int
	for line := range strings.Lines(text) {
		mark, count, tail := changelogFence(line)
		switch {
		case width > 0:
			if mark == fence && count >= width && strings.TrimSpace(tail) == "" {
				width = 0
			}
		case count >= 3 && (mark != '`' || !strings.Contains(tail, "`")):
			fence, width = mark, count
		case strings.HasPrefix(line, "## "):
			save(pos)
			section = ""
			if fields := strings.Fields(line[3:]); len(fields) != 0 {
				section = strings.TrimPrefix(headingVersion(fields[0]), "v")
			}
			start = pos + len(line)
		}
		pos += len(line)
	}
	save(pos)
	return notes, found && notes != ""
}

// changelogFence 与 MyGo internal/update/changelog.go 的同名函数逻辑一致（最多 3 个前导空格的 ``` 或 ~~~ 围栏）。
func changelogFence(line string) (mark byte, width int, tail string) {
	rest := strings.TrimLeft(line, " ")
	if len(line)-len(rest) > 3 || len(rest) == 0 || (rest[0] != '`' && rest[0] != '~') {
		return 0, 0, ""
	}
	mark = rest[0]
	for width < len(rest) && rest[width] == mark {
		width++
	}
	return mark, width, rest[width:]
}

func headingVersion(s string) string {
	if rest, ok := strings.CutPrefix(s, "["); ok {
		s, _, _ = strings.Cut(rest, "]")
	}
	return s
}

func verifyChecksumsStrict(text string, hashes map[string][]byte) error {
	normalized := strings.ReplaceAll(text, "\r\n", "\n")
	normalized = strings.TrimSuffix(normalized, "\n")
	if normalized == "" {
		return fmt.Errorf("%s 为空", releaseasset.ChecksumsName)
	}
	seen := make(map[string]string, len(hashes))
	for i, line := range strings.Split(normalized, "\n") {
		parts := strings.SplitN(line, "  ", 2)
		if len(parts) != 2 || !sha256HexPattern.MatchString(parts[0]) || strings.TrimSpace(parts[1]) == "" || strings.ContainsAny(parts[1], " \t") {
			return fmt.Errorf("%s 第 %d 行格式非法：%q（期望「64位小写hex  文件名」）", releaseasset.ChecksumsName, i+1, line)
		}
		name := parts[1]
		if _, dup := seen[name]; dup {
			return fmt.Errorf("%s 存在重复条目：%s", releaseasset.ChecksumsName, name)
		}
		if _, expected := hashes[name]; !expected {
			return fmt.Errorf("%s 包含多余条目：%s", releaseasset.ChecksumsName, name)
		}
		seen[name] = parts[0]
	}
	for name, digest := range hashes {
		want, ok := seen[name]
		if !ok {
			return fmt.Errorf("%s 缺少条目：%s", releaseasset.ChecksumsName, name)
		}
		got := hex.EncodeToString(digest)
		if got != want {
			return fmt.Errorf("%s 校验失败：%s 实际为 %s，清单记录为 %s", releaseasset.ChecksumsName, name, got, want)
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
	// Go 的 PrivateKey.Public() 只切出尾部 32 字节而不校验种子，必须从 32 字节种子重新推导真实密钥材料。
	seedDerived := ed25519.NewKeyFromSeed(raw[:ed25519.SeedSize])
	seedPublic := seedDerived[ed25519.SeedSize:]
	publicText := base64.StdEncoding.EncodeToString(seedPublic)
	builtin := strings.TrimSpace(builtinKeyText)
	if builtin == "" {
		return publicText, fmt.Errorf("这次构建没有内置发布者公钥（%s 只有注释），更新入口因此关闭。下一步：把公钥 %s 写进 %s 的第一行，再重建客户端；是否采用这一对密钥由发布负责人决定", publisherKeyFile, publicText, publisherKeyFile)
	}
	key, err := updateservice.ParsePublicKey(builtin)
	if err != nil {
		return publicText, fmt.Errorf("内置发布者公钥不可用（%s 里不是 base64 的 %d 字节 Ed25519 公钥）：%w。下一步：把公钥 %s 写进该文件的第一行，再重建客户端", publisherKeyFile, ed25519.PublicKeySize, err, publicText)
	}
	if !bytes.Equal(key, seedPublic) {
		return publicText, fmt.Errorf("私钥与内置公钥不配对：私钥推导出的公钥是 %s，内置的是 %s。下一步：先确认要发的是哪一对——沿用内置公钥就换回与它配对的私钥；改用这对新密钥就把 %s 写进 %s 并重建客户端。改好后重跑本命令，通过再开始构建", publicText, builtin, publicText, publisherKeyFile)
	}
	// 种子匹配后再校验 64 字节材料内部一致（附带公钥尾部未被篡改）并用原样私钥试签、以内置公钥验签，
	// 证明该私钥材料确实能产出内置公钥可验证的签名，而不只是头部字段看起来配对。
	probe := []byte("kacha-mygo-updater-private-key-precheck-v1")
	if !bytes.Equal(raw, seedDerived) || !ed25519.Verify(key, probe, ed25519.Sign(ed25519.PrivateKey(raw), probe)) {
		return publicText, fmt.Errorf("%s 私钥材料内部不一致或已损坏（附带公钥与种子推导结果不符，试签未通过内置公钥验签）。下一步：重新从完整 mygo-update.key 导出 base64 私钥，不要手工拼接或改写其中字节", privateKeyEnv)
	}
	return publicText, nil
}
