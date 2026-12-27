package gateway

import (
	"bytes"
	"encoding/json"
	"errors"
	"fmt"
	"net"
	"net/http"
	"net/url"
	"os"
	"path"
	"path/filepath"
	"sort"
	"strings"

	"github.com/qinyuanj/kacha/desktop/internal/httpclient"
	"github.com/qinyuanj/kacha/desktop/internal/localstore"
	"github.com/qinyuanj/kacha/desktop/internal/redaction"
)

const defaultTeamBaseURL = "http://lzxsvn:3001"

type sourceSetting struct {
	Prefix   string `json:"prefix"`
	BaseURL  string `json:"base_url"`
	Protocol string `json:"protocol"`
	// Enabled is persisted by TS; nil means a legacy entry without the field,
	// which stays valid and is treated as enabled. Go only validates/reads it
	// and never writes settings.json or blocks disabled sources here.
	Enabled *bool `json:"enabled,omitempty"`
}

// UnmarshalJSON keeps unknown fields ignored while ensuring a present exact
// lowercase "enabled" is strictly a JSON boolean: null is not a boolean
// (omission is). Other-case keys stay unknown fields, matching TS JSON.parse.
func (s *sourceSetting) UnmarshalJSON(data []byte) error {
	type plain struct {
		Prefix   string `json:"prefix"`
		BaseURL  string `json:"base_url"`
		Protocol string `json:"protocol"`
	}
	var decoded plain
	if err := json.Unmarshal(data, &decoded); err != nil {
		return err
	}
	var fields map[string]json.RawMessage
	if err := json.Unmarshal(data, &fields); err != nil {
		return err
	}
	var enabled *bool
	if raw, present := fields["enabled"]; present {
		if strings.TrimSpace(string(raw)) == "null" {
			return errors.New("enabled 必须是布尔值")
		}
		var value bool
		if err := json.Unmarshal(raw, &value); err != nil {
			return errors.New("enabled 必须是布尔值")
		}
		enabled = &value
	}
	*s = sourceSetting{Prefix: decoded.Prefix, BaseURL: decoded.BaseURL, Protocol: decoded.Protocol, Enabled: enabled}
	return nil
}

type desktopSettings struct {
	BaseURL      string          `json:"base_url"`
	ModelSources []sourceSetting `json:"model_sources"`
}

// parseSourceBaseURL validates a BYOK/public source base URL: public hosts
// must use HTTPS, while LAN/loopback hosts may use HTTP.
func parseSourceBaseURL(raw string) (*url.URL, error) {
	return parseSourceBaseURLWithPolicy(raw, false)
}

// parseSourceBaseURLForSource applies the built-in lzxsvn exception: the team
// gateway (and legacy top-level base_url) historically lived on plain HTTP at
// arbitrary hosts, so lzxsvn entries keep accepting that during migration.
func parseSourceBaseURLForSource(raw, sourcePrefix string) (*url.URL, error) {
	return parseSourceBaseURLWithPolicy(raw, sourcePrefix == DefaultSourcePrefix)
}

func parseSourceBaseURLWithPolicy(raw string, allowLegacyHTTP bool) (*url.URL, error) {
	text := strings.TrimSpace(raw)
	if text == "" {
		return nil, errors.New("来源基础地址为空")
	}
	u, err := url.Parse(text)
	if err != nil {
		return nil, errors.New("来源基础地址格式无效")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return nil, errors.New("来源只支持 HTTP 或 HTTPS 地址")
	}
	if u.Hostname() == "" || u.Opaque != "" {
		return nil, errors.New("来源地址缺少主机名")
	}
	if u.User != nil {
		return nil, errors.New("来源地址不能包含用户名或密码")
	}
	if u.RawQuery != "" || u.ForceQuery || u.Fragment != "" || strings.Contains(text, "#") || strings.Contains(text, "?") {
		return nil, errors.New("来源基础地址不能包含查询参数或片段")
	}
	if strings.Contains(u.Path, "\\") {
		return nil, errors.New("来源基础地址路径无效")
	}
	for _, segment := range strings.Split(u.Path, "/") {
		if segment == "." || segment == ".." {
			return nil, errors.New("来源基础地址路径无效")
		}
	}
	if u.Scheme == "http" && !allowLegacyHTTP && !httpclient.IsLANHost(u.Hostname()) {
		return nil, errors.New("公网来源必须使用 HTTPS；HTTP 仅允许可信内网或回环地址")
	}
	u.Path = strings.TrimRight(u.Path, "/")
	u.RawPath = ""
	return u, nil
}

