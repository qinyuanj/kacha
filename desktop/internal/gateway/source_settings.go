package gateway

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"

	"github.com/qinyuanj/kacha/desktop/internal/localstore"
)

// SourceKeyChange describes one per-source API key update in a transactional save.
type SourceKeyChange struct {
	Prefix string `json:"prefix"`
	Action string `json:"action"` // "replace" | "delete"
	Key    string `json:"key"`
}

// SourceSettingsRequest applies settings.json and per-source DPAPI key updates together.
type SourceSettingsRequest struct {
	WriteSettings bool              `json:"write_settings"`
	SettingsText  string            `json:"settings_text"`
	Changes       []SourceKeyChange `json:"changes"`
	Prefixes      []string          `json:"prefixes"`
}

// SourceSettingsResult reports whether settings.json was written and the authoritative
// post-commit configured state for requested source prefixes.
type SourceSettingsResult struct {
	SettingsWritten bool              `json:"settings_written"`
	Configured      map[string]bool   `json:"configured"`
	Revisions       map[string]string `json:"revisions,omitempty"`
}

type fileSnapshot struct {
	path    string
	existed bool
	data    []byte
}

type stagedFileOp struct {
	label   string
	path    string
	remove  bool
	data    []byte
	tmpPath string
	snap    fileSnapshot
}

func normalizeSourceKeyChanges(changes []SourceKeyChange) ([]SourceKeyChange, error) {
	order := make([]string, 0, len(changes))
	byPrefix := make(map[string]SourceKeyChange, len(changes))
	for _, change := range changes {
		if err := validateSourcePrefix(change.Prefix); err != nil {
			return nil, err
		}
		switch change.Action {
		case "replace":
			if strings.TrimSpace(change.Key) == "" {
				continue
			}
		case "delete":
			change.Key = ""
		default:
			return nil, fmt.Errorf("未知的来源密钥操作：%q", change.Action)
		}
		if _, exists := byPrefix[change.Prefix]; !exists {
			order = append(order, change.Prefix)
		}
		byPrefix[change.Prefix] = change
	}
	out := make([]SourceKeyChange, 0, len(order))
	for _, prefix := range order {
		out = append(out, byPrefix[prefix])
	}
	return out, nil
}

func validateSettingsSourceList(sources []sourceSetting) error {
	if len(sources) == 0 || sources[0].Prefix != DefaultSourcePrefix {
		return errors.New("内置 lzxsvn 来源必须存在且排在首位，不能删除或改名")
	}
	seen := make(map[string]struct{}, len(sources))
	for _, item := range sources {
		if err := validateSourcePrefix(item.Prefix); err != nil {
			return err
		}
		key := strings.ToLower(item.Prefix)
		if _, dup := seen[key]; dup {
			return fmt.Errorf("模型来源前缀重复：%s", item.Prefix)
		}
		seen[key] = struct{}{}
		if item.Protocol != "openai-compatible" && item.Protocol != "openai-standard" {
			return fmt.Errorf("来源 %s 的协议族不受支持", item.Prefix)
		}
		if _, err := parseSourceBaseURLForSource(item.BaseURL, item.Prefix); err != nil {
			return fmt.Errorf("来源 %s：%w", item.Prefix, err)
		}
	}
	return nil
}

func validateSettingsTextPayload(text string) (desktopSettings, error) {
	var parsed desktopSettings
	if strings.TrimSpace(text) == "" {
		return parsed, errors.New("设置内容不能为空")
	}
	var top map[string]json.RawMessage
	if err := json.Unmarshal([]byte(text), &top); err != nil || top == nil {
		return parsed, errors.New("设置内容不是有效的 JSON 对象")
	}
	var version int
	if rawVersion, ok := top["format_version"]; !ok || json.Unmarshal(rawVersion, &version) != nil || version != 1 {
		return parsed, errors.New("设置格式版本不受支持")
	}
	if err := json.Unmarshal([]byte(text), &parsed); err != nil {
		return parsed, errors.New("设置内容无法解析")
	}
	if err := validateSettingsSourceList(parsed.ModelSources); err != nil {
		return parsed, err
	}
	// Legacy top-level base_url belongs to the built-in team gateway; keep the
	// arbitrary-HTTP legacy exception but reject malformed addresses with a
	// clear migration reason instead of silently writing an unusable file.
	if strings.TrimSpace(parsed.BaseURL) != "" {
		if _, err := parseSourceBaseURLWithPolicy(parsed.BaseURL, true); err != nil {
			return parsed, fmt.Errorf("旧团队网关基础地址无效：%w", err)
		}
	}
	return parsed, nil
}

