package gateway

import (
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"sync/atomic"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
)

func TestSourceCredentialRevisionOpaqueAndChangesWithKey(t *testing.T) {
	root := t.TempDir()
	roots := dataroot.NewRoots(root)
	svc := NewFollowing(roots)

	if _, err := svc.SourceCredentialRevision("bad prefix"); !errors.Is(err, ErrInvalidSource) {
		t.Fatalf("invalid prefix err = %v, want ErrInvalidSource", err)
	}
	if rev, err := svc.SourceCredentialRevision("openai"); err != nil || rev != "" {
		t.Fatalf("missing key revision = %q, %v; want empty", rev, err)
	}

	const secret1 = "opaque-provider-secret-one"
	if err := svc.WriteApiKeyForSource("openai", secret1); err != nil {
		t.Fatal(err)
	}
	rev1, err := svc.SourceCredentialRevision("openai")
	if err != nil {
		t.Fatal(err)
	}
	if len(rev1) != 64 {
		t.Fatalf("revision length = %d, want 64 hex chars", len(rev1))
	}
	if _, err := hex.DecodeString(rev1); err != nil {
		t.Fatalf("revision is not hex: %v", err)
	}
	if rev1 == secret1 || strings.Contains(rev1, secret1) || strings.Contains(rev1, "opaque") {
		t.Fatalf("revision exposes raw key material: %q", rev1)
	}
	if again, err := svc.SourceCredentialRevision("openai"); err != nil || again != rev1 {
		t.Fatalf("revision not stable: %q, %v", again, err)
	}

	// Domain separation includes the source prefix for the same key bytes.
	if err := svc.WriteApiKeyForSource("lzxsvn", secret1); err != nil {
		t.Fatal(err)
	}
	teamRev, err := svc.SourceCredentialRevision("lzxsvn")
	if err != nil || teamRev == "" || teamRev == rev1 {
		t.Fatalf("same key in another source should have a distinct revision: %q, %v", teamRev, err)
	}

	if err := svc.WriteApiKeyForSource("openai", "opaque-provider-secret-two"); err != nil {
		t.Fatal(err)
	}
	rev2, err := svc.SourceCredentialRevision("openai")
	if err != nil || rev2 == "" || rev2 == rev1 {
		t.Fatalf("rotated key revision = %q, %v; want changed", rev2, err)
	}
	if err := svc.WriteApiKeyForSource("openai", ""); err != nil {
		t.Fatal(err)
	}
	if rev, err := svc.SourceCredentialRevision("openai"); err != nil || rev != "" {
		t.Fatalf("deleted key revision = %q, %v; want empty", rev, err)
	}

	if err := svc.WriteApiKeyForSource("openai", "opaque-provider-secret-three"); err != nil {
		t.Fatal(err)
	}
	if !roots.BeginMove() {
		t.Fatal("BeginMove")
	}
	if _, err := svc.SourceCredentialRevision("openai"); !errors.Is(err, ErrMoving) {
		t.Fatalf("moving revision err = %v, want ErrMoving", err)
	}
	roots.EndMove()
	roots.Switch(t.TempDir())
	if rev, err := svc.SourceCredentialRevision("openai"); err != nil || rev != "" {
		t.Fatalf("new root revision = %q, %v; want empty", rev, err)
	}
}

