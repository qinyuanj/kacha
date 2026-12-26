package packexport

import (
	"archive/zip"
	"bytes"
	"crypto/sha256"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/packimport"
)

func TestFactsExportOverwriteAndRoundTrip(t *testing.T) {
	root := t.TempDir()
	td := "2026-01-01/20260101T000000Z-aaaa1111"
	_ = os.MkdirAll(filepath.Join(root, filepath.FromSlash(td)), 0o755)
	_ = os.WriteFile(filepath.Join(root, filepath.FromSlash(td), "task.json"), []byte(`{"task_id":"20260101T000000Z-aaaa1111"}`), 0o644)
	_ = os.WriteFile(filepath.Join(root, filepath.FromSlash(td), "result.png"), []byte("PNG"), 0o644)

	spec := Spec{
		Texts: []TextEntry{
			{Entry: "manifest.json", Text: `{"pack_format_version":2,"app_version":"1.8.6","boards":["画板/a.ugcboard.json"],"duplicates":{}}`},
			{Entry: "画板/a.ugcboard.json", Text: `{"format_version":2,"title":"a","nodes":[],"edges":[]}`},
		},
		TaskDirs: []string{td},
	}
	facts, perr := Facts(root, spec)
	if perr != nil || len(facts) != 2 {
		t.Fatalf("Facts = %+v, %v", facts, perr)
	}

	target := filepath.Join(t.TempDir(), "out.ugcpack")
	res, perr := Export(root, target, spec, false, nil, nil)
	if perr != nil || res.TaskDirs != 1 || res.Bytes == 0 {
		t.Fatalf("Export = %+v, %v", res, perr)
	}
	// 未确认覆盖拒绝覆盖已有文件；确认覆盖成功
	if _, perr := Export(root, target, spec, false, nil, nil); perr == nil {
		t.Fatal("expected refusal without overwrite")
	}
	if _, perr := Export(root, target, spec, true, nil, nil); perr != nil {
		t.Fatalf("overwrite export: %v", perr)
	}
	// 取消不留半成品
	cancelledTarget := filepath.Join(t.TempDir(), "cancel.ugcpack")
	if _, perr := Export(root, cancelledTarget, spec, false, nil, func() bool { return true }); perr == nil || perr.Kind != KindCancelled {
		t.Fatalf("cancel = %v", perr)
	}
	if _, err := os.Stat(cancelledTarget); !os.IsNotExist(err) {
		t.Fatal("cancelled target left behind")
	}
	// 导出包可直接导入新数据根
	rep, err := packimport.New(t.TempDir()).Import(target)
	if err != nil || rep.Imported != 1 || len(rep.Boards) != 1 {
		t.Fatalf("roundtrip import = %+v, %v", rep, err)
	}
}