func validateExistingSettingsPayload(data []byte) error {
	var parsed struct {
		FormatVersion *int            `json:"format_version"`
		Concurrency   *int            `json:"concurrency"`
		BaseURL       *string         `json:"base_url"`
		ModelSources  json.RawMessage `json:"model_sources"`
	}
	if err := json.Unmarshal(data, &parsed); err != nil || parsed.FormatVersion == nil || *parsed.FormatVersion < 1 {
		return errors.New("现有设置文件无法解析，已保留原文件")
	}
	if *parsed.FormatVersion > 1 {
		return fmt.Errorf("现有设置由更新版本 %d 创建，当前版本不能覆盖", *parsed.FormatVersion)
	}
	if parsed.Concurrency != nil && (*parsed.Concurrency < 1 || *parsed.Concurrency > 10) {
		return errors.New("现有设置文件无效，已保留原文件")
	}
	if parsed.ModelSources != nil {
		var sources []sourceSetting
		if err := json.Unmarshal(parsed.ModelSources, &sources); err != nil || len(sources) == 0 {
			return errors.New("现有设置文件无效，已保留原文件")
		}
		if err := validateSettingsSourceList(sources); err != nil {
			return fmt.Errorf("现有设置文件无效，已保留原文件：%w", err)
		}
		return nil
	}
	baseURL := defaultTeamBaseURL
	if parsed.BaseURL != nil {
		baseURL = *parsed.BaseURL
	}
	if _, err := parseSourceBaseURLWithPolicy(baseURL, true); err != nil {
		return fmt.Errorf("现有设置文件的团队网关基础地址无效，已保留原文件：%w", err)
	}
	return nil
}

func (s *Service) encryptSecret(secret string) ([]byte, error) {
	if s.protectSecret != nil {
		return s.protectSecret(secret)
	}
	return protectCredentialBytes(secret)
}

func (s *Service) renameFile(src, dst string) error {
	if s.commitRename != nil {
		return s.commitRename(src, dst)
	}
	return os.Rename(src, dst)
}

func (s *Service) removeFile(path string) error {
	if s.commitRemove != nil {
		return s.commitRemove(path)
	}
	if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
		return err
	}
	return nil
}

func stageTempFile(targetPath string, data []byte) (string, error) {
	dir := filepath.Dir(targetPath)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return "", err
	}
	tmp, err := os.CreateTemp(dir, "."+filepath.Base(targetPath)+".*.tmp")
	if err != nil {
		return "", err
	}
	tmpName := tmp.Name()
	if _, err := tmp.Write(data); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return "", err
	}
	if err := tmp.Sync(); err != nil {
		_ = tmp.Close()
		_ = os.Remove(tmpName)
		return "", err
	}
	if err := tmp.Close(); err != nil {
		_ = os.Remove(tmpName)
		return "", err
	}
	return tmpName, nil
}

func readSnapshot(path string) (fileSnapshot, error) {
	data, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		return fileSnapshot{path: path, existed: false}, nil
	}
	if err != nil {
		return fileSnapshot{}, err
	}
	return fileSnapshot{path: path, existed: true, data: data}, nil
}

func restoreSnapshot(snap fileSnapshot) error {
	if !snap.existed {
		if err := os.Remove(snap.path); err != nil && !os.IsNotExist(err) {
			return err
		}
		return nil
	}
	tmpPath, err := stageTempFile(snap.path, snap.data)
	if err != nil {
		return err
	}
	if err := os.Rename(tmpPath, snap.path); err != nil {
		_ = os.Remove(tmpPath)
		return err
	}
	return nil
}

func rollbackOps(applied []stagedFileOp) error {
	var errs []error
	for i := len(applied) - 1; i >= 0; i-- {
		if err := restoreSnapshot(applied[i].snap); err != nil {
			errs = append(errs, fmt.Errorf("%s: %w", applied[i].label, err))
		}
	}
	return errors.Join(errs...)
}

func collectRequestedPrefixes(explicit []string, parsed desktopSettings, hasSettings bool) ([]string, error) {
	seen := make(map[string]struct{}, len(explicit)+len(parsed.ModelSources))
	out := make([]string, 0, len(explicit)+len(parsed.ModelSources))
	for _, prefix := range explicit {
		if err := validateSourcePrefix(prefix); err != nil {
			return nil, err
		}
		if _, ok := seen[prefix]; !ok {
			seen[prefix] = struct{}{}
			out = append(out, prefix)
		}
	}
	if hasSettings {
		for _, item := range parsed.ModelSources {
			if _, ok := seen[item.Prefix]; !ok {
				seen[item.Prefix] = struct{}{}
				out = append(out, item.Prefix)
			}
		}
	}
	return out, nil
}

