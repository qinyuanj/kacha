package updateservice

import (
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strconv"
	"strings"
)

var formalVersion = regexp.MustCompile(`^\d+\.\d+\.\d+$`)

var ErrNoUpdate = errors.New("updateservice: no newer formal version with complete assets")

const ManifestName = "update-windows-amd64.json"

type Asset struct {
	Name string `json:"name"`
	URL  string `json:"browser_download_url"`
}

type Release struct {
	Tag        string  `json:"tag_name"`
	Draft      bool    `json:"draft"`
	Prerelease bool    `json:"prerelease"`
	Assets     []Asset `json:"assets"`
}

type Manifest struct {
	Version   string `json:"version"`
	Platform  string `json:"platform"`
	URL       string `json:"url"`
	Size      int64  `json:"size"`
	Signature string `json:"signature"`
	Notes     string `json:"notes"`
}

type Candidate struct {
	Version      string
	Notes        string
	PackageURL   string
	SignatureURL string
	Size         int64
	Descriptor   Manifest
}

func ReleaseURL(base, ownerRepo, version string) string {
	return fmt.Sprintf("%s/%s/releases/tag/v%s", strings.TrimRight(base, "/"), ownerRepo, version)
}

func InstallerName(version string) string {
	return "kacha-setup-" + version + "-amd64.exe"
}

func formalTag(tag string) (string, bool) {
	v := strings.TrimPrefix(strings.TrimSpace(tag), "v")
	if !formalVersion.MatchString(v) {
		return "", false
	}
	return v, true
}

func parseVersion(s string) ([3]int, bool) {
	s = strings.TrimSpace(s)
	if !formalVersion.MatchString(s) {
		return [3]int{}, false
	}
	parts := strings.Split(s, ".")
	var nums [3]int
	for i := 0; i < 3; i++ {
		n, err := strconv.Atoi(parts[i])
		if err != nil || n < 0 {
			return [3]int{}, false
		}
		nums[i] = n
	}
	return nums, true
}

func compareVersions(a, b string) int {
	av, okA := parseVersion(a)
	bv, okB := parseVersion(b)
	if !okA || !okB {
		if !okA && !okB {
			return 0
		}
		if !okA {
			return -1
		}
		return 1
	}
	for i := 0; i < 3; i++ {
		if av[i] != bv[i] {
			if av[i] < bv[i] {
				return -1
			}
			return 1
		}
	}
	return 0
}

func assetNames(version string) (descriptor, pkg, sig string) {
	return ManifestName, InstallerName(version), InstallerName(version) + ".sig"
}

func findAsset(r Release, name string) (Asset, bool) {
	for _, a := range r.Assets {
		if a.Name == name {
			return a, true
		}
	}
	return Asset{}, false
}

type Pick struct {
	Version string
	Release Release
}

func candidates(releases []Release, current string) []Pick {
	var out []Pick
	for _, r := range releases {
		if r.Draft || r.Prerelease {
			continue
		}
		version, ok := formalTag(r.Tag)
		if !ok || compareVersions(version, current) <= 0 {
			continue
		}
		_, pkg, sig := assetNames(version)
		if _, ok := findAsset(r, ManifestName); !ok {
			continue
		}
		if _, ok := findAsset(r, pkg); !ok {
			continue
		}
		if _, ok := findAsset(r, sig); !ok {
			continue
		}
		out = append(out, Pick{Version: version, Release: r})
	}
	sort.SliceStable(out, func(i, j int) bool {
		return compareVersions(out[i].Version, out[j].Version) > 0
	})
	return out
}

func validateDescriptor(m Manifest, version string, release Release) error {
	if m.Version != version {
		return fmt.Errorf("描述版本 %q 与发行版本 %q 不一致", m.Version, version)
	}
	if m.Platform != "windows-amd64" {
		return fmt.Errorf("描述平台 %q 不是 windows-amd64", m.Platform)
	}
	if strings.TrimSpace(m.Signature) == "" {
		return errors.New("描述缺少发布者签名：哈希不能替代签名")
	}
	pkg, _ := findAsset(release, InstallerName(version))
	if m.URL != pkg.URL {
		return fmt.Errorf("描述里的包地址 %q 不是这份发行的安装器", m.URL)
	}
	if want := "/v" + version + "/"; !strings.Contains(m.URL, want) {
		return fmt.Errorf("包地址必须指向 v%s 的发行附件", version)
	}
	if !hasHeading(m.Notes, "# "+version) {
		return fmt.Errorf("更新描述缺少当前版本 %q 的一级标题", version)
	}
	return nil
}

func hasHeading(notes, heading string) bool {
	for _, line := range strings.Split(notes, "\n") {
		if strings.TrimRight(line, " \t") == heading {
			return true
		}
	}
	return false
}