func TestVideoPackExportDedupProgressCancelAndImportRoundTrip(t *testing.T) {
	root := t.TempDir()
	td1 := "2026-12-11/20261211T120000Z-vid00001"
	td2 := "2026-12-11/20261211T120500Z-vid00002"
	for _, dir := range []string{td1, td2, "导入参考图"} {
		if err := os.MkdirAll(filepath.Join(root, filepath.FromSlash(dir)), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	refBytes := []byte("SHARED-REF-IMAGE-BYTES")
	videoBytes := append([]byte{0x00, 0x00, 0x00, 0x18, 'f', 't', 'y', 'p', 'i', 's', 'o', 'm'}, bytes.Repeat([]byte("V"), 4096)...)
	poster1 := []byte("POSTER-1-JPG")
	poster2 := []byte("POSTER-2-JPG")
	task1JSON := `{"task_id":"20261211T120000Z-vid00001","capability":"happywan-video"}`
	task2JSON := `{"task_id":"20261211T120500Z-vid00002","capability":"happywan-video"}`
	remote1JSON := `{"remote_task_id":"hw-1","status":"succeeded","output_url":"https://example.com/1.mp4"}`
	remote2JSON := `{"remote_task_id":"hw-2","status":"succeeded","output_url":"https://example.com/2.mp4"}`

	write := func(rel string, data []byte) {
		if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(rel)), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("导入参考图/ref.png", refBytes)
	write(td1+"/task.json", []byte(task1JSON))
	write(td1+"/remote.json", []byte(remote1JSON))
	write(td1+"/reference-1.png", refBytes)
	write(td1+"/result.mp4", videoBytes)
	write(td1+"/poster.jpg", poster1)
	write(td2+"/task.json", []byte(task2JSON))
	write(td2+"/remote.json", []byte(remote2JSON))
	write(td2+"/reference-1.png", refBytes)
	write(td2+"/result.mp4", videoBytes)
	write(td2+"/poster.jpg", poster2)

	boardText := `{"format_version":2,"title":"视频画板","nodes":[` +
		`{"id":"ref","type":"reference","path":"导入参考图/ref.png"},` +
		`{"id":"v1","type":"result","media_type":"video","task_id":"20261211T120000Z-vid00001","path":"` + td1 + `/result.mp4","poster":"` + td1 + `/poster.jpg","video":{"duration_sec":5,"width":1280,"height":720}},` +
		`{"id":"v2","type":"result","media_type":"video","task_id":"20261211T120500Z-vid00002","path":"` + td2 + `/result.mp4","poster":"` + td2 + `/poster.jpg","video":{"duration_sec":5,"width":1280,"height":720}}` +
		`],"edges":[]}`

	baseSpec := Spec{
		TaskDirs: []string{td1, td2},
		Files:    []FileEntry{{Source: "导入参考图/ref.png", Entry: "导入参考图/ref.png"}},
	}
	facts, perr := Facts(root, baseSpec)
	if perr != nil {
		t.Fatalf("Facts: %v", perr)
	}

	// 按内容哈希去重：相同参考图与相同视频成片在包内只存一份
	seen := map[string]string{}
	duplicates := map[string]string{}
	omitted := []string{}
	for _, f := range facts {
		if f.Entry == td1+"/task.json" || f.Entry == td2+"/task.json" {
			continue
		}
		if orig, ok := seen[f.Sha256]; ok {
			duplicates[f.Entry] = orig
			omitted = append(omitted, f.Entry)
		} else {
			seen[f.Sha256] = f.Entry
		}
	}
	if len(duplicates) < 3 {
		t.Fatalf("expected >=3 deduplicated files (2 refs + 1 video), got %+v", duplicates)
	}

	manifestBytes, _ := json.Marshal(map[string]any{
		"pack_format_version": 2,
		"app_version":         "1.8.6",
		"boards":              []string{"画板/视频画板.ugcboard.json"},
		"duplicates":          duplicates,
	})
	exportSpec := Spec{
		Texts: []TextEntry{
			{Entry: "manifest.json", Text: string(manifestBytes)},
			{Entry: "画板/视频画板.ugcboard.json", Text: boardText},
		},
		TaskDirs: []string{td1, td2},
		Files:    []FileEntry{{Source: "导入参考图/ref.png", Entry: "导入参考图/ref.png"}},
		Omitted:  omitted,
	}

	target := filepath.Join(t.TempDir(), "video-board.ugcpack")
	var lastProgress Progress
	progressCalls := 0
	res, perr := Export(root, target, exportSpec, false, func(p Progress) {
		progressCalls++
		lastProgress = p
	}, nil)
	if perr != nil || res.TaskDirs != 2 || res.Bytes == 0 {
		t.Fatalf("Export video pack = %+v, %v", res, perr)
	}
	if progressCalls == 0 || lastProgress.BytesTotal == 0 || lastProgress.BytesDone != lastProgress.BytesTotal {
		t.Fatalf("progress = calls:%d last:%+v", progressCalls, lastProgress)
	}

	// 验证 zip 内去重文件未重复写入，且 .mp4 采用 zip.Store 不做二次压缩
	zr, err := zip.OpenReader(target)
	if err != nil {
		t.Fatalf("open pack zip: %v", err)
	}
	zipEntries := map[string]*zip.File{}
	for _, f := range zr.File {
		zipEntries[f.Name] = f
	}
	for dup := range duplicates {
		if _, exists := zipEntries[dup]; exists {
			_ = zr.Close()
			t.Fatalf("omitted duplicate %q should not exist in zip", dup)
		}
	}
	mp4Count := 0
	for name, f := range zipEntries {
		if filepath.Ext(name) == ".mp4" {
			mp4Count++
			if f.Method != zip.Store {
				_ = zr.Close()
				t.Fatalf("mp4 entry %q method = %d, want zip.Store (%d)", name, f.Method, zip.Store)
			}
		}
	}
	_ = zr.Close()
	if mp4Count != 1 {
		t.Fatalf("expected 1 stored mp4 in zip after dedup, got %d", mp4Count)
	}

	// 导入至全新数据根：完整还原视频成片、封面、远端记录、输入快照与画板引用
	newRoot := t.TempDir()
	rep, err := packimport.New(newRoot).Import(target)
	if err != nil {
		t.Fatalf("import video pack: %v", err)
	}
	if rep.Imported != 2 || len(rep.Missing) != 0 || len(rep.Conflicts) != 0 || len(rep.Boards) != 1 {
		t.Fatalf("import report = %+v", rep)
	}
	assertFile := func(rel string, want []byte) {
		t.Helper()
		got, err := os.ReadFile(filepath.Join(newRoot, filepath.FromSlash(rel)))
		if err != nil || !bytes.Equal(got, want) {
			t.Fatalf("imported %s mismatch: err=%v len=%d want=%d", rel, err, len(got), len(want))
		}
	}
	assertFile("导入参考图/ref.png", refBytes)
	assertFile(td1+"/task.json", []byte(task1JSON))
	assertFile(td1+"/remote.json", []byte(remote1JSON))
	assertFile(td1+"/reference-1.png", refBytes)
	assertFile(td1+"/result.mp4", videoBytes)
	assertFile(td1+"/poster.jpg", poster1)
	assertFile(td2+"/task.json", []byte(task2JSON))
	assertFile(td2+"/remote.json", []byte(remote2JSON))
	assertFile(td2+"/reference-1.png", refBytes)
	assertFile(td2+"/result.mp4", videoBytes)
	assertFile(td2+"/poster.jpg", poster2)

	gotBoard, err := os.ReadFile(filepath.Join(newRoot, filepath.FromSlash(rep.Boards[0])))
	if err != nil || string(gotBoard) != boardText {
		t.Fatalf("imported board mismatch: err=%v", err)
	}
}

func TestPackExportRedactsRemoteBaseURLConsistentlyAcrossFactsExportAndImport(t *testing.T) {
	root := t.TempDir()
	tdRedacted := "2026-12-26/20261226T100000Z-aaaa0001"
	tdLegacy := "2026-12-26/20261226T100500Z-bbbb0002"
	for _, dir := range []string{tdRedacted, tdLegacy} {
		if err := os.MkdirAll(filepath.Join(root, filepath.FromSlash(dir)), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	const privateBaseURL = "https://private-byok.internal:8443/v1"
	rawRemoteWithBase := []byte(`{
  "remote_task_id": "hw-byok-1",
  "submitted_at": "2026-12-26T10:00:00Z",
  "request_shape": "happywan_video",
  "model": "happywan",
  "source_prefix": "openai",
  "base_url": "` + privateBaseURL + `",
  "poll_path": "/v1/videos/hw-byok-1",
  "request_id": "req-123"
}
`)
	rawLegacyRemote := []byte(`{"remote_task_id":"hw-legacy-2","submitted_at":"2026-12-26T10:05:00Z","request_shape":"happywan_video","model":"happywan"}`)
	write := func(rel string, data []byte) {
		if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(rel)), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(tdRedacted+"/task.json", []byte(`{"task_id":"20261226T100000Z-aaaa0001"}`))
	write(tdRedacted+"/remote.json", rawRemoteWithBase)
	write(tdRedacted+"/result.mp4", []byte("VIDEO-1"))
	write(tdLegacy+"/task.json", []byte(`{"task_id":"20261226T100500Z-bbbb0002"}`))
	write(tdLegacy+"/remote.json", rawLegacyRemote)
	write(tdLegacy+"/result.mp4", []byte("VIDEO-2"))

	spec := Spec{
		Texts: []TextEntry{
			{Entry: "manifest.json", Text: `{"pack_format_version":2,"app_version":"1.8.6","boards":["画板/b.ugcboard.json"],"duplicates":{}}`},
			{Entry: "画板/b.ugcboard.json", Text: `{"format_version":2,"title":"b","nodes":[],"edges":[]}`},
		},
		TaskDirs: []string{tdRedacted, tdLegacy},
	}

	facts, perr := Facts(root, spec)
	if perr != nil {
		t.Fatalf("Facts: %v", perr)
	}
	factByEntry := map[string]Fact{}
	for _, f := range facts {
		factByEntry[f.Entry] = f
	}

	target := filepath.Join(t.TempDir(), "redacted.ugcpack")
	var lastProgress Progress
	res, perr := Export(root, target, spec, false, func(p Progress) { lastProgress = p }, nil)
	if perr != nil {
		t.Fatalf("Export: %v", perr)
	}
	if lastProgress.BytesTotal == 0 || lastProgress.BytesDone != lastProgress.BytesTotal || res.Bytes != lastProgress.BytesTotal {
		t.Fatalf("progress/result byte mismatch: res=%+v lastProgress=%+v", res, lastProgress)
	}

	readZipEntry := func(packPath, entryName string) []byte {
		t.Helper()
		zr, err := zip.OpenReader(packPath)
		if err != nil {
			t.Fatalf("open zip: %v", err)
		}
		defer zr.Close()
		for _, f := range zr.File {
			if f.Name == entryName {
				rc, err := f.Open()
				if err != nil {
					t.Fatalf("open %s: %v", entryName, err)
				}
				defer rc.Close()
				data, err := io.ReadAll(rc)
				if err != nil {
					t.Fatalf("read %s: %v", entryName, err)
				}
				return data
			}
		}
		t.Fatalf("entry %s not found in %s", entryName, packPath)
		return nil
	}

	packagedRedacted := readZipEntry(target, tdRedacted+"/remote.json")
	if strings.Contains(string(packagedRedacted), privateBaseURL) {
		t.Fatalf("导出包 remote.json 仍泄露 base_url: %s", packagedRedacted)
	}
	var parsed map[string]any
	if err := json.Unmarshal(packagedRedacted, &parsed); err != nil {
		t.Fatalf("导出包 remote.json 无法解析: %v", err)
	}
	if _, exists := parsed["base_url"]; exists {
		t.Fatalf("导出包 remote.json 仍包含 base_url 字段: %+v", parsed)
	}
	if parsed["base_url_redacted"] != true {
		t.Fatalf("导出包 remote.json 缺少 base_url_redacted=true: %+v", parsed)
	}
	for k, want := range map[string]any{
		"remote_task_id": "hw-byok-1",
		"submitted_at":   "2026-12-26T10:00:00Z",
		"request_shape":  "happywan_video",
		"model":          "happywan",
		"source_prefix":  "openai",
		"poll_path":      "/v1/videos/hw-byok-1",
		"request_id":     "req-123",
	} {
		if parsed[k] != want {
			t.Fatalf("导出包 remote.json 丢失或改动字段 %s = %v, want %v", k, parsed[k], want)
		}
	}

	// Facts 的大小与哈希必须与导出包内脱敏字节完全一致。
	redactedFact := factByEntry[tdRedacted+"/remote.json"]
	wantSum := fmt.Sprintf("%x", sha256.Sum256(packagedRedacted))
	if redactedFact.Size != int64(len(packagedRedacted)) || redactedFact.Sha256 != wantSum {
		t.Fatalf("Facts 与导出字节不一致: fact=%+v wantSize=%d wantSha=%s", redactedFact, len(packagedRedacted), wantSum)
	}

	// 不含 base_url 的历史 remote.json 原样保留，不注入 base_url_redacted。
	packagedLegacy := readZipEntry(target, tdLegacy+"/remote.json")
	if !bytes.Equal(packagedLegacy, rawLegacyRemote) {
		t.Fatalf("无 base_url 的历史 remote.json 被改动: got %q want %q", packagedLegacy, rawLegacyRemote)
	}

	// 本地磁盘原文件绝不被改动。
	diskAfter, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(tdRedacted), "remote.json"))
	if err != nil || !bytes.Equal(diskAfter, rawRemoteWithBase) {
		t.Fatalf("导出修改了本地 remote.json: err=%v got=%q", err, diskAfter)
	}

	// 导入新数据根正常还原脱敏副本；再导出应幂等。
	newRoot := t.TempDir()
	rep, err := packimport.New(newRoot).Import(target)
	if err != nil || rep.Imported != 2 || len(rep.Conflicts) != 0 {
		t.Fatalf("import to newRoot = %+v, %v", rep, err)
	}
	importedRemote, err := os.ReadFile(filepath.Join(newRoot, filepath.FromSlash(tdRedacted), "remote.json"))
	if err != nil || !bytes.Equal(importedRemote, packagedRedacted) {
		t.Fatalf("imported remote.json mismatch: err=%v", err)
	}
	reExportTarget := filepath.Join(t.TempDir(), "reexport.ugcpack")
	if _, perr := Export(newRoot, reExportTarget, spec, false, nil, nil); perr != nil {
		t.Fatalf("re-export from imported root: %v", perr)
	}
	if got := readZipEntry(reExportTarget, tdRedacted+"/remote.json"); !bytes.Equal(got, packagedRedacted) {
		t.Fatalf("二次导出不幂等: got %q want %q", got, packagedRedacted)
	}

	// 导入回原数据根：因 task.json 相同而跳过，不冲突也不覆盖本地原 remote.json。
	sameRootRep, err := packimport.New(root).Import(target)
	if err != nil || len(sameRootRep.Conflicts) != 0 {
		t.Fatalf("import to same root = %+v, %v", sameRootRep, err)
	}
	diskAfterSameImport, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(tdRedacted), "remote.json"))
	if err != nil || !bytes.Equal(diskAfterSameImport, rawRemoteWithBase) {
		t.Fatalf("导回原根覆盖了本地 remote.json: err=%v", err)
	}
}