// ApplySourceSettings atomically commits settings.json together with per-source
// DPAPI credential updates under credWriteMu + beginRootIO. All DPAPI protection
// and temp-file staging happen before touching any live file; if any commit step
// fails, every touched file (credentials and settings.json) is rolled back.
func (s *Service) ApplySourceSettings(req SourceSettingsRequest) (SourceSettingsResult, error) {
	changes, err := normalizeSourceKeyChanges(req.Changes)
	if err != nil {
		return SourceSettingsResult{}, err
	}
	var parsed desktopSettings
	if req.WriteSettings {
		parsed, err = validateSettingsTextPayload(req.SettingsText)
		if err != nil {
			return SourceSettingsResult{}, err
		}
	}
	prefixes, err := collectRequestedPrefixes(req.Prefixes, parsed, req.WriteSettings)
	if err != nil {
		return SourceSettingsResult{}, err
	}

	s.credWriteMu.Lock()
	defer s.credWriteMu.Unlock()
	root, release, err := s.beginRootIO()
	if err != nil {
		return SourceSettingsResult{}, err
	}
	defer release()

	settingsPath := filepath.Join(root, localstore.MetaDir, "settings.json")
	ops := make([]stagedFileOp, 0, len(changes)+1)
	for _, change := range changes {
		path, pathErr := credentialPath(root, change.Prefix)
		if pathErr != nil {
			return SourceSettingsResult{}, pathErr
		}
		label := fmt.Sprintf("保存来源 %s 的 API 密钥失败", change.Prefix)
		if change.Action == "delete" {
			label = fmt.Sprintf("清除来源 %s 的 API 密钥失败", change.Prefix)
		}
		op := stagedFileOp{
			label:  label,
			path:   path,
			remove: change.Action == "delete",
		}
		if !op.remove {
			encoded, protectErr := s.encryptSecret(change.Key)
			if protectErr != nil {
				return SourceSettingsResult{}, fmt.Errorf("%s：%w", op.label, protectErr)
			}
			op.data = encoded
		}
		ops = append(ops, op)
	}
	if req.WriteSettings {
		ops = append(ops, stagedFileOp{
			label: "保存设置文件失败",
			path:  settingsPath,
			data:  []byte(req.SettingsText),
		})
	}

	defer func() {
		for _, op := range ops {
			if op.tmpPath != "" {
				_ = os.Remove(op.tmpPath)
			}
		}
	}()

	// Phase 1: snapshot every live file and stage all replacement temp files.
	// Any failure here leaves every live file completely untouched.
	for i := range ops {
		snap, snapErr := readSnapshot(ops[i].path)
		if snapErr != nil {
			return SourceSettingsResult{}, fmt.Errorf("%s：%w", ops[i].label, snapErr)
		}
		if snap.existed && snap.path == settingsPath {
			if err := validateExistingSettingsPayload(snap.data); err != nil {
				return SourceSettingsResult{}, err
			}
		}
		ops[i].snap = snap
		if !ops[i].remove {
			tmpPath, stageErr := stageTempFile(ops[i].path, ops[i].data)
			if stageErr != nil {
				return SourceSettingsResult{}, fmt.Errorf("%s：%w", ops[i].label, stageErr)
			}
			ops[i].tmpPath = tmpPath
		}
	}

	// Phase 2: commit each staged file; roll back every previously applied file on error.
	applied := make([]stagedFileOp, 0, len(ops))
	for i := range ops {
		var commitErr error
		if ops[i].remove {
			commitErr = s.removeFile(ops[i].path)
		} else {
			commitErr = s.renameFile(ops[i].tmpPath, ops[i].path)
			if commitErr == nil {
				ops[i].tmpPath = ""
			}
		}
		if commitErr != nil {
			if rbErr := rollbackOps(applied); rbErr != nil {
				return SourceSettingsResult{}, fmt.Errorf("%s：%w（回滚失败：%v）", ops[i].label, commitErr, rbErr)
			}
			return SourceSettingsResult{}, fmt.Errorf("%s：%w", ops[i].label, commitErr)
		}
		applied = append(applied, ops[i])
	}

	configured := make(map[string]bool, len(prefixes))
	for _, prefix := range prefixes {
		key, loadErr := s.loadStoredSourceKey(root, prefix)
		configured[prefix] = loadErr == nil && key != ""
	}
	revisionPrefixes := make([]string, 0, len(prefixes)+len(changes))
	seenRevision := make(map[string]struct{}, len(prefixes)+len(changes))
	for _, prefix := range prefixes {
		if _, ok := seenRevision[prefix]; ok {
			continue
		}
		seenRevision[prefix] = struct{}{}
		revisionPrefixes = append(revisionPrefixes, prefix)
	}
	for _, change := range changes {
		if _, ok := seenRevision[change.Prefix]; ok {
			continue
		}
		seenRevision[change.Prefix] = struct{}{}
		revisionPrefixes = append(revisionPrefixes, change.Prefix)
	}
	revisions := make(map[string]string, len(revisionPrefixes))
	for _, prefix := range revisionPrefixes {
		key, loadErr := s.loadStoredSourceKey(root, prefix)
		if loadErr != nil || key == "" {
			revisions[prefix] = ""
			continue
		}
		revisions[prefix] = sourceCredentialRevision(prefix, key)
	}
	return SourceSettingsResult{
		SettingsWritten: req.WriteSettings,
		Configured:      configured,
		Revisions:       revisions,
	}, nil
}
