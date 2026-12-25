// Package releaseasset 统一 Go 发布工具链的发布目标与五件套产物文件名定义。
package releaseasset

import "regexp"

var formalVersionPattern = regexp.MustCompile(`^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$`)

const (
	// Target 是本项目的唯一发布目标标识。
	Target = "windows-amd64"
	// ManifestName 是 MyGo 更新描述清单文件名。
	ManifestName = "update-" + Target + ".json"
	// ChecksumsName 是覆盖四项哈希资产的清单文件名。
	ChecksumsName = "SHA256SUMS"
)

// ArchiveName 返回版本 version 的框架更新归档文件名。
func ArchiveName(version string) string {
	return "kacha-" + version + "-" + Target + ".tar.gz"
}

// InstallerName 返回版本 version 的 NSIS 安装器文件名。
func InstallerName(version string) string {
	return "kacha-setup-" + version + "-amd64.exe"
}

// InstallerSigName 返回版本 version 的 NSIS 安装器签名文件名。
func InstallerSigName(version string) string {
	return InstallerName(version) + ".sig"
}

// IsFormalVersion 判断 version 是否为正式版本号 X.Y.Z（无 v 前缀、前导零或预发布后缀）。
func IsFormalVersion(version string) bool {
	return formalVersionPattern.MatchString(version)
}