// canonicalSourceBaseURL normalizes scheme/host case, default ports and
// trailing slashes so frozen-base comparisons are exact on meaning rather
// than textual spelling.
func canonicalSourceBaseURL(u *url.URL) string {
	if u == nil {
		return ""
	}
	scheme := strings.ToLower(u.Scheme)
	host := strings.ToLower(u.Hostname())
	port := u.Port()
	if (scheme == "http" && port == "80") || (scheme == "https" && port == "443") {
		port = ""
	}
	hostPort := host
	if strings.Contains(host, ":") {
		hostPort = "[" + host + "]"
	}
	if port != "" {
		hostPort = net.JoinHostPort(host, port)
	}
	normalized := &url.URL{
		Scheme: scheme,
		Host:   hostPort,
		Path:   strings.TrimRight(u.Path, "/"),
	}
	return normalized.String()
}

func normalizedPort(u *url.URL) string {
	if port := u.Port(); port != "" {
		return port
	}
	if strings.EqualFold(u.Scheme, "https") {
		return "443"
	}
	return "80"
}

func sameSourceOrigin(a, b *url.URL) bool {
	if !strings.EqualFold(a.Scheme, b.Scheme) || normalizedPort(a) != normalizedPort(b) {
		return false
	}
	ah, bh := a.Hostname(), b.Hostname()
	ipA, ipB := net.ParseIP(ah), net.ParseIP(bh)
	if ipA != nil || ipB != nil {
		return ipA != nil && ipB != nil && ipA.Equal(ipB)
	}
	return strings.EqualFold(strings.TrimSuffix(ah, "."), strings.TrimSuffix(bh, "."))
}

func validRequestPath(p string) bool {
	if p == "" || !strings.HasPrefix(p, "/") || strings.Contains(p, "\\") {
		return false
	}
	if path.Clean(p) != p && path.Clean(p)+"/" != p {
		return false
	}
	for _, segment := range strings.Split(p, "/") {
		if segment == "." || segment == ".." {
			return false
		}
	}
	return true
}

// pathUnderBase requires the target path to stay under the configured source
// base path (which may itself include /v1 or an arbitrary reverse-proxy prefix).
func pathUnderBase(base, target *url.URL) bool {
	if !validRequestPath(target.Path) {
		return false
	}
	if base.Path == "" {
		return strings.HasPrefix(target.Path, "/")
	}
	return target.Path == base.Path || strings.HasPrefix(target.Path, base.Path+"/")
}

func readSourceSettings(root string) (desktopSettings, error) {
	var settings desktopSettings
	data, err := os.ReadFile(filepath.Join(root, localstore.MetaDir, "settings.json"))
	if err != nil && !os.IsNotExist(err) {
		return settings, fmt.Errorf("读取来源设置失败: %w", err)
	}
	if err == nil {
		if json.Unmarshal(data, &settings) != nil {
			return settings, errors.New("来源设置无法解析")
		}
	}
	return settings, nil
}