func TestPackExportRejectsMalformedTaskRemoteJSON(t *testing.T) {
	root := t.TempDir()
	taskDir := "2026-12-26/20261226T101000Z-cccc0003"
	if err := os.MkdirAll(filepath.Join(root, filepath.FromSlash(taskDir)), 0o755); err != nil {
		t.Fatal(err)
	}
	write := func(name string, data []byte) {
		if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(taskDir), name), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write("task.json", []byte(`{"task_id":"20261226T101000Z-cccc0003"}`))
	// Invalid JSON carrying a literal private address: byte-copying it would leak.
	write("remote.json", []byte(`{"remote_task_id":"hw-bad","base_url":"https://private-byok.invalid/v1"`))
	spec := Spec{
		Texts: []TextEntry{
			{Entry: "manifest.json", Text: `{"pack_format_version":2,"app_version":"1.8.6","boards":[],"duplicates":{}}`},
		},
		TaskDirs: []string{taskDir},
	}
	if _, perr := Facts(root, spec); perr == nil || !strings.Contains(perr.Error(), "remote.json 无法解析") {
		t.Fatalf("Facts malformed remote.json = %v, want fail-closed parse error", perr)
	}
	target := filepath.Join(t.TempDir(), "must-not-exist.ugcpack")
	if _, perr := Export(root, target, spec, false, nil, nil); perr == nil || !strings.Contains(perr.Error(), "remote.json 无法解析") {
		t.Fatalf("Export malformed remote.json = %v, want fail-closed parse error", perr)
	}
	if _, err := os.Stat(target); !os.IsNotExist(err) {
		t.Fatalf("malformed remote.json must not produce a package, stat err = %v", err)
	}
}

