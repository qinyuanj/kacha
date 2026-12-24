// signrelease 在发布环境给 NSIS 安装器签名并写出五件套的 SHA256SUMS（#164 / #317）。
//
// 框架 `go tool mygo build` 在注入 MYGO_UPDATER_PRIVATE_KEY 时已产出更新归档
// `kacha-<版本>-windows-amd64.tar.gz` 与更新描述 `update-windows-amd64.json`（含 signature2）。
// 本工具绝不改写框架产出的 `update-windows-amd64.json`：执行前先确认同目录已存在且非空，
// 随后仅对 NSIS 安装器 SHA-256 摘要签发 `.exe.sig`，并写出覆盖归档、更新描述、安装器、`.exe.sig`
// 四者的 `SHA256SUMS`（连同自身组成五件套）。私钥只从环境变量读，不进仓库、不进资产、不打印。
//
// 用法（在仓库根）：
//
//	go run ./tools/signrelease -installer build/windows-amd64/kacha-setup-1.9.7-amd64.exe \
//	    -version 1.9.7 -out build/windows-amd64
//
// 验签走 desktop/cmd/verifyrelease：内置公钥在 desktop/internal/updateservice 下，
// 由发布门禁与发布脚本统一调用。
package main

import (
	"crypto/ed25519"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"flag"
	"fmt"
	"os"
	"path/filepath"
	"regexp"
	"slices"
	"strings"

	"github.com/qinyuanj/kacha/internal/releaseasset"
)

type frameworkDescriptor struct {
	Version    string `json:"version"`
	Signature2 string `json:"signature2"`
}

var formalVersion = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)

func main() {
	installer := flag.String("installer", "", "安装器路径（必填）")
	version := flag.String("version", "", "版本号 X.Y.Z（必填）")
	out := flag.String("out", "", "输出目录（可选，默认与安装器同目录；若指定须与安装器同目录）")
	flag.Parse()
	if err := run(*installer, *version, *out); err != nil {
		fmt.Fprintln(os.Stderr, "签名失败："+err.Error())
		os.Exit(1)
	}
}

func run(installer, version, out string) error {
	if installer == "" || version == "" {
		return fmt.Errorf("-installer 与 -version 都是必填")
	}
	if !formalVersion.MatchString(version) {
		return fmt.Errorf("版本 %q 不是 X.Y.Z 形式的正式版本", version)
	}
	key, err := signingKey()
	if err != nil {
		return err
	}
	installerName := releaseasset.InstallerName(version)
	if filepath.Base(installer) != installerName {
		return fmt.Errorf("安装器文件名必须是 %s，当前是 %s", installerName, filepath.Base(installer))
	}
	installerDir := filepath.Dir(installer)
	dir := out
	if dir == "" {
		dir = installerDir
	} else {
		absInstallerDir, err1 := filepath.Abs(installerDir)
		absOut, err2 := filepath.Abs(dir)
		if err1 == nil && err2 == nil && !strings.EqualFold(filepath.Clean(absInstallerDir), filepath.Clean(absOut)) {
			return fmt.Errorf("-out（%s）必须与安装器所在目录（%s）一致，确保五件套位于同一目录", dir, installerDir)
		}
	}

	pkgBytes, err := readNonEmpty(installer, installerName)
	if err != nil {
		return err
	}
	archiveName := releaseasset.ArchiveName(version)
	archiveBytes, err := readNonEmpty(filepath.Join(dir, archiveName), archiveName)
	if err != nil {
		return fmt.Errorf("缺少框架更新归档（请先用 --require-signing 正式构建）：%w", err)
	}
	descriptorBytes, err := readNonEmpty(filepath.Join(dir, releaseasset.ManifestName), releaseasset.ManifestName)
	if err != nil {
		return fmt.Errorf("缺少框架更新描述（请先用 --require-signing 正式构建）：%w", err)
	}
	var desc frameworkDescriptor
	if err := json.Unmarshal(descriptorBytes, &desc); err != nil {
		return fmt.Errorf("框架更新描述 %s 不是有效 JSON：%w", releaseasset.ManifestName, err)
	}
	if desc.Version != version {
		return fmt.Errorf("框架更新描述 %s 的 version（%q）与本次发布版本 %q 不一致", releaseasset.ManifestName, desc.Version, version)
	}
	if strings.TrimSpace(desc.Signature2) == "" {
		return fmt.Errorf("框架更新描述 %s 缺少 signature2（不是 MyGo 正式签名构建产物）", releaseasset.ManifestName)
	}

	pkgSum := sha256.Sum256(pkgBytes)
	sig := base64.StdEncoding.EncodeToString(ed25519.Sign(key, pkgSum[:]))
	sigName := releaseasset.InstallerSigName(version)
	sigBytes := []byte(sig + "\n")
	if err := os.WriteFile(filepath.Join(dir, sigName), sigBytes, 0o644); err != nil {
		return err
	}

	entries := map[string][]byte{
		archiveName:               archiveBytes,
		releaseasset.ManifestName: descriptorBytes,
		installerName:             pkgBytes,
		sigName:                   sigBytes,
	}
	names := make([]string, 0, len(entries))
	for name := range entries {
		names = append(names, name)
	}
	slices.Sort(names)

	var sums strings.Builder
	for _, name := range names {
		sum := sha256.Sum256(entries[name])
		fmt.Fprintf(&sums, "%s  %s\n", hex.EncodeToString(sum[:]), name)
	}
	return os.WriteFile(filepath.Join(dir, releaseasset.ChecksumsName), []byte(sums.String()), 0o644)
}

func readNonEmpty(path, label string) ([]byte, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("读取 %s 失败：%w", label, err)
	}
	if len(data) == 0 {
		return nil, fmt.Errorf("%s 为空文件", label)
	}
	return data, nil
}

// signingKey 只从环境变量读私钥：私钥不进仓库，也不从文件路径推断。
func signingKey() (ed25519.PrivateKey, error) {
	text := strings.TrimSpace(os.Getenv("MYGO_UPDATER_PRIVATE_KEY"))
	if text == "" {
		return nil, fmt.Errorf("没有设置 MYGO_UPDATER_PRIVATE_KEY：发布者私钥只在发布环境提供")
	}
	raw, err := base64.StdEncoding.DecodeString(text)
	if err != nil {
		return nil, fmt.Errorf("私钥不是 base64：%w", err)
	}
	if len(raw) != ed25519.PrivateKeySize {
		return nil, fmt.Errorf("私钥长度是 %d，期望 %d（mygo keygen 的 mygo-update.key）", len(raw), ed25519.PrivateKeySize)
	}
	return ed25519.PrivateKey(raw), nil
}