func resolveStoredSource(root, source string) (*url.URL, error) {
	settings, err := readSourceSettings(root)
	if err != nil {
		return nil, err
	}
	seen := make(map[string]struct{}, len(settings.ModelSources))
	var matched *sourceSetting
	for i := range settings.ModelSources {
		item := &settings.ModelSources[i]
		key := strings.ToLower(strings.TrimSpace(item.Prefix))
		if key != "" {
			if _, dup := seen[key]; dup {
				return nil, fmt.Errorf("来源设置包含重复前缀 %q", item.Prefix)
			}
			seen[key] = struct{}{}
		}
		if item.Prefix == source {
			matched = item
		}
	}
	if matched != nil {
		if matched.Protocol != "" && matched.Protocol != "openai-compatible" && matched.Protocol != "openai-standard" {
			return nil, fmt.Errorf("来源 %q 不支持该协议", source)
		}
		base, parseErr := parseSourceBaseURLForSource(matched.BaseURL, source)
		if parseErr != nil {
			return nil, fmt.Errorf("来源 %q 基础地址无效: %w", source, parseErr)
		}
		return base, nil
	}
	if source == DefaultSourcePrefix {
		fallback := strings.TrimSpace(settings.BaseURL)
		if fallback == "" {
			fallback = defaultTeamBaseURL
		}
		base, parseErr := parseSourceBaseURLWithPolicy(fallback, true)
		if parseErr != nil {
			return nil, fmt.Errorf("团队网关基础地址无效: %w", parseErr)
		}
		return base, nil
	}
	return nil, fmt.Errorf("未知模型来源 %q", source)
}

func validateTargetTransport(u *url.URL) error {
	return validateTargetTransportWithPolicy(u, false)
}

func validateTargetTransportWithPolicy(u *url.URL, allowLegacyHTTP bool) error {
	if u.User != nil {
		return errors.New("请求地址不能包含用户名或密码")
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return errors.New("请求地址只支持 HTTP 或 HTTPS")
	}
	if u.Hostname() == "" {
		return errors.New("请求地址缺少主机名")
	}
	if u.Scheme == "http" && !allowLegacyHTTP && !httpclient.IsLANHost(u.Hostname()) {
		return errors.New("公网来源必须使用 HTTPS；HTTP 仅允许可信内网或回环地址")
	}
	return nil
}

func validateStoredRequestURL(rawURL string, base *url.URL) error {
	return validateStoredRequestURLWithPolicy(rawURL, base, false)
}

func validateStoredRequestURLWithPolicy(rawURL string, base *url.URL, allowLegacyHTTP bool) error {
	target, err := url.Parse(rawURL)
	if err != nil {
		return errors.New("请求地址无效")
	}
	if err := validateTargetTransportWithPolicy(target, allowLegacyHTTP); err != nil {
		return err
	}
	if !sameSourceOrigin(base, target) || !pathUnderBase(base, target) {
		return errors.New("请求地址与所选来源的基础地址不匹配")
	}
	return nil
}

func validateDraftRequest(rawURL, method string) error {
	if method != http.MethodGet {
		return errors.New("未保存草稿只允许 GET /models 测试连接")
	}
	target, err := url.Parse(rawURL)
	if err != nil {
		return errors.New("请求地址无效")
	}
	if err := validateTargetTransport(target); err != nil {
		return err
	}
	if !strings.HasSuffix(target.Path, "/models") {
		return errors.New("未保存草稿只允许 GET /models 测试连接")
	}
	return nil
}

func validateSourceDownloadURL(target, base *url.URL) error {
	return validateSourceDownloadURLWithPolicy(target, base, false)
}

func validateSourceDownloadURLWithPolicy(target, base *url.URL, allowLegacyHTTP bool) error {
	if err := validateTargetTransportWithPolicy(target, allowLegacyHTTP); err != nil {
		return err
	}
	if !sameSourceOrigin(base, target) || !pathUnderBase(base, target) {
		return errors.New("下载地址与所选来源的基础地址不匹配")
	}
	return nil
}

// injectSourceHeaders clones caller metadata while removing every caller
// credential header, then adds the Go-owned Bearer value for this source.
func injectSourceHeaders(input map[string]string, key string) map[string]string {
	out := make(map[string]string, len(input)+1)
	for name, value := range input {
		if isSensitiveHeaderName(name) {
			continue
		}
		out[name] = value
	}
	out["Authorization"] = "Bearer " + key
	return out
}

