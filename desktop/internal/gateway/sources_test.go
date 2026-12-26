package gateway

import (
	"errors"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
)

func TestSourceCredentialIsolationAndLegacyCompatibility(t *testing.T) {
	r1, r2 := t.TempDir(), t.TempDir()
	roots := dataroot.NewRoots(r1)
	svc := NewFollowing(roots)

	if err := svc.WriteApiKeyForSource("lzxsvn", "sk-legacy-key"); err != nil {
		t.Fatalf("WriteApiKeyForSource(lzxsvn): %v", err)
	}
	legacyPath := filepath.Join(r1, keyFile)
	if _, err := os.Stat(legacyPath); err != nil {
		t.Fatalf("lzxsvn 未写入既有 api-key.protected: %v", err)
	}
	if err := svc.WriteApiKeyForSource("openai", "sk-openai-key"); err != nil {
		t.Fatalf("WriteApiKeyForSource(openai): %v", err)
	}
	openaiPath := filepath.Join(r1, credentialsDir, "openai.protected")
	raw, err := os.ReadFile(openaiPath)
	if err != nil {
		t.Fatalf("BYOK 未写入独立凭据文件: %v", err)
	}
	if strings.Contains(string(raw), "sk-openai-key") {
		t.Fatal("DPAPI 凭据文件包含明文")
	}
	if _, err := os.Stat(filepath.Join(r1, credentialsDir, "lzxsvn.protected")); !os.IsNotExist(err) {
		t.Fatalf("lzxsvn 不应另建 credentials 文件: %v", err)
	}
	for _, source := range []string{"lzxsvn", "openai"} {
		ok, err := svc.HasApiKey(source)
		if err != nil || !ok {
			t.Fatalf("HasApiKey(%s) = %v, %v; want true, nil", source, ok, err)
		}
	}
	if ok, err := svc.HasApiKey("missing"); err != nil || ok {
		t.Fatalf("HasApiKey(missing) = %v, %v; want false, nil", ok, err)
	}

	for _, bad := range []string{"", "OpenAI", "open_ai", "../escape", "a/b", "-openai", "openai-", "openai--x"} {
		if err := svc.WriteApiKeyForSource(bad, "sk-bad"); !errors.Is(err, ErrInvalidSource) {
			t.Fatalf("WriteApiKeyForSource(%q) err = %v, want ErrInvalidSource", bad, err)
		}
		if _, err := svc.HasApiKey(bad); !errors.Is(err, ErrInvalidSource) {
			t.Fatalf("HasApiKey(%q) err = %v, want ErrInvalidSource", bad, err)
		}
	}

	// 写空只删该来源；删 lzxsvn 不影响 BYOK。
	if err := svc.WriteApiKeyForSource("openai", ""); err != nil {
		t.Fatalf("清空 openai: %v", err)
	}
	if ok, err := svc.HasApiKey("openai"); err != nil || ok {
		t.Fatalf("清空后 HasApiKey(openai) = %v, %v", ok, err)
	}
	if ok, err := svc.HasApiKey("lzxsvn"); err != nil || !ok {
		t.Fatalf("清空 openai 误伤 lzxsvn: %v, %v", ok, err)
	}

	// 切根跟随且不泄露旧根凭据。
	roots.Switch(r2)
	if ok, err := svc.HasApiKey("lzxsvn"); err != nil || ok {
		t.Fatalf("新根 HasApiKey(lzxsvn) = %v, %v; want false, nil", ok, err)
	}
	roots.Switch(r1)

	// 损坏密文必须显式报错，不能伪装成未配置。
	if err := os.WriteFile(filepath.Join(r1, credentialsDir, "broken.protected"), []byte("not-dpapi"), 0o600); err != nil {
		t.Fatal(err)
	}
	if ok, err := svc.HasApiKey("broken"); err == nil || ok {
		t.Fatalf("HasApiKey(broken) = %v, %v; want false, non-nil error", ok, err)
	}
}

