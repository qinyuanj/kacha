package gateway

import (
	"encoding/json"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/localstore"
)

type sourceSettingsTestEntry struct {
	Prefix   string `json:"prefix"`
	BaseURL  string `json:"base_url"`
	Protocol string `json:"protocol"`
	Enabled  *bool  `json:"enabled,omitempty"`
}

func sourceEnabledPtr(v bool) *bool { return &v }

func marshalTestSettings(t *testing.T, sources ...sourceSettingsTestEntry) string {
	t.Helper()
	baseURL := ""
	if len(sources) > 0 {
		baseURL = sources[0].BaseURL
	}
	data, err := json.MarshalIndent(map[string]any{
		"format_version": 1,
		"base_url":       baseURL,
		"model_sources":  sources,
		"concurrency":    4,
	}, "", "  ")
	if err != nil {
		t.Fatal(err)
	}
	return string(data) + "\n"
}

func assertNoStagedTempFiles(t *testing.T, root string) {
	t.Helper()
	for _, dir := range []string{root, filepath.Join(root, credentialsDir), filepath.Join(root, localstore.MetaDir)} {
		entries, err := os.ReadDir(dir)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			t.Fatal(err)
		}
		for _, entry := range entries {
			if strings.HasSuffix(entry.Name(), ".tmp") {
				t.Fatalf("残留临时文件 %s", filepath.Join(dir, entry.Name()))
			}
		}
	}
}