func stripSensitiveHeaderMap(input map[string]string) map[string]string {
	out := make(map[string]string, len(input))
	for name, value := range input {
		if isSensitiveHeaderName(name) {
			continue
		}
		out[name] = value
	}
	return out
}

func extractHeaderSecrets(headers map[string]string, extra ...string) []string {
	seen := map[string]struct{}{}
	var secrets []string
	add := func(s string) {
		if s == "" {
			return
		}
		if _, ok := seen[s]; ok {
			return
		}
		seen[s] = struct{}{}
		secrets = append(secrets, s)
	}
	for _, s := range extra {
		add(s)
	}
	for name, value := range headers {
		if !isSensitiveHeaderName(name) {
			continue
		}
		trimmed := strings.TrimSpace(value)
		add(trimmed)
		if fields := strings.Fields(trimmed); len(fields) > 1 {
			token := strings.Join(fields[1:], " ")
			add(token)
			if escaped := url.QueryEscape(token); escaped != token {
				add(escaped)
			}
		} else if trimmed != "" {
			if escaped := url.QueryEscape(trimmed); escaped != trimmed {
				add(escaped)
			}
		}
	}
	sort.Slice(secrets, func(i, j int) bool {
		if len(secrets[i]) != len(secrets[j]) {
			return len(secrets[i]) > len(secrets[j])
		}
		return secrets[i] < secrets[j]
	})
	return secrets
}

func redactHeaderSecrets(text string, headers map[string]string, extra ...string) string {
	return redactTextSecrets(text, buildSecretVariants(extractHeaderSecrets(headers, extra...)))
}

func containsSecretBytes(data []byte, patterns [][]byte) bool {
	if len(data) == 0 || len(patterns) == 0 {
		return false
	}
	for _, pattern := range patterns {
		if len(pattern) > 0 && bytes.Contains(data, pattern) {
			return true
		}
	}
	return false
}

// redactSensitive is for errors/diagnostics: exact injected credentials plus
// generic pattern redaction. Successful response bodies use only exact secret
// replacement so signed result URLs and model text are not altered.
func redactSensitive(text string, headers map[string]string, extra ...string) string {
	return redaction.Redact(redactHeaderSecrets(text, headers, extra...))
}

func (s *Service) loadStoredSourceKey(root, source string) (string, error) {
	pathName, err := credentialPath(root, source)
	if err != nil {
		return "", err
	}
	return newCredentialStore(pathName).Load()
}

func (s *Service) loadSourceRequestKey(rawURL, sourcePrefix string) (string, *url.URL, error) {
	s.credWriteMu.RLock()
	defer s.credWriteMu.RUnlock()
	root, release, err := s.beginRootIO()
	if err != nil {
		return "", nil, err
	}
	defer release()
	base, err := resolveStoredSource(root, sourcePrefix)
	if err != nil {
		return "", nil, err
	}
	if err := validateStoredRequestURLWithPolicy(rawURL, base, sourcePrefix == DefaultSourcePrefix); err != nil {
		return "", nil, err
	}
	key, err := s.loadStoredSourceKey(root, sourcePrefix)
	if err != nil {
		return "", nil, err
	}
	return key, base, nil
}

type frozenSourceError struct {
	source string
	field  string
}

func (e *frozenSourceError) Error() string {
	if e.field == "base" {
		return fmt.Sprintf("来源 %q 的基础地址已变更，请刷新后重试", e.source)
	}
	return fmt.Sprintf("来源 %q 的凭据已变更，请刷新后重试", e.source)
}