func TestBoundReservedSourcePrefixCredentialsRoundTrip(t *testing.T) {
	roots := dataroot.NewRoots(t.TempDir())
	port := NewBound(NewFollowing(roots))
	sources := []string{"con", "prn", "aux", "nul", "com1", "com9", "lpt1", "lpt9", "con-team"}
	for _, source := range sources {
		if err := port.WriteApiKeyForSource(source, "fixture-"+source); err != nil {
			t.Fatalf("save %s: %v", source, err)
		}
	}
	svc := NewFollowing(roots)
	reloaded := NewBound(svc)
	for _, source := range sources {
		if ok, err := reloaded.HasApiKey(source); err != nil || !ok {
			t.Fatalf("reload %s: configured=%v err=%v", source, ok, err)
		}
		if key, err := svc.loadSourceKey(source); err != nil || key != "fixture-"+source {
			t.Fatalf("wrong credential for %s: %v", source, err)
		}
		if err := reloaded.DeleteApiKeyForSource(source); err != nil {
			t.Fatalf("delete %s: %v", source, err)
		}
		if ok, err := reloaded.HasApiKey(source); err != nil || ok {
			t.Fatalf("after delete %s: configured=%v err=%v", source, ok, err)
		}
	}
}

func TestSourceCredentialMovingAndStoredSecrets(t *testing.T) {
	roots := dataroot.NewRoots(t.TempDir())
	svc := NewFollowing(roots)
	for source, key := range map[string]string{
		"lzxsvn":  "sk-team-secret",
		"openai":  "plain-provider-secret-openai",
		"relay-2": "another-arbitrary-secret",
	} {
		if err := svc.WriteApiKeyForSource(source, key); err != nil {
			t.Fatalf("WriteApiKeyForSource(%s): %v", source, err)
		}
	}
	got, err := svc.StoredSecrets()
	if err != nil {
		t.Fatalf("StoredSecrets: %v", err)
	}
	sort.Strings(got)
	want := []string{"another-arbitrary-secret", "plain-provider-secret-openai", "sk-team-secret"}
	sort.Strings(want)
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("StoredSecrets = %q, want %q", got, want)
	}
	if err := os.WriteFile(filepath.Join(roots.Current(), credentialsDir, "aaa-corrupt.protected"), []byte("not-dpapi"), 0o600); err != nil {
		t.Fatal(err)
	}
	partial, joinErr := svc.StoredSecrets()
	sort.Strings(partial)
	if joinErr == nil || !reflect.DeepEqual(partial, want) {
		t.Fatalf("单文件损坏不得遮住其它可读密钥: partial=%q err=%v", partial, joinErr)
	}

	if !roots.BeginMove() {
		t.Fatal("BeginMove")
	}
	if err := svc.WriteApiKeyForSource("openai", "sk-blocked"); !errors.Is(err, ErrMoving) {
		t.Fatalf("迁移期写 err = %v, want ErrMoving", err)
	}
	if err := svc.DeleteApiKeyForSource("openai"); !errors.Is(err, ErrMoving) {
		t.Fatalf("迁移期删 err = %v, want ErrMoving", err)
	}
	if err := svc.WriteApiKey("sk-legacy-blocked"); !errors.Is(err, ErrMoving) {
		t.Fatalf("旧 WriteApiKey 迁移期 err = %v, want ErrMoving", err)
	}
	roots.EndMove()
}

func TestBoundHidesPlaintextReadAndExposesSourceMethods(t *testing.T) {
	typ := reflect.TypeOf((*Bound)(nil))
	got := map[string]bool{}
	for i := 0; i < typ.NumMethod(); i++ {
		got[typ.Method(i).Name] = true
	}
	for _, name := range []string{
		"HasApiKey", "WriteApiKeyForSource", "DeleteApiKeyForSource", "ApplySourceSettings",
		"RequestForSource", "RequestForFrozenSource", "SourceCredentialRevision",
		"Request", "DownloadToFile", "CancelDownload",
	} {
		if !got[name] {
			t.Fatalf("Gateway Bound 缺少导出方法 %s；现有 %v", name, got)
		}
	}
	for _, name := range []string{"ReadApiKey", "StoredSecrets"} {
		if got[name] {
			t.Fatalf("Gateway Bound 不得暴露 %s", name)
		}
	}
}
