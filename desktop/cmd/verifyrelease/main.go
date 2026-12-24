package main

import (
	"bytes"
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"net/url"
	"os"
	"path/filepath"
	"regexp"
	"strings"

	"github.com/qinyuanj/kacha/desktop/internal/updateservice"
)

const (
	privateKeyEnv    = "MYGO_UPDATER_PRIVATE_KEY"
	publisherKeyFile = "desktop/internal/updateservice/publisher_key.txt"
	checksumsFile    = "SHA256SUMS"
)

var (
	formalVersionPattern = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)
	sha256HexPattern     = regexp.MustCompile(`^[0-9a-f]{64}$`)
	h1LinePattern        = regexp.MustCompile(`(?m)^#\s+\S`)
	h2LinePattern        = regexp.MustCompile(`(?m)^##\s+(.+)$`)
)

type manifest struct {
	Version    string `json:"version"`
	URL        string `json:"url"`
	Size       int64  `json:"size"`
	Signature  string `json:"signature"`
	Signature2 string `json:"signature2"`
	Notes      string `json:"notes"`
}

func main() {
	dir := flag.String("dir", "", "五件套发布产物目录（-check-private-key 之外必填）")
	version := flag.String("version", "", "期望版本号 X.Y.Z（可选；提供时必须与更新描述 version 一致）")
	changelog := flag.String("changelog", "", "可选：派生更新说明路径（如 build/derived/updater-changelog.md），核对 ## <版本> 节一致")
	checkPrivateKeyOnly := flag.Bool("check-private-key", false,
		"只核对 "+privateKeyEnv+" 的私钥与内置发布者公钥是否配对（构建前先跑）")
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
	if err := verifyReleaseDir(updateservice.PublisherKey(), *dir, *version, *changelog); err != nil {
		fmt.Fprintln(os.Stderr, "验签失败："+err.Error())
		os.Exit(1)
	}
	fmt.Println("验签通过：五件套齐全、SHA256SUMS 一致，安装器 .exe.sig 与更新描述 signature2 均通过内置发布者公钥验证")
}

func verifyReleaseDir(keyText, dir, expectedVersion, changelogPath string) error {
	if strings.TrimSpace(dir) == "" {
		return fmt.Errorf("-dir 必填")
	}
	if strings.TrimSpace(keyText) == "" {
		return fmt.Errorf("这次构建没有内置发布者公钥（%s 只有注释），无法确认发布者", publisherKeyFile)
	}
	key, err := updateservice.ParsePublicKey(keyText)
	if err != nil {
		return fmt.Errorf("内置发布者公钥不可用：%w", err)
	}

	descPath := filepath.Join(dir, updateservice.ManifestName)
	descBytes, err := readNonEmptyFile(descPath, updateservice.ManifestName)
	if err != nil {
		return err
	}
	var m manifest
	if err := json.Unmarshal(descBytes, &m); err != nil {
		return fmt.Errorf("更新描述不是有效 JSON：%w", err)
	}
	if !formalVersionPattern.MatchString(m.Version) {
		return fmt.Errorf("更新描述版本 %q 不是 X.Y.Z 形式的正式版本", m.Version)
	}
	if expectedVersion != "" && m.Version != expectedVersion {
		return fmt.Errorf("更新描述版本（%s）与期望版本（%s）不一致", m.Version, expectedVersion)
	}
	version := m.Version

	archiveName := updateservice.ArchiveName(version)
	installerName := "kacha-setup-" + version + "-amd64.exe"
	sigName := installerName + ".sig"

	if err := validateManifestMetadata(m, version, archiveName, changelogPath); err != nil {
		return err
	}

	archiveBytes, err := readNonEmptyFile(filepath.Join(dir, archiveName), archiveName)
	if err != nil {
		return err
	}
	installerBytes, err := readNonEmptyFile(filepath.Join(dir, installerName), installerName)
	if err != nil {
		return err
	}
	sigBytes, err := readNonEmptyFile(filepath.Join(dir, sigName), sigName)
	if err != nil {
		return err
	}
	sumsBytes, err := readNonEmptyFile(filepath.Join(dir, checksumsFile), checksumsFile)
	if err != nil {
		return err
	}

	if int64(len(archiveBytes)) != m.Size {
		return fmt.Errorf("更新描述 size（%d）与归档 %s 实际字节数（%d）不一致", m.Size, archiveName, len(archiveBytes))
	}

	files := map[string][]byte{
		archiveName:                archiveBytes,
		updateservice.ManifestName: descBytes,
		installerName:              installerBytes,
		sigName:                    sigBytes,
	}
	if err := verifyChecksumsStrict(string(sumsBytes), files); err != nil {
		return err
	}

	// 验签 1：NSIS 安装器 .exe.sig（Ed25519 对安装器 SHA-256 摘要签名）。
	installerDigest := sha256.Sum256(installerBytes)
	if err := updateservice.Verify(key, installerDigest[:], strings.TrimSpace(string(sigBytes))); err != nil {
		return fmt.Errorf("安装器签名 %s 不是这份安装器的发布者签名：%w", sigName, err)
	}

	// 验签 2：更新描述 signature2（mygo-update-file-2 声明：app/kind/target/version/from=""/sha256）。
	archiveDigest := sha256.Sum256(archiveBytes)
	if err := updateservice.VerifySignature2(key, version, archiveDigest[:], strings.TrimSpace(m.Signature2)); err != nil {
		return fmt.Errorf("更新描述 signature2 不是这份归档的发布者签名：%w", err)
	}
	if strings.TrimSpace(m.Signature) != "" {
		if err := updateservice.Verify(key, archiveDigest[:], strings.TrimSpace(m.Signature)); err != nil {
			return fmt.Errorf("更新描述旧字段 signature 与归档摘要不匹配：%w", err)
		}
	}
	return nil
}