// loadFrozenSource reads the current source configuration and credential
// while the caller pins the data root and credential write lock. It compares
// the normalized base URL and the opaque credential revision against the
// frozen snapshot and returns an explicit error on any change. It never echoes
// either base URL in an error.
func (s *Service) loadFrozenSource(root, sourcePrefix, expectedBaseURL, expectedCredentialRevision string) (*url.URL, string, error) {
	currentBase, err := resolveStoredSource(root, sourcePrefix)
	if err != nil {
		return nil, "", err
	}
	frozenBase, err := parseSourceBaseURLForSource(expectedBaseURL, sourcePrefix)
	if err != nil {
		return nil, "", fmt.Errorf("来源 %q 的冻结基础地址无效：%w", sourcePrefix, err)
	}
	if canonicalSourceBaseURL(currentBase) != canonicalSourceBaseURL(frozenBase) {
		return nil, "", &frozenSourceError{source: sourcePrefix, field: "base"}
	}
	key, err := s.loadStoredSourceKey(root, sourcePrefix)
	if err != nil {
		return nil, "", fmt.Errorf("来源 %q 读取凭据失败：%w", sourcePrefix, err)
	}
	if sourceCredentialRevision(sourcePrefix, key) != expectedCredentialRevision {
		return nil, "", &frozenSourceError{source: sourcePrefix, field: "credential"}
	}
	return currentBase, key, nil
}

func (s *Service) loadFrozenRequestSource(rawURL, method, sourcePrefix, expectedBaseURL, expectedCredentialRevision string) (*url.URL, string, error) {
	s.credWriteMu.RLock()
	defer s.credWriteMu.RUnlock()
	root, release, err := s.beginRootIO()
	if err != nil {
		return nil, "", err
	}
	defer release()
	base, key, err := s.loadFrozenSource(root, sourcePrefix, expectedBaseURL, expectedCredentialRevision)
	if err != nil {
		return nil, "", err
	}
	if err := validateStoredRequestURLWithPolicy(rawURL, base, sourcePrefix == DefaultSourcePrefix); err != nil {
		return nil, "", err
	}
	return base, key, nil
}

func (s *Service) RequestForSource(url, method string, headers map[string]string, body, sourcePrefix, draftApiKey string) (Response, error) {
	if err := validateSourcePrefix(sourcePrefix); err != nil {
		return Response{}, err
	}
	if draftApiKey != "" {
		if err := validateDraftRequest(url, method); err != nil {
			return Response{}, err
		}
		policy := redirectPolicy{mode: redirectDraftModels}
		return s.requestWithPolicy(url, method, injectSourceHeaders(headers, draftApiKey), body, policy, sourcePrefix)
	}
	key, base, err := s.loadSourceRequestKey(url, sourcePrefix)
	if err != nil {
		return Response{}, err
	}
	if key == "" {
		return Response{}, fmt.Errorf("来源 %q 未配置 API 密钥", sourcePrefix)
	}
	// The source key is present in the injected Authorization header, so errors,
	// response headers, text responses, and non-text response guards all protect it.
	policy := redirectPolicy{mode: redirectSavedSource, base: base, allowLegacyBaseHTTP: sourcePrefix == DefaultSourcePrefix}
	return s.requestWithPolicy(url, method, injectSourceHeaders(headers, key), body, policy, sourcePrefix)
}

// RequestForFrozenSource sends a request only if the source still has the
// exact frozen base address and credential revision. Any change fails before
// network I/O instead of silently hitting another endpoint or credential.
func (s *Service) RequestForFrozenSource(url, method string, headers map[string]string, body, sourcePrefix, expectedBaseURL, expectedCredentialRevision string) (Response, error) {
	if err := validateSourcePrefix(sourcePrefix); err != nil {
		return Response{}, err
	}
	if strings.TrimSpace(expectedBaseURL) == "" || strings.TrimSpace(expectedCredentialRevision) == "" {
		return Response{}, fmt.Errorf("来源 %q 缺少冻结的基础地址或凭据修订", sourcePrefix)
	}
	base, key, err := s.loadFrozenRequestSource(url, method, sourcePrefix, expectedBaseURL, expectedCredentialRevision)
	if err != nil {
		return Response{}, err
	}
	if key == "" {
		return Response{}, fmt.Errorf("来源 %q 未配置 API 密钥", sourcePrefix)
	}
	policy := redirectPolicy{mode: redirectSavedSource, base: base, allowLegacyBaseHTTP: sourcePrefix == DefaultSourcePrefix}
	return s.requestWithPolicy(url, method, injectSourceHeaders(headers, key), body, policy, sourcePrefix)
}