func TestApplySourceSettingsAtomicCommitAndRollback(t *testing.T) {
	t.Run("多来源一次性提交 settings 与 DPAPI 凭据并清理旧来源", func(t *testing.T) {
		root := t.TempDir()
		svc := NewFollowing(dataroot.NewRoots(root))
		if err := svc.WriteApiKeyForSource("lzxsvn", "sk-team-v1"); err != nil {
			t.Fatal(err)
		}
		if err := svc.WriteApiKeyForSource("gone", "sk-gone-v1"); err != nil {
			t.Fatal(err)
		}
		settingsText := marshalTestSettings(t,
			sourceSettingsTestEntry{Prefix: "lzxsvn", BaseURL: "http://lzxsvn:3001", Protocol: "openai-compatible"},
			sourceSettingsTestEntry{Prefix: "openai", BaseURL: "https://api.openai.com/v1", Protocol: "openai-standard"},
		)
		res, err := svc.ApplySourceSettings(SourceSettingsRequest{
			WriteSettings: true,
			SettingsText:  settingsText,
			Changes: []SourceKeyChange{
				{Prefix: "openai", Action: "replace", Key: "sk-openai-new"},
				{Prefix: "gone", Action: "delete"},
			},
			Prefixes: []string{"lzxsvn", "openai"},
		})
		if err != nil {
			t.Fatalf("ApplySourceSettings: %v", err)
		}
		if !res.SettingsWritten || !res.Configured["lzxsvn"] || !res.Configured["openai"] {
			t.Fatalf("unexpected result = %+v", res)
		}
		gotSettings, err := os.ReadFile(filepath.Join(root, localstore.MetaDir, "settings.json"))
		if err != nil || string(gotSettings) != settingsText {
			t.Fatalf("settings.json mismatch: err=%v got=%q", err, string(gotSettings))
		}
		if strings.Contains(string(gotSettings), "sk-openai-new") {
			t.Fatal("settings.json 泄露密钥明文")
		}
		if key, err := svc.loadSourceKey("openai"); err != nil || key != "sk-openai-new" {
			t.Fatalf("openai key = %q, %v", key, err)
		}
		if ok, err := svc.HasApiKey("gone"); err != nil || ok {
			t.Fatalf("gone 应已删除：HasApiKey=%v err=%v", ok, err)
		}
		assertNoStagedTempFiles(t, root)
	})

	t.Run("DPAPI 加密失败时不改写 settings.json 也不留下半保存凭据", func(t *testing.T) {
		root := t.TempDir()
		svc := NewFollowing(dataroot.NewRoots(root))
		oldSettings := marshalTestSettings(t,
			sourceSettingsTestEntry{Prefix: "lzxsvn", BaseURL: "http://192.168.1.10:3001", Protocol: "openai-compatible"},
			sourceSettingsTestEntry{Prefix: "openai", BaseURL: "https://old.example/v1", Protocol: "openai-standard"},
		)
		settingsPath := filepath.Join(root, localstore.MetaDir, "settings.json")
		if err := os.MkdirAll(filepath.Dir(settingsPath), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(settingsPath, []byte(oldSettings), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := svc.WriteApiKeyForSource("lzxsvn", "sk-team-old"); err != nil {
			t.Fatal(err)
		}
		if err := svc.WriteApiKeyForSource("openai", "sk-openai-old"); err != nil {
			t.Fatal(err)
		}

		calls := 0
		svc.protectSecret = func(secret string) ([]byte, error) {
			calls++
			if calls == 2 {
				return nil, errors.New("DPAPI down")
			}
			return protectCredentialBytes(secret)
		}
		nextSettings := marshalTestSettings(t,
			sourceSettingsTestEntry{Prefix: "lzxsvn", BaseURL: "http://192.168.1.99:3001", Protocol: "openai-compatible"},
			sourceSettingsTestEntry{Prefix: "openai", BaseURL: "https://new.example/v1", Protocol: "openai-standard"},
			sourceSettingsTestEntry{Prefix: "relay", BaseURL: "https://relay.example/v1", Protocol: "openai-compatible"},
		)
		_, err := svc.ApplySourceSettings(SourceSettingsRequest{
			WriteSettings: true,
			SettingsText:  nextSettings,
			Changes: []SourceKeyChange{
				{Prefix: "lzxsvn", Action: "replace", Key: "sk-team-new"},
				{Prefix: "relay", Action: "replace", Key: "sk-relay-new"},
			},
			Prefixes: []string{"lzxsvn", "openai", "relay"},
		})
		if err == nil || !strings.Contains(err.Error(), "DPAPI down") {
			t.Fatalf("want DPAPI error, got %v", err)
		}
		gotSettings, _ := os.ReadFile(settingsPath)
		if string(gotSettings) != oldSettings {
			t.Fatalf("DPAPI 失败后 settings.json 被提前改写：%q", string(gotSettings))
		}
		if key, err := svc.loadSourceKey("lzxsvn"); err != nil || key != "sk-team-old" {
			t.Fatalf("lzxsvn 密钥不应被改写：got=%q err=%v", key, err)
		}
		if ok, err := svc.HasApiKey("relay"); err != nil || ok {
			t.Fatalf("失败的新增来源不应留孤儿凭据：ok=%v err=%v", ok, err)
		}
		assertNoStagedTempFiles(t, root)
	})

	t.Run("settings.json 提交失败时严格回滚已替换、新建与删除的凭据", func(t *testing.T) {
		root := t.TempDir()
		svc := NewFollowing(dataroot.NewRoots(root))
		oldSettings := marshalTestSettings(t,
			sourceSettingsTestEntry{Prefix: "lzxsvn", BaseURL: "http://lzxsvn:3001", Protocol: "openai-compatible"},
			sourceSettingsTestEntry{Prefix: "openai", BaseURL: "https://old.example/v1", Protocol: "openai-standard"},
			sourceSettingsTestEntry{Prefix: "gone", BaseURL: "https://gone.example/v1", Protocol: "openai-compatible"},
		)
		settingsPath := filepath.Join(root, localstore.MetaDir, "settings.json")
		if err := os.MkdirAll(filepath.Dir(settingsPath), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(settingsPath, []byte(oldSettings), 0o600); err != nil {
			t.Fatal(err)
		}
		for prefix, secret := range map[string]string{
			"lzxsvn": "sk-team-old",
			"openai": "sk-openai-old",
			"gone":   "sk-gone-old",
		} {
			if err := svc.WriteApiKeyForSource(prefix, secret); err != nil {
				t.Fatal(err)
			}
		}

		svc.commitRename = func(src, dst string) error {
			if dst == settingsPath {
				return errors.New("disk full on settings")
			}
			return os.Rename(src, dst)
		}
		nextSettings := marshalTestSettings(t,
			sourceSettingsTestEntry{Prefix: "lzxsvn", BaseURL: "http://lzxsvn:3001", Protocol: "openai-compatible"},
			sourceSettingsTestEntry{Prefix: "openai", BaseURL: "https://new.example/v1", Protocol: "openai-standard"},
			sourceSettingsTestEntry{Prefix: "fresh", BaseURL: "https://fresh.example/v1", Protocol: "openai-compatible"},
		)
		_, err := svc.ApplySourceSettings(SourceSettingsRequest{
			WriteSettings: true,
			SettingsText:  nextSettings,
			Changes: []SourceKeyChange{
				{Prefix: "openai", Action: "replace", Key: "sk-openai-new"},
				{Prefix: "fresh", Action: "replace", Key: "sk-fresh-new"},
				{Prefix: "gone", Action: "delete"},
			},
			Prefixes: []string{"lzxsvn", "openai", "fresh"},
		})
		if err == nil || !strings.Contains(err.Error(), "disk full on settings") {
			t.Fatalf("want settings commit error, got %v", err)
		}
		gotSettings, _ := os.ReadFile(settingsPath)
		if string(gotSettings) != oldSettings {
			t.Fatalf("settings.json 应保持原样：%q", string(gotSettings))
		}
		if key, err := svc.loadSourceKey("openai"); err != nil || key != "sk-openai-old" {
			t.Fatalf("openai 密钥未回滚回旧值：got=%q err=%v", key, err)
		}
		if key, err := svc.loadSourceKey("gone"); err != nil || key != "sk-gone-old" {
			t.Fatalf("gone 被删密钥未回滚恢复：got=%q err=%v", key, err)
		}
		if ok, err := svc.HasApiKey("fresh"); err != nil || ok {
			t.Fatalf("fresh 新建密钥未回滚删除：ok=%v err=%v", ok, err)
		}
		assertNoStagedTempFiles(t, root)
	})

	t.Run("WriteSettings=false 保护较新/不可读设置文件且迁移期拒绝", func(t *testing.T) {
		root := t.TempDir()
		roots := dataroot.NewRoots(root)
		svc := NewFollowing(roots)
		settingsPath := filepath.Join(root, localstore.MetaDir, "settings.json")
		if err := os.MkdirAll(filepath.Dir(settingsPath), 0o755); err != nil {
			t.Fatal(err)
		}
		const newerContent = `{"format_version":99}`
		if err := os.WriteFile(settingsPath, []byte(newerContent), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := svc.WriteApiKeyForSource("lzxsvn", "sk-old"); err != nil {
			t.Fatal(err)
		}
		res, err := svc.ApplySourceSettings(SourceSettingsRequest{
			WriteSettings: false,
			Changes:       []SourceKeyChange{{Prefix: "lzxsvn", Action: "delete"}},
			Prefixes:      []string{"lzxsvn"},
		})
		if err != nil {
			t.Fatalf("WriteSettings=false: %v", err)
		}
		if res.SettingsWritten || res.Configured["lzxsvn"] {
			t.Fatalf("unexpected result = %+v", res)
		}
		got, _ := os.ReadFile(settingsPath)
		if string(got) != newerContent {
			t.Fatalf("newer settings.json 被覆写：%q", string(got))
		}

		if !roots.BeginMove() {
			t.Fatal("BeginMove")
		}
		_, err = svc.ApplySourceSettings(SourceSettingsRequest{
			WriteSettings: false,
			Changes:       []SourceKeyChange{{Prefix: "lzxsvn", Action: "replace", Key: "sk-blocked"}},
			Prefixes:      []string{"lzxsvn"},
		})
		roots.EndMove()
		if !errors.Is(err, ErrMoving) {
			t.Fatalf("迁移期 err = %v, want ErrMoving", err)
		}
	})

	t.Run("WriteSettings=true 拒绝覆盖较新或损坏的现有设置并保留原文件与凭据", func(t *testing.T) {
		cases := []struct {
			name        string
			content     string
			wantErrPart string
		}{
			{name: "更新版本", content: `{"format_version":99}`, wantErrPart: "更新版本"},
			{name: "损坏 JSON", content: `{"format_version":1,`, wantErrPart: "无法解析"},
			{name: "损坏字段", content: `{"format_version":1,"concurrency":99,"model_sources":[{"prefix":"lzxsvn","base_url":"http://lzxsvn:3001","protocol":"openai-compatible"}]}`, wantErrPart: "原文件"},
		}
		for _, tc := range cases {
			t.Run(tc.name, func(t *testing.T) {
				root := t.TempDir()
				svc := NewFollowing(dataroot.NewRoots(root))
				settingsPath := filepath.Join(root, localstore.MetaDir, "settings.json")
				if err := os.MkdirAll(filepath.Dir(settingsPath), 0o755); err != nil {
					t.Fatal(err)
				}
				if err := os.WriteFile(settingsPath, []byte(tc.content), 0o600); err != nil {
					t.Fatal(err)
				}
				oldKeys := map[string]string{"lzxsvn": "sk-team-old", "openai": "sk-openai-old"}
				for prefix, secret := range oldKeys {
					if err := svc.WriteApiKeyForSource(prefix, secret); err != nil {
						t.Fatal(err)
					}
				}
				nextSettings := marshalTestSettings(t,
					sourceSettingsTestEntry{Prefix: "lzxsvn", BaseURL: "http://lzxsvn:3001", Protocol: "openai-compatible"},
					sourceSettingsTestEntry{Prefix: "fresh", BaseURL: "https://fresh.example/v1", Protocol: "openai-compatible"},
				)
				res, err := svc.ApplySourceSettings(SourceSettingsRequest{
					WriteSettings: true,
					SettingsText:  nextSettings,
					Changes: []SourceKeyChange{
						{Prefix: "lzxsvn", Action: "replace", Key: "sk-team-new"},
						{Prefix: "openai", Action: "delete"},
						{Prefix: "fresh", Action: "replace", Key: "sk-fresh-new"},
					},
					Prefixes: []string{"lzxsvn", "openai", "fresh"},
				})
				if err == nil || !strings.Contains(err.Error(), tc.wantErrPart) {
					t.Fatalf("ApplySourceSettings err = %v, want error containing %q", err, tc.wantErrPart)
				}
				if res.SettingsWritten || len(res.Configured) != 0 {
					t.Fatalf("拒绝提交时不应返回已写入结果：%+v", res)
				}
				gotSettings, readErr := os.ReadFile(settingsPath)
				if readErr != nil || string(gotSettings) != tc.content {
					t.Fatalf("原设置文件被改动：err=%v got=%q want=%q", readErr, string(gotSettings), tc.content)
				}
				for prefix, want := range oldKeys {
					got, loadErr := svc.loadSourceKey(prefix)
					if loadErr != nil || got != want {
						t.Fatalf("%s 旧凭据未保留：err=%v got=%q want=%q", prefix, loadErr, got, want)
					}
				}
				if ok, keyErr := svc.HasApiKey("fresh"); keyErr != nil || ok {
					t.Fatalf("失败的新增来源不应留下凭据：ok=%v err=%v", ok, keyErr)
				}
				assertNoStagedTempFiles(t, root)
			})
		}
	})

	t.Run("旧团队网关 lzxsvn 允许任意主机 HTTP，公网 BYOK 仍强制 HTTPS，非法旧配置拒写并保留原文件", func(t *testing.T) {
		root := t.TempDir()
		svc := NewFollowing(dataroot.NewRoots(root))
		settingsPath := filepath.Join(root, localstore.MetaDir, "settings.json")
		if err := os.MkdirAll(filepath.Dir(settingsPath), 0o755); err != nil {
			t.Fatal(err)
		}
		original := `{"format_version":1,"base_url":"http://legacy-team.example.com:3001"}`
		if err := os.WriteFile(settingsPath, []byte(original), 0o600); err != nil {
			t.Fatal(err)
		}
		if err := svc.WriteApiKeyForSource("lzxsvn", "sk-team-old"); err != nil {
			t.Fatal(err)
		}

		// 1. 内置 lzxsvn 使用旧公网 HTTP 地址 + BYOK 使用 HTTPS：允许保存且未变旧凭据保留。
		validMigration := marshalTestSettings(t,
			sourceSettingsTestEntry{Prefix: "lzxsvn", BaseURL: "http://legacy-team.example.com:3001", Protocol: "openai-compatible"},
			sourceSettingsTestEntry{Prefix: "openai", BaseURL: "https://api.openai.com/v1", Protocol: "openai-standard"},
		)
		if _, err := svc.ApplySourceSettings(SourceSettingsRequest{
			WriteSettings: true,
			SettingsText:  validMigration,
			Prefixes:      []string{"lzxsvn", "openai"},
		}); err != nil {
			t.Fatalf("lzxsvn legacy HTTP migration should succeed: %v", err)
		}
		if key, err := svc.loadSourceKey("lzxsvn"); err != nil || key != "sk-team-old" {
			t.Fatalf("旧团队网关凭据未保留：%q, %v", key, err)
		}

		// 2. 公网 BYOK 使用 HTTP：必须拒绝并保留磁盘原文件。
		badBYOK := marshalTestSettings(t,
			sourceSettingsTestEntry{Prefix: "lzxsvn", BaseURL: "http://legacy-team.example.com:3001", Protocol: "openai-compatible"},
			sourceSettingsTestEntry{Prefix: "openai", BaseURL: "http://api.example.com/v1", Protocol: "openai-standard"},
		)
		if _, err := svc.ApplySourceSettings(SourceSettingsRequest{
			WriteSettings: true,
			SettingsText:  badBYOK,
			Prefixes:      []string{"lzxsvn", "openai"},
		}); err == nil || !strings.Contains(err.Error(), "HTTPS") {
			t.Fatalf("public BYOK HTTP err = %v, want HTTPS rejection", err)
		}
		gotAfterBadBYOK, _ := os.ReadFile(settingsPath)
		if string(gotAfterBadBYOK) != validMigration {
			t.Fatalf("非法 BYOK 配置覆写了原设置文件: %q", string(gotAfterBadBYOK))
		}

		// 3. 非法旧顶层 base_url（带查询串/非法协议）必须给明确迁移失败原因并保留原文件。
		badLegacyTop := `{"format_version":1,"base_url":"ftp://legacy-team.example.com:3001","model_sources":[{"prefix":"lzxsvn","base_url":"http://legacy-team.example.com:3001","protocol":"openai-compatible"}]}`
		if _, err := svc.ApplySourceSettings(SourceSettingsRequest{
			WriteSettings: true,
			SettingsText:  badLegacyTop,
			Prefixes:      []string{"lzxsvn"},
		}); err == nil || !strings.Contains(err.Error(), "旧团队网关基础地址无效") {
			t.Fatalf("invalid legacy base_url err = %v, want explicit migration error", err)
		}
		gotAfterBadLegacy, _ := os.ReadFile(settingsPath)
		if string(gotAfterBadLegacy) != validMigration {
			t.Fatalf("非法旧 base_url 覆写了原设置文件: %q", string(gotAfterBadLegacy))
		}
	})
}

func TestSourceSettingEnabledStateValidation(t *testing.T) {
	t.Run("validateSettingsTextPayload 接受并保留 true、false 与缺失", func(t *testing.T) {
		text := marshalTestSettings(t,
			sourceSettingsTestEntry{Prefix: "lzxsvn", BaseURL: "http://lzxsvn:3001", Protocol: "openai-compatible", Enabled: sourceEnabledPtr(true)},
			sourceSettingsTestEntry{Prefix: "openai", BaseURL: "https://api.openai.com/v1", Protocol: "openai-standard", Enabled: sourceEnabledPtr(false)},
			sourceSettingsTestEntry{Prefix: "relay", BaseURL: "https://relay.example/v1", Protocol: "openai-compatible"},
		)
		if !strings.Contains(text, `"enabled": false`) {
			t.Fatalf("测试夹具应显式包含 enabled:false：%s", text)
		}
		parsed, err := validateSettingsTextPayload(text)
		if err != nil {
			t.Fatalf("validateSettingsTextPayload 不应因 enabled 拒绝：%v", err)
		}
		if len(parsed.ModelSources) != 3 {
			t.Fatalf("model_sources 数量 = %d, want 3", len(parsed.ModelSources))
		}
		if got := parsed.ModelSources[0].Enabled; got == nil || !*got {
			t.Fatalf("lzxsvn enabled = %v, want true", got)
		}
		if got := parsed.ModelSources[1].Enabled; got == nil || *got {
			t.Fatalf("openai enabled = %v, want false", got)
		}
		if got := parsed.ModelSources[2].Enabled; got != nil {
			t.Fatalf("缺失 enabled 应保持 nil，got %v", *got)
		}
	})

	t.Run("仅内置来源被停用也仍是合法设置", func(t *testing.T) {
		text := marshalTestSettings(t,
			sourceSettingsTestEntry{Prefix: "lzxsvn", BaseURL: "http://lzxsvn:3001", Protocol: "openai-compatible", Enabled: sourceEnabledPtr(false)},
		)
		parsed, err := validateSettingsTextPayload(text)
		if err != nil {
			t.Fatalf("validateSettingsTextPayload: %v", err)
		}
		if got := parsed.ModelSources[0].Enabled; got == nil || *got {
			t.Fatalf("lzxsvn enabled = %v, want false", got)
		}
		if err := validateExistingSettingsPayload([]byte(text)); err != nil {
			t.Fatalf("validateExistingSettingsPayload: %v", err)
		}
	})

	nonBoolean := []struct {
		name string
		raw  string
	}{
		{name: "字符串", raw: `"false"`},
		{name: "数字", raw: `0`},
		{name: "对象", raw: `{}`},
		{name: "数组", raw: `[]`},
		{name: "null", raw: `null`},
	}
	for _, tc := range nonBoolean {
		t.Run("非布尔 enabled 被拒绝/"+tc.name, func(t *testing.T) {
			text := `{"format_version":1,"model_sources":[{"prefix":"lzxsvn","base_url":"http://lzxsvn:3001","protocol":"openai-compatible","enabled":` + tc.raw + `}]}`
			if _, err := validateSettingsTextPayload(text); err == nil {
				t.Fatalf("validateSettingsTextPayload 应拒绝 enabled=%s", tc.raw)
			}
			existing := `{"format_version":1,"model_sources":[{"prefix":"lzxsvn","base_url":"http://lzxsvn:3001","protocol":"openai-compatible"},{"prefix":"openai","base_url":"https://api.openai.com/v1","protocol":"openai-standard","enabled":` + tc.raw + `}]}`
			if err := validateExistingSettingsPayload([]byte(existing)); err == nil {
				t.Fatalf("validateExistingSettingsPayload 应拒绝 enabled=%s", tc.raw)
			}
			root := t.TempDir()
			settingsPath := filepath.Join(root, localstore.MetaDir, "settings.json")
			if err := os.MkdirAll(filepath.Dir(settingsPath), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(settingsPath, []byte(text), 0o600); err != nil {
				t.Fatal(err)
			}
			if _, err := readSourceSettings(root); err == nil {
				t.Fatalf("readSourceSettings 应拒绝 enabled=%s", tc.raw)
			}
		})
	}

	t.Run("大小写不同的键按未知字段忽略，与 TS 精确小写读取一致", func(t *testing.T) {
		const legacy = `{"format_version":1,"base_url":"http://lzxsvn:3001","model_sources":[{"prefix":"lzxsvn","base_url":"http://lzxsvn:3001","protocol":"openai-compatible","ENABLED":"legacy","Enabled":false}]}`
		parsed, err := validateSettingsTextPayload(legacy)
		if err != nil {
			t.Fatalf("大小写不同的未知字段不应阻塞解析：%v", err)
		}
		if len(parsed.ModelSources) != 1 || parsed.ModelSources[0].Enabled != nil {
			t.Fatalf("大小写不同的键不应写入 Enabled：%+v", parsed.ModelSources)
		}
		root := t.TempDir()
		settingsPath := filepath.Join(root, localstore.MetaDir, "settings.json")
		if err := os.MkdirAll(filepath.Dir(settingsPath), 0o755); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(settingsPath, []byte(legacy), 0o600); err != nil {
			t.Fatal(err)
		}
		stored, err := readSourceSettings(root)
		if err != nil {
			t.Fatalf("旧文件大小写不同的未知字段应可读：%v", err)
		}
		if len(stored.ModelSources) != 1 || stored.ModelSources[0].Enabled != nil {
			t.Fatalf("读取不应把大小写不同的键当成 enabled：%+v", stored.ModelSources)
		}
		svc := NewFollowing(dataroot.NewRoots(root))
		if _, err := svc.ApplySourceSettings(SourceSettingsRequest{WriteSettings: true, SettingsText: legacy, Prefixes: []string{"lzxsvn"}}); err != nil {
			t.Fatalf("保留旧文件的未知大小写字段并保存：%v", err)
		}
		got, err := os.ReadFile(settingsPath)
		if err != nil || string(got) != legacy {
			t.Fatalf("保存应原样保留文本：err=%v got=%q", err, string(got))
		}
	})

	t.Run("非法 enabled 的原子保存被拒绝且不改设置、不写密钥", func(t *testing.T) {
		for _, raw := range []string{`null`, `"legacy"`} {
			root := t.TempDir()
			svc := NewFollowing(dataroot.NewRoots(root))
			old := marshalTestSettings(t,
				sourceSettingsTestEntry{Prefix: "lzxsvn", BaseURL: "http://lzxsvn:3001", Protocol: "openai-compatible", Enabled: sourceEnabledPtr(true)},
				sourceSettingsTestEntry{Prefix: "openai", BaseURL: "https://api.openai.com/v1", Protocol: "openai-standard"},
			)
			settingsPath := filepath.Join(root, localstore.MetaDir, "settings.json")
			if err := os.MkdirAll(filepath.Dir(settingsPath), 0o755); err != nil {
				t.Fatal(err)
			}
			if err := os.WriteFile(settingsPath, []byte(old), 0o600); err != nil {
				t.Fatal(err)
			}
			if err := svc.WriteApiKeyForSource("lzxsvn", "sk-team-old"); err != nil {
				t.Fatal(err)
			}
			if err := svc.WriteApiKeyForSource("openai", "sk-openai-old"); err != nil {
				t.Fatal(err)
			}
			bad := `{"format_version":1,"base_url":"http://lzxsvn:3001","model_sources":[{"prefix":"lzxsvn","base_url":"http://lzxsvn:3001","protocol":"openai-compatible"},{"prefix":"openai","base_url":"https://api.openai.com/v1","protocol":"openai-standard","enabled":` + raw + `}]}`
			_, err := svc.ApplySourceSettings(SourceSettingsRequest{
				WriteSettings: true,
				SettingsText:  bad,
				Changes:       []SourceKeyChange{{Prefix: "openai", Action: "replace", Key: "sk-openai-new"}},
				Prefixes:      []string{"lzxsvn", "openai"},
			})
			if err == nil || !strings.Contains(err.Error(), "设置内容无法解析") {
				t.Fatalf("enabled=%s 应被原子保存拒绝，got %v", raw, err)
			}
			gotSettings, readErr := os.ReadFile(settingsPath)
			if readErr != nil || string(gotSettings) != old {
				t.Fatalf("非法 enabled=%s 改写了 settings.json：err=%v got=%q", raw, readErr, string(gotSettings))
			}
			if key, keyErr := svc.loadSourceKey("openai"); keyErr != nil || key != "sk-openai-old" {
				t.Fatalf("非法 enabled=%s 写入了新密钥：key=%q err=%v", raw, key, keyErr)
			}
			if key, keyErr := svc.loadSourceKey("lzxsvn"); keyErr != nil || key != "sk-team-old" {
				t.Fatalf("非法 enabled=%s 污染了其它来源密钥：key=%q err=%v", raw, key, keyErr)
			}
			assertNoStagedTempFiles(t, root)
		}
	})
}

func TestSourceSettingEnabledStateReadWritePreserved(t *testing.T) {
	root := t.TempDir()
	svc := NewFollowing(dataroot.NewRoots(root))
	if err := svc.WriteApiKeyForSource("lzxsvn", "sk-team-old"); err != nil {
		t.Fatal(err)
	}
	if err := svc.WriteApiKeyForSource("openai", "sk-openai-old"); err != nil {
		t.Fatal(err)
	}
	settingsPath := filepath.Join(root, localstore.MetaDir, "settings.json")

	first := marshalTestSettings(t,
		sourceSettingsTestEntry{Prefix: "lzxsvn", BaseURL: "http://lzxsvn:3001", Protocol: "openai-compatible", Enabled: sourceEnabledPtr(false)},
		sourceSettingsTestEntry{Prefix: "openai", BaseURL: "https://api.openai.com/v1", Protocol: "openai-standard", Enabled: sourceEnabledPtr(true)},
		sourceSettingsTestEntry{Prefix: "relay", BaseURL: "https://relay.example/v1", Protocol: "openai-compatible"},
	)
	res, err := svc.ApplySourceSettings(SourceSettingsRequest{
		WriteSettings: true,
		SettingsText:  first,
		Prefixes:      []string{"lzxsvn", "openai", "relay"},
	})
	if err != nil {
		t.Fatalf("ApplySourceSettings 首次保存：%v", err)
	}
	if !res.SettingsWritten || !res.Configured["lzxsvn"] || !res.Configured["openai"] || res.Configured["relay"] {
		t.Fatalf("unexpected result = %+v", res)
	}
	got, err := os.ReadFile(settingsPath)
	if err != nil || string(got) != first {
		t.Fatalf("settings.json 应原样保存 TS 文本（含 enabled 布尔）：err=%v got=%q want=%q", err, string(got), first)
	}
	parsed, err := readSourceSettings(root)
	if err != nil {
		t.Fatalf("readSourceSettings: %v", err)
	}
	if len(parsed.ModelSources) != 3 {
		t.Fatalf("model_sources 数量 = %d, want 3", len(parsed.ModelSources))
	}
	if got := parsed.ModelSources[0].Enabled; got == nil || *got {
		t.Fatalf("lzxsvn enabled = %v, want false", got)
	}
	if got := parsed.ModelSources[1].Enabled; got == nil || !*got {
		t.Fatalf("openai enabled = %v, want true", got)
	}
	if got := parsed.ModelSources[2].Enabled; got != nil {
		t.Fatalf("relay 缺失 enabled 应保持 nil，got %v", *got)
	}
	// 停用只是持久化状态：Go 仍按 prefix 解析来源，不做路由阻断。
	if base, err := resolveStoredSource(root, "lzxsvn"); err != nil || base.String() != "http://lzxsvn:3001" {
		t.Fatalf("已停用来源仍应按 prefix 解析：base=%v err=%v", base, err)
	}

	// 第二次保存会把原文件当作“现有设置”校验；其中 enabled:false 不得阻塞保存。
	second := marshalTestSettings(t,
		sourceSettingsTestEntry{Prefix: "lzxsvn", BaseURL: "http://lzxsvn:3001", Protocol: "openai-compatible", Enabled: sourceEnabledPtr(true)},
		sourceSettingsTestEntry{Prefix: "openai", BaseURL: "https://api.openai.com/v1", Protocol: "openai-standard", Enabled: sourceEnabledPtr(false)},
		sourceSettingsTestEntry{Prefix: "relay", BaseURL: "https://relay.example/v1", Protocol: "openai-compatible", Enabled: sourceEnabledPtr(false)},
	)
	if _, err := svc.ApplySourceSettings(SourceSettingsRequest{
		WriteSettings: true,
		SettingsText:  second,
		Changes:       []SourceKeyChange{{Prefix: "openai", Action: "delete"}},
		Prefixes:      []string{"lzxsvn", "openai", "relay"},
	}); err != nil {
		t.Fatalf("ApplySourceSettings 覆盖含 enabled:false 的现有设置：%v", err)
	}
	got, err = os.ReadFile(settingsPath)
	if err != nil || string(got) != second {
		t.Fatalf("第二次 settings.json 应原样保存 TS 文本：err=%v got=%q want=%q", err, string(got), second)
	}
	parsed, err = readSourceSettings(root)
	if err != nil {
		t.Fatalf("readSourceSettings 第二次读取：%v", err)
	}
	if got := parsed.ModelSources[0].Enabled; got == nil || !*got {
		t.Fatalf("lzxsvn enabled = %v, want true", got)
	}
	for _, i := range []int{1, 2} {
		if got := parsed.ModelSources[i].Enabled; got == nil || *got {
			t.Fatalf("%s enabled = %v, want false", parsed.ModelSources[i].Prefix, got)
		}
	}
	if key, err := svc.loadSourceKey("openai"); err != nil || key != "" {
		t.Fatalf("停用并删除密钥后 openai key = %q, %v", key, err)
	}
	assertNoStagedTempFiles(t, root)
}
