package updateservice

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"os"
	"path"
	"regexp"
	"strings"
	"sync"

	"github.com/qinyuanj/kacha/desktop/internal/httpclient"
)

// cacheDirName 是数据根下的更新缓存子目录（<数据根>/更新/）。
const (
	cacheDirName = "更新"
	// ManifestName 是 MyGo 更新清单位于 Gitea Release 附件中的固定文件名。
	ManifestName = "update-windows-amd64.json"
)

// ReleaseURL 返回版本 version 在 Gitea 上的发布页面（手动下载入口）。
func ReleaseURL(base, ownerRepo, version string) string {
	return strings.TrimRight(base, "/") + "/" + ownerRepo + "/releases/tag/v" + version
}

var archiveFileNameRe = regexp.MustCompile(`^kacha-([0-9A-Za-z.-]+)-windows-amd64\.tar\.gz$`)

// ArchiveName 是版本 version 的应用归档文件名（kacha-<版本>-windows-amd64.tar.gz）。
func ArchiveName(version string) string {
	return "kacha-" + version + "-windows-amd64.tar.gz"
}

// manifestDownloadURL 把内网 Gitea 的 latest 清单地址拼出（不指向 mygo.config.ts 的占位地址）。
func manifestDownloadURL(base string) string {
	return strings.TrimRight(base, "/") + "/" + OwnerRepo + "/releases/download/latest/" + ManifestName
}

// archiveDownloadURL 按版本拼不可变标签 v<版本> 的归档下载地址（绝不走可变 latest 路径）。
func archiveDownloadURL(base, version string) string {
	return strings.TrimRight(base, "/") + "/" + OwnerRepo + "/releases/download/v" + version + "/" + ArchiveName(version)
}

// mygoManifest 是 MyGo `mygo build` 写出的 update-<target>.json 中本服务用到的字段。
type mygoManifest struct {
	Version    string `json:"version"`
	URL        string `json:"url"`
	Size       int64  `json:"size"`
	Signature  string `json:"signature"`
	Signature2 string `json:"signature2"`
	Notes      string `json:"notes"`
}

// giteaSource 实现 mygo.UpdateSource：Manifest 映射到内网 latest 清单并锁定版本；
// Open 远程模式按锁定版本映射到不可变 v<版本> 归档地址（局域网直连客户端绕过代理），
// 本地模式（Install 阶段）直接读取本地已验签缓存文件。
type giteaSource struct {
	base   string
	client *http.Client

	mu           sync.Mutex
	version      string
	manifest     mygoManifest
	localArchive string
}

func newGiteaSource(base string, client *http.Client) *giteaSource {
	if client == nil {
		client = httpclient.NewClient(0)
	}
	return &giteaSource{base: strings.TrimRight(base, "/"), client: client}
}

func (s *giteaSource) Manifest(ctx context.Context, prereleases bool) (io.ReadCloser, error) {
	// 在函数内把清单读完并关闭连接后再 defer cancel：避免提前取消 response body 流。
	reqCtx, cancel := context.WithTimeout(ctx, metadataRequestTimeout)
	defer cancel()

	req, err := http.NewRequestWithContext(reqCtx, http.MethodGet, manifestDownloadURL(s.base), nil)
	if err != nil {
		return nil, err
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("获取更新清单失败：%w", err)
	}
	defer func() { _ = resp.Body.Close() }()

	if resp.StatusCode != http.StatusOK {
		return nil, fmt.Errorf("获取更新清单失败：HTTP %d", resp.StatusCode)
	}
	data, err := io.ReadAll(io.LimitReader(resp.Body, MaxDescriptorBytes+1))
	if err != nil {
		return nil, fmt.Errorf("读取更新清单失败：%w", err)
	}
	if len(data) > MaxDescriptorBytes {
		return nil, errors.New("更新清单超过大小上限")
	}
	var m mygoManifest
	if err := json.Unmarshal(data, &m); err != nil {
		return nil, fmt.Errorf("解析更新清单失败：%w", err)
	}
	if strings.TrimSpace(m.Version) == "" || strings.TrimSpace(m.URL) == "" {
		return nil, errors.New("更新清单缺少版本或归档地址")
	}

	s.mu.Lock()
	s.manifest = m
	s.version = m.Version
	s.mu.Unlock()
	return io.NopCloser(bytes.NewReader(data)), nil
}

func (s *giteaSource) Open(ctx context.Context, rawURL string) (io.ReadCloser, error) {
	s.mu.Lock()
	local := s.localArchive
	version := s.version
	s.mu.Unlock()

	if local != "" {
		f, err := os.Open(local)
		if err != nil {
			return nil, fmt.Errorf("打开本地更新缓存失败：%w", err)
		}
		return f, nil
	}

	if version == "" {
		version = archiveVersionFromURL(rawURL)
	}
	if version == "" {
		return nil, errors.New("无法确定更新归档的目标版本")
	}
	target := archiveDownloadURL(s.base, version)
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, target, nil)
	if err != nil {
		return nil, err
	}
	resp, err := s.client.Do(req)
	if err != nil {
		return nil, fmt.Errorf("下载更新归档失败：%w", err)
	}
	if resp.StatusCode != http.StatusOK {
		_ = resp.Body.Close()
		return nil, fmt.Errorf("下载更新归档失败：HTTP %d", resp.StatusCode)
	}
	return resp.Body, nil
}

func archiveVersionFromURL(raw string) string {
	u, err := url.Parse(raw)
	if err != nil {
		return ""
	}
	m := archiveFileNameRe.FindStringSubmatch(path.Base(u.Path))
	if len(m) != 2 {
		return ""
	}
	return m[1]
}

func (s *giteaSource) setLocalArchive(path string) {
	s.mu.Lock()
	s.localArchive = path
	s.mu.Unlock()
}

func (s *giteaSource) snapshotManifest() mygoManifest {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.manifest
}