func validateManifestMetadata(m manifest, version, archiveName, changelogPath string) error {
	parsedURL, err := url.Parse(strings.TrimSpace(m.URL))
	if err != nil || (parsedURL.Scheme != "https" && parsedURL.Scheme != "http") || parsedURL.Host == "" {
		return fmt.Errorf("更新描述 url（%q）必须是合法的 http/https 地址", m.URL)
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
	return validateManifestNotes(m.Notes, version, changelogPath)
}

func validateManifestNotes(notes, version, changelogPath string) error {
	trimmed := strings.TrimSpace(strings.ReplaceAll(notes, "\r\n", "\n"))
	if trimmed == "" {
		return fmt.Errorf("更新描述缺少说明内容（notes 为空）")
	}
	if h1LinePattern.MatchString(trimmed) {
		return fmt.Errorf("更新描述 notes 不得包含旧版一级标题（# ...），必须来自 ## %s 派生说明", version)
	}
	h2Matches := h2LinePattern.FindAllStringSubmatch(trimmed, -1)
	hasOwnH2 := false
	for _, match := range h2Matches {
		heading := strings.TrimSpace(match[1])
		fields := strings.Fields(heading)
		if len(fields) > 0 && strings.TrimPrefix(fields[0], "v") == version {
			hasOwnH2 = true
		} else {
			return fmt.Errorf("更新描述 notes 含有非当前版本的二级标题「## %s」", heading)
		}
	}
	if changelogPath != "" {
		raw, err := os.ReadFile(changelogPath)
		if err != nil {
			return fmt.Errorf("读取派生更新说明 %s 失败：%w", changelogPath, err)
		}
		sectionBody, ok := extractH2Section(string(raw), version)
		if !ok {
			return fmt.Errorf("派生更新说明 %s 缺少「## %s」标题节", changelogPath, version)
		}
		wantWithHeading := "## " + version + "\n\n" + sectionBody
		if trimmed != sectionBody && trimmed != wantWithHeading {
			return fmt.Errorf("更新描述 notes 与派生说明 %s 的「## %s」节不一致", changelogPath, version)
		}
		return nil
	}
	if !hasOwnH2 && !hasDerivedGroupHeading(trimmed) {
		return fmt.Errorf("更新描述 notes 缺少「## %s」标题或「### 新增 / 改进 / 修复」派生分组", version)
	}
	if hasOwnH2 && !hasBodyAfterH2(trimmed) {
		return fmt.Errorf("更新描述 notes 仅有「## %s」标题，缺少正文条目", version)
	}
	return nil
}

func hasBodyAfterH2(notes string) bool {
	for _, line := range strings.Split(notes, "\n") {
		s := strings.TrimSpace(line)
		if s == "" || strings.HasPrefix(s, "## ") {
			continue
		}
		return true
	}
	return false
}

func hasDerivedGroupHeading(notes string) bool {
	for _, line := range strings.Split(notes, "\n") {
		switch strings.TrimSpace(line) {
		case "### 新增", "### 改进", "### 修复":
			return true
		}
	}
	return false
}

// extractH2Section 按 MyGo ReleaseNotes 约定读取「## <version>」节的正文（不含标题行）。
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

func verifyChecksumsStrict(text string, files map[string][]byte) error {
	normalized := strings.ReplaceAll(text, "\r\n", "\n")
	normalized = strings.TrimSuffix(normalized, "\n")
	if normalized == "" {
		return fmt.Errorf("%s 为空", checksumsFile)
	}
	seen := make(map[string]string, len(files))
	for i, line := range strings.Split(normalized, "\n") {
		parts := strings.SplitN(line, "  ", 2)
		if len(parts) != 2 || !sha256HexPattern.MatchString(parts[0]) || strings.TrimSpace(parts[1]) == "" || strings.ContainsAny(parts[1], " \t") {
			return fmt.Errorf("%s 第 %d 行格式非法：%q（期望「64位小写hex  文件名」）", checksumsFile, i+1, line)
		}
		name := parts[1]
		if _, dup := seen[name]; dup {
			return fmt.Errorf("%s 存在重复条目：%s", checksumsFile, name)
		}
		if _, expected := files[name]; !expected {
			return fmt.Errorf("%s 包含多余条目：%s", checksumsFile, name)
		}
		seen[name] = parts[0]
	}
	for name, content := range files {
		want, ok := seen[name]
		if !ok {
			return fmt.Errorf("%s 缺少条目：%s", checksumsFile, name)
		}
		sum := sha256.Sum256(content)
		got := hex.EncodeToString(sum[:])
		if got != want {
			return fmt.Errorf("%s 校验失败：%s 实际为 %s，清单记录为 %s", checksumsFile, name, got, want)
		}
	}
	return nil
}

func readNonEmptyFile(path, label string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("读不了 %s：%w", label, err)
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("%s 为空文件", label)
	}
	return data, nil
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
