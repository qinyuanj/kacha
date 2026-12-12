package packexport

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"os"
	"path/filepath"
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