func TestRequestForFrozenSourceRejectsBaseOrCredentialChange(t *testing.T) {
	var hitsA, hitsB atomic.Int32
	var authA, authB atomic.Value
	authA.Store("")
	authB.Store("")
	newServer := func(hits *atomic.Int32, auth *atomic.Value) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			auth.Store(r.Header.Get("Authorization"))
			w.Header().Set("Content-Type", "application/json")
			_, _ = io.WriteString(w, `{"ok":true}`)
		}))
	}
	srvA := newServer(&hitsA, &authA)
	defer srvA.Close()
	srvB := newServer(&hitsB, &authB)
	defer srvB.Close()

	const keyA = "frozen-provider-key-a"
	const keyB = "frozen-provider-key-b"
	root := t.TempDir()
	writeTestModelSources(t, root, testModelSource{Prefix: "openai", BaseURL: srvA.URL + "/v1", Protocol: "openai-standard"})
	svc := NewFollowing(dataroot.NewRoots(root))
	if err := svc.WriteApiKeyForSource("openai", keyA); err != nil {
		t.Fatal(err)
	}
	baseA, revA := sourceSnapshot(t, svc, root, "openai")

	resp, err := svc.RequestForFrozenSource(srvA.URL+"/v1/models", http.MethodGet, nil, "", "openai", baseA, revA)
	if err != nil || resp.Status != http.StatusOK || hitsA.Load() != 1 || authA.Load() != "Bearer "+keyA {
		t.Fatalf("frozen success = resp:%+v err:%v hitsA:%d authA:%v", resp, err, hitsA.Load(), authA.Load())
	}
	// Normalized trailing slash matches the frozen base.
	resp, err = svc.RequestForFrozenSource(srvA.URL+"/v1/models", http.MethodGet, nil, "", "openai", baseA+"/", revA)
	if err != nil || resp.Status != http.StatusOK || hitsA.Load() != 2 {
		t.Fatalf("normalized frozen base = resp:%+v err:%v hitsA:%d", resp, err, hitsA.Load())
	}

	// Same address, rotated key: old revision must fail before network.
	if err := svc.WriteApiKeyForSource("openai", keyB); err != nil {
		t.Fatal(err)
	}
	before := hitsA.Load() + hitsB.Load()
	_, err = svc.RequestForFrozenSource(srvA.URL+"/v1/models", http.MethodGet, nil, "", "openai", baseA, revA)
	if err == nil || !strings.Contains(err.Error(), "凭据已变更") {
		t.Fatalf("rotated key err = %v, want explicit credential change", err)
	}
	for _, leak := range []string{srvA.URL, srvB.URL, "127.0.0.1", "/v1/models", keyA, keyB} {
		if strings.Contains(err.Error(), leak) {
			t.Fatalf("credential-change error leaked %q: %v", leak, err)
		}
	}
	if hitsA.Load()+hitsB.Load() != before {
		t.Fatal("credential mismatch reached network")
	}
	revB, err := svc.SourceCredentialRevision("openai")
	if err != nil || revB == "" || revB == revA {
		t.Fatalf("new revision = %q, %v", revB, err)
	}
	resp, err = svc.RequestForFrozenSource(srvA.URL+"/v1/models", http.MethodGet, nil, "", "openai", baseA, revB)
	if err != nil || resp.Status != http.StatusOK || hitsA.Load() != 3 || authA.Load() != "Bearer "+keyB {
		t.Fatalf("new revision success = resp:%+v err:%v hitsA:%d authA:%v", resp, err, hitsA.Load(), authA.Load())
	}

	// Address changed: old frozen base must fail before network even with the current revision.
	writeTestModelSources(t, root, testModelSource{Prefix: "openai", BaseURL: srvB.URL + "/v1", Protocol: "openai-standard"})
	before = hitsA.Load() + hitsB.Load()
	_, err = svc.RequestForFrozenSource(srvB.URL+"/v1/models", http.MethodGet, nil, "", "openai", baseA, revB)
	if err == nil || !strings.Contains(err.Error(), "基础地址已变更") {
		t.Fatalf("changed base err = %v, want explicit base change", err)
	}
	for _, leak := range []string{srvA.URL, srvB.URL, "127.0.0.1", "/v1/models"} {
		if strings.Contains(err.Error(), leak) {
			t.Fatalf("base-change error leaked %q: %v", leak, err)
		}
	}
	if hitsA.Load()+hitsB.Load() != before {
		t.Fatal("base mismatch reached network")
	}
	baseB, _ := sourceSnapshot(t, svc, root, "openai")
	resp, err = svc.RequestForFrozenSource(srvB.URL+"/v1/models", http.MethodGet, nil, "", "openai", baseB, revB)
	if err != nil || resp.Status != http.StatusOK || hitsB.Load() != 1 || authB.Load() != "Bearer "+keyB {
		t.Fatalf("new base success = resp:%+v err:%v hitsB:%d authB:%v", resp, err, hitsB.Load(), authB.Load())
	}

	// Missing snapshot fields and mismatched request URLs fail closed.
	before = hitsA.Load() + hitsB.Load()
	for _, tc := range []struct {
		name, url, base, rev string
	}{
		{"missing base", srvB.URL + "/v1/models", "", revB},
		{"missing revision", srvB.URL + "/v1/models", baseB, ""},
		{"outside base path", srvB.URL + "/other/models", baseB, revB},
		{"wrong origin", srvA.URL + "/v1/models", baseB, revB},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := svc.RequestForFrozenSource(tc.url, http.MethodGet, nil, "", "openai", tc.base, tc.rev); err == nil {
				t.Fatal("want pre-network rejection, got nil")
			}
		})
	}
	if hitsA.Load()+hitsB.Load() != before {
		t.Fatal("frozen preflight rejection reached network")
	}

	// Deleted key has an empty revision and cannot satisfy a frozen snapshot.
	if err := svc.WriteApiKeyForSource("openai", ""); err != nil {
		t.Fatal(err)
	}
	before = hitsA.Load() + hitsB.Load()
	if _, err := svc.RequestForFrozenSource(srvB.URL+"/v1/models", http.MethodGet, nil, "", "openai", baseB, revB); err == nil || !strings.Contains(err.Error(), "凭据已变更") {
		t.Fatalf("deleted key err = %v, want credential change", err)
	}
	if hitsA.Load()+hitsB.Load() != before {
		t.Fatal("deleted key mismatch reached network")
	}
}