func TestPackExportScrubsLegacyOutcomeEndpointsInZIPAndPreservesDisk(t *testing.T) {
	root := t.TempDir()
	tdDirty := "2026-12-26/20261226T102000Z-dddd0001"
	tdClean := "2026-12-26/20261226T102500Z-eeee0002"
	for _, dir := range []string{tdDirty, tdClean} {
		if err := os.MkdirAll(filepath.Join(root, filepath.FromSlash(dir)), 0o755); err != nil {
			t.Fatal(err)
		}
	}

	rawDirtyOutcome := []byte(`{
  "outcome": "failed",
  "label": "网络不可达",
  "detail": "无法连接网关：Get \"https://private-byok.internal:8443/v1/images/generations\": dial tcp 10.20.30.40:8443: lookup secret-relay.corp: Bearer sk-outcome-secret-123456"
}
`)
	rawCleanOutcome := []byte("{\"outcome\":\"failed\",\"label\":\"网络不可达\",\"detail\":\"来源 \\\"openai\\\" 请求失败：网络不可达\"}\n")
	write := func(rel string, data []byte) {
		if err := os.WriteFile(filepath.Join(root, filepath.FromSlash(rel)), data, 0o644); err != nil {
			t.Fatal(err)
		}
	}
	write(tdDirty+"/task.json", []byte(`{"task_id":"20261226T102000Z-dddd0001"}`))
	write(tdDirty+"/outcome.json", rawDirtyOutcome)
	write(tdDirty+"/remote.json", []byte(`{"remote_task_id":"job/a-42","poll_path":"/v1/videos/job%2Fa-42","request_id":"trace-https://private-byok.internal:8443/v1"}`))
	write(tdClean+"/task.json", []byte(`{"task_id":"20261226T102500Z-eeee0002"}`))
	write(tdClean+"/outcome.json", rawCleanOutcome)
	write(tdClean+"/remote.json", []byte(`{"base_url":"https://video.example/v1","remote_task_id":"https://video.example/v1/task/123","poll_path":"/v1/videos/https%3A%2F%2Fvideo.example%2Fv1%2Ftask%2F123"}`))

	spec := Spec{
		Texts: []TextEntry{
			{Entry: "manifest.json", Text: `{"pack_format_version":2,"app_version":"1.9.10","boards":["画板/c.ugcboard.json"],"duplicates":{}}`},
			{Entry: "画板/c.ugcboard.json", Text: `{"format_version":2,"title":"c","nodes":[],"edges":[]}`},
		},
		TaskDirs: []string{tdDirty, tdClean},
	}

	facts, perr := Facts(root, spec)
	if perr != nil {
		t.Fatalf("Facts: %v", perr)
	}
	factByEntry := map[string]Fact{}
	for _, f := range facts {
		factByEntry[f.Entry] = f
	}

	target := filepath.Join(t.TempDir(), "outcome-scrubbed.ugcpack")
	if _, perr := Export(root, target, spec, false, nil, nil); perr != nil {
		t.Fatalf("Export: %v", perr)
	}

	zr, err := zip.OpenReader(target)
	if err != nil {
		t.Fatalf("open zip: %v", err)
	}
	defer zr.Close()
	entries := map[string][]byte{}
	for _, f := range zr.File {
		rc, err := f.Open()
		if err != nil {
			t.Fatalf("open %s: %v", f.Name, err)
		}
		data, err := io.ReadAll(rc)
		_ = rc.Close()
		if err != nil {
			t.Fatalf("read %s: %v", f.Name, err)
		}
		entries[f.Name] = data
	}

	dirtyPacked := entries[tdDirty+"/outcome.json"]
	blocked := string(entries[tdClean+"/remote.json"])
	if strings.Contains(blocked, "video.example") || !strings.Contains(blocked, "base_url_redacted") {
		t.Fatalf("unsafe legacy remote task in pack: %s", blocked)
	}
	var receipt map[string]string
	if err := json.Unmarshal(entries[tdDirty+"/remote.json"], &receipt); err != nil {
		t.Fatal(err)
	}
	if strings.Contains(receipt["request_id"], "private-byok.internal") || receipt["remote_task_id"] != "job/a-42" || receipt["poll_path"] != "/v1/videos/job%2Fa-42" {
		t.Fatalf("unsafe or unusable remote receipt: %v", receipt)
	}
	if len(dirtyPacked) == 0 {
		t.Fatal("missing dirty outcome.json in zip")
	}
	for _, leak := range []string{
		"private-byok.internal",
		"8443",
		"/v1/images/generations",
		"10.20.30.40",
		"secret-relay.corp",
		"sk-outcome-secret-123456",
		"https://",
	} {
		if strings.Contains(string(dirtyPacked), leak) {
			t.Fatalf("导出 ZIP outcome.json 仍泄露 %q: %s", leak, dirtyPacked)
		}
	}
	var parsed map[string]any
	if err := json.Unmarshal(dirtyPacked, &parsed); err != nil {
		t.Fatalf("scrubbed outcome.json invalid JSON: %v (%s)", err, dirtyPacked)
	}
	if parsed["outcome"] != "failed" || parsed["label"] != "网络不可达" {
		t.Fatalf("scrubbed outcome lost non-sensitive fields: %+v", parsed)
	}

	dirtyFact := factByEntry[tdDirty+"/outcome.json"]
	wantSum := fmt.Sprintf("%x", sha256.Sum256(dirtyPacked))
	if dirtyFact.Size != int64(len(dirtyPacked)) || dirtyFact.Sha256 != wantSum {
		t.Fatalf("Facts 与导出 ZIP 脱敏字节不一致: fact=%+v wantSize=%d wantSha=%s", dirtyFact, len(dirtyPacked), wantSum)
	}

	// 干净 outcome.json 原样保留。
	if !bytes.Equal(entries[tdClean+"/outcome.json"], rawCleanOutcome) {
		t.Fatalf("clean outcome.json altered: got %q want %q", entries[tdClean+"/outcome.json"], rawCleanOutcome)
	}

	// 本地磁盘原文件不被修改。
	diskAfter, err := os.ReadFile(filepath.Join(root, filepath.FromSlash(tdDirty), "outcome.json"))
	if err != nil || !bytes.Equal(diskAfter, rawDirtyOutcome) {
		t.Fatalf("导出改写了本地 outcome.json: err=%v got=%q", err, diskAfter)
	}
}