func TestDownloadRejectsFrozenSourceAddressOrCredentialChange(t *testing.T) {
	var hitsA, hitsB atomic.Int32
	var authB atomic.Value
	authB.Store("")
	newVideoServer := func(hits *atomic.Int32, auth *atomic.Value) *httptest.Server {
		return httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
			hits.Add(1)
			if auth != nil {
				auth.Store(r.Header.Get("Authorization"))
			}
			w.Header().Set("Content-Type", "video/mp4")
			_, _ = w.Write(append(mp4Header(), []byte("FROZEN-VIDEO")...))
		}))
	}
	srvA := newVideoServer(&hitsA, nil)
	defer srvA.Close()
	srvB := newVideoServer(&hitsB, &authB)
	defer srvB.Close()

	root := t.TempDir()
	writeTestModelSources(t, root, testModelSource{Prefix: "openai", BaseURL: srvA.URL + "/v1", Protocol: "openai-standard"})
	svc := NewFollowing(dataroot.NewRoots(root))
	const keyA = "frozen-download-key-a"
	const keyB = "frozen-download-key-b"
	if err := svc.WriteApiKeyForSource("openai", keyA); err != nil {
		t.Fatal(err)
	}
	baseA, revA := sourceSnapshot(t, svc, root, "openai")

	// Same address, rotated key: old snapshot rejected with explicit sourceChanged kind.
	if err := svc.WriteApiKeyForSource("openai", keyB); err != nil {
		t.Fatal(err)
	}
	target1 := taskTarget(root, "frozen-rotated.mp4")
	out := svc.DownloadToFile(DownloadRequest{
		URL:                        srvA.URL + "/v1/videos/t1/content",
		SourcePrefix:               "openai",
		ExpectedBaseURL:            baseA,
		ExpectedCredentialRevision: revA,
		TargetPath:                 target1,
	})
	if out.OK || out.Kind != "sourceChanged" || !strings.Contains(out.Message, "凭据已变更") {
		t.Fatalf("rotated key download = %+v, want sourceChanged/凭据已变更", out)
	}
	if hitsA.Load() != 0 || hitsB.Load() != 0 {
		t.Fatalf("rotated key download reached network: A=%d B=%d", hitsA.Load(), hitsB.Load())
	}
	if _, err := os.Stat(target1); err == nil {
		t.Fatal("rejected download left target file")
	}
	assertNoTempFiles(t, filepath.Dir(target1))
	for _, leak := range []string{srvA.URL, srvB.URL, "127.0.0.1", "/v1/videos/t1/content", keyA, keyB} {
		if strings.Contains(out.Message, leak) {
			t.Fatalf("sourceChanged message leaked %q: %q", leak, out.Message)
		}
	}

	revB, err := svc.SourceCredentialRevision("openai")
	if err != nil || revB == "" {
		t.Fatalf("revision B = %q, %v", revB, err)
	}
	// Missing frozen fields are invalid and never touch the network.
	for i, req := range []DownloadRequest{
		{URL: srvA.URL + "/v1/videos/t1/content", SourcePrefix: "openai", ExpectedCredentialRevision: revB},
		{URL: srvA.URL + "/v1/videos/t1/content", SourcePrefix: "openai", ExpectedBaseURL: baseA},
	} {
		req.TargetPath = taskTarget(root, fmt.Sprintf("frozen-missing-%d.mp4", i))
		missing := svc.DownloadToFile(req)
		if missing.OK || missing.Kind != "invalid" {
			t.Fatalf("missing frozen field = %+v, want invalid", missing)
		}
		if hitsA.Load() != 0 || hitsB.Load() != 0 {
			t.Fatal("missing frozen field download reached network")
		}
	}

	// Correct snapshot on the same new address succeeds with the rotated key.
	target2 := taskTarget(root, "frozen-rotated-ok.mp4")
	out = svc.DownloadToFile(DownloadRequest{
		URL:                        srvA.URL + "/v1/videos/t2/content",
		SourcePrefix:               "openai",
		ExpectedBaseURL:            baseA,
		ExpectedCredentialRevision: revB,
		TargetPath:                 target2,
	})
	if !out.OK || out.Format != "mp4" || hitsA.Load() != 1 {
		t.Fatalf("rotated key correct snapshot = %+v hitsA=%d", out, hitsA.Load())
	}

	// Address changed: old frozen base rejected even with the current revision.
	writeTestModelSources(t, root, testModelSource{Prefix: "openai", BaseURL: srvB.URL + "/v1", Protocol: "openai-standard"})
	target3 := taskTarget(root, "frozen-moved.mp4")
	out = svc.DownloadToFile(DownloadRequest{
		URL:                        srvB.URL + "/v1/videos/t3/content",
		SourcePrefix:               "openai",
		ExpectedBaseURL:            baseA,
		ExpectedCredentialRevision: revB,
		TargetPath:                 target3,
	})
	if out.OK || out.Kind != "sourceChanged" || !strings.Contains(out.Message, "基础地址已变更") {
		t.Fatalf("moved base download = %+v, want sourceChanged/基础地址已变更", out)
	}
	if hitsA.Load() != 1 || hitsB.Load() != 0 {
		t.Fatalf("moved base download reached network: A=%d B=%d", hitsA.Load(), hitsB.Load())
	}
	if _, err := os.Stat(target3); err == nil {
		t.Fatal("moved base rejection left target file")
	}
	assertNoTempFiles(t, filepath.Dir(target3))

	// Correct new base+revision succeeds against the new server.
	baseB, _ := sourceSnapshot(t, svc, root, "openai")
	target4 := taskTarget(root, "frozen-moved-ok.mp4")
	out = svc.DownloadToFile(DownloadRequest{
		URL:                        srvB.URL + "/v1/videos/t4/content",
		SourcePrefix:               "openai",
		ExpectedBaseURL:            baseB,
		ExpectedCredentialRevision: revB,
		TargetPath:                 target4,
	})
	if !out.OK || out.Format != "mp4" || hitsB.Load() != 1 || authB.Load() != "Bearer "+keyB {
		t.Fatalf("new base correct snapshot = %+v hitsB=%d authB=%v", out, hitsB.Load(), authB.Load())
	}
}

func TestApplySourceSettingsReturnsRevisions(t *testing.T) {
	root := t.TempDir()
	svc := NewFollowing(dataroot.NewRoots(root))
	if err := svc.WriteApiKeyForSource("lzxsvn", "settings-team-key"); err != nil {
		t.Fatal(err)
	}
	if err := svc.WriteApiKeyForSource("gone", "settings-gone-key"); err != nil {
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
			{Prefix: "openai", Action: "replace", Key: "settings-openai-key"},
			{Prefix: "gone", Action: "delete"},
		},
		Prefixes: []string{"lzxsvn", "empty"},
	})
	if err != nil {
		t.Fatalf("ApplySourceSettings: %v", err)
	}
	if res.Revisions == nil {
		t.Fatal("Revisions must be returned")
	}
	for _, prefix := range []string{"lzxsvn", "openai", "empty", "gone"} {
		got, ok := res.Revisions[prefix]
		if !ok {
			t.Fatalf("Revisions missing requested/changed prefix %q: %+v", prefix, res.Revisions)
		}
		want, wantErr := svc.SourceCredentialRevision(prefix)
		if wantErr != nil {
			t.Fatalf("SourceCredentialRevision(%s): %v", prefix, wantErr)
		}
		if got != want {
			t.Fatalf("Revisions[%s] = %q, want current revision %q", prefix, got, want)
		}
		if prefix == "openai" || prefix == "lzxsvn" {
			if got == "" || got == "settings-openai-key" || got == "settings-team-key" {
				t.Fatalf("Revisions[%s] must be opaque and non-empty: %q", prefix, got)
			}
		}
		if prefix == "empty" || prefix == "gone" {
			if got != "" {
				t.Fatalf("Revisions[%s] for absent/deleted key = %q, want empty", prefix, got)
			}
		}
	}
}
