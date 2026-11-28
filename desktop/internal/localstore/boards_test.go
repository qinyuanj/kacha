package localstore

import (
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"sync/atomic"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/boardmeasure"
	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
)

// sha256Hex 是文件字节的 sha256：测试自己算，不复用被测实现。
func sha256Hex(data []byte) string {
	sum := sha256.Sum256(data)
	return hex.EncodeToString(sum[:])
}

// 画板文件名带扩展名；只剩 .bak 的孤儿也算一块；同一块只算一次。
func TestListBoardNamesReturnsBoardFileNames(t *testing.T) {
	s := New(t.TempDir())
	dir := s.BoardDir()
	if r := s.WriteBoard(filepath.Join(dir, "a"+BoardExt), "{}", WriteOptions{CreateOnly: true}); !r.OK {
		t.Fatalf("WriteBoard: %+v", r)
	}
	// 写两次留下 .bak，再删掉主文件：只剩 .bak 的孤儿也要列出来。
	if r := s.WriteBoard(filepath.Join(dir, "b"+BoardExt), "{}", WriteOptions{CreateOnly: true}); !r.OK {
		t.Fatalf("WriteBoard: %+v", r)
	}
	if r := s.WriteBoard(filepath.Join(dir, "b"+BoardExt), "{}", WriteOptions{}); !r.OK {
		t.Fatalf("WriteBoard: %+v", r)
	}
	if err := os.Remove(filepath.Join(dir, "b"+BoardExt)); err != nil {
		t.Fatalf("Remove: %v", err)
	}
	if err := os.WriteFile(filepath.Join(dir, "note.txt"), []byte("x"), 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	names, err := s.ListBoardNames(dir)
	if err != nil {
		t.Fatalf("ListBoardNames: %v", err)
	}
	want := []string{"a" + BoardExt, "b" + BoardExt}
	if len(names) != len(want) {
		t.Fatalf("names = %v, want %v", names, want)
	}
	for i, n := range names {
		if n != want[i] {
			t.Fatalf("names = %v, want %v", names, want)
		}
	}
}

// 目录不存在时列出空名单，不报错。
func TestListBoardNamesToleratesMissingDir(t *testing.T) {
	s := New(t.TempDir())
	names, err := s.ListBoardNames(filepath.Join(s.Root(), "none"))
	if err != nil {
		t.Fatalf("ListBoardNames: %v", err)
	}
	if len(names) != 0 {
		t.Fatalf("names = %v, want empty", names)
	}
}

// 画板列表的行：文件名带扩展名，路径是相对数据根的正斜杠路径。
func TestListReportsBoardFileNameAndRelativePath(t *testing.T) {
	s := New(t.TempDir())
	if r := s.WriteBoard(filepath.Join(s.BoardDir(), "一"+BoardExt), "{}", WriteOptions{CreateOnly: true}); !r.OK {
		t.Fatalf("WriteBoard: %+v", r)
	}

	listing, err := s.List()
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(listing.Boards) != 1 {
		t.Fatalf("boards = %+v, want 1", listing.Boards)
	}
	if listing.Boards[0].Name != "一"+BoardExt {
		t.Fatalf("name = %q, want %q", listing.Boards[0].Name, "一"+BoardExt)
	}
	if listing.Boards[0].Path != "画板/一"+BoardExt {
		t.Fatalf("path = %q", listing.Boards[0].Path)
	}
	if listing.Slots.Used != 1 {
		t.Fatalf("slots = %+v, want used 1", listing.Slots)
	}
}

// 内容版本是主文件字节的 sha256：写入后算出来的版本要与文件字节一致。
func TestWriteVersionIsSha256OfFileBytes(t *testing.T) {
	s := New(t.TempDir())
	path := filepath.Join(s.BoardDir(), "画板"+BoardExt)
	text := "{\"format_version\": 2}"

	result := s.WriteBoard(path, text, WriteOptions{CreateOnly: true})
	if !result.OK {
		t.Fatalf("WriteBoard: %+v", result)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if result.Version != sha256Hex(data) {
		t.Fatalf("version = %q, want %q", result.Version, sha256Hex(data))
	}
	texts, err := s.ReadBoard(path)
	if err != nil {
		t.Fatalf("ReadBoard: %v", err)
	}
	if texts.Version == nil || *texts.Version != sha256Hex(data) {
		t.Fatalf("read version = %v, want %q", texts.Version, sha256Hex(data))
	}
	if texts.Main == nil || *texts.Main != text {
		t.Fatalf("main = %v", texts.Main)
	}
}

// 只新建：主文件不在但 .bak 还在时也拒绝，孤儿 .bak 也占住名字。
func TestWriteCreateOnlyRefusesOrphanBackup(t *testing.T) {
	s := New(t.TempDir())
	path := filepath.Join(s.BoardDir(), "画板"+BoardExt)
	if r := s.WriteBoard(path, "{}", WriteOptions{CreateOnly: true}); !r.OK {
		t.Fatalf("WriteBoard: %+v", r)
	}
	if r := s.WriteBoard(path, "{}", WriteOptions{}); !r.OK {
		t.Fatalf("WriteBoard: %+v", r)
	}
	if err := os.Remove(path); err != nil {
		t.Fatalf("Remove: %v", err)
	}

	got := s.WriteBoard(path, "{}", WriteOptions{CreateOnly: true})
	if got.OK || got.Kind != KindAlreadyExist {
		t.Fatalf("result = %+v, want alreadyExists", got)
	}
}

// 带版本保存而画板已不在（被改名或删了）：拒绝，不凭空建出新画板。
func TestWriteWithVersionOnMissingBoardCreatesNothing(t *testing.T) {
	s := New(t.TempDir())
	path := filepath.Join(s.BoardDir(), "画板"+BoardExt)

	got := s.WriteBoard(path, "{}", WriteOptions{Version: "deadbeef"})
	if got.OK || got.Kind != KindMissing {
		t.Fatalf("result = %+v, want missing", got)
	}
	if s.IsFile(path) {
		t.Fatalf("不该凭空建出画板文件")
	}
}

// 写不进去时：旧内容逐字节不变，目录里不留临时文件，失败要带原因。
func TestWriteFailureKeepsOldContentByteForByteAndCleansTemp(t *testing.T) {
	s := New(t.TempDir())
	path := filepath.Join(s.BoardDir(), "画板"+BoardExt)
	old := "{\"title\":\"旧\"}"
	if r := s.WriteBoard(path, old, WriteOptions{CreateOnly: true}); !r.OK {
		t.Fatalf("WriteBoard: %+v", r)
	}
	// 目标文件只读：改名会被系统拒绝，保存因此失败。
	if err := os.Chmod(path, 0o444); err != nil {
		t.Fatalf("Chmod: %v", err)
	}
	defer os.Chmod(path, 0o644)

	got := s.WriteBoard(path, "{\"title\":\"新\"}", WriteOptions{})
	if got.OK {
		t.Fatalf("写只读文件应该失败：%+v", got)
	}
	if got.Kind != KindFailed {
		t.Fatalf("kind = %q, want %q", got.Kind, KindFailed)
	}
	if got.Message == "" {
		t.Fatalf("失败要带原因")
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if string(data) != old {
		t.Fatalf("main = %q, want the old content kept byte for byte", string(data))
	}
	entries, err := os.ReadDir(s.BoardDir())
	if err != nil {
		t.Fatalf("ReadDir: %v", err)
	}
	for _, e := range entries {
		if strings.HasSuffix(e.Name(), ".tmp") {
			t.Fatalf("临时文件留下了：%s", e.Name())
		}
	}
}

// 越出数据根的写入一律拒绝，根外不留下任何文件。
func TestWriteRejectsPathOutsideRoot(t *testing.T) {
	base := t.TempDir()
	s := New(filepath.Join(base, "root"))
	outside := filepath.Join(base, "outside"+BoardExt)

	got := s.WriteBoard(outside, "{}", WriteOptions{CreateOnly: true})
	if got.OK || got.Kind != KindInvalid {
		t.Fatalf("result = %+v, want invalid", got)
	}
	if _, err := os.Stat(outside); !os.IsNotExist(err) {
		t.Fatalf("越界文件不该被建出来：%v", err)
	}
}

// 改名与删除都认内容版本：内容已变就拒绝，画板还在原地；改名时 .bak 跟着搬。
func TestRenameAndRemoveRejectStaleVersion(t *testing.T) {
	s := New(t.TempDir())
	from := filepath.Join(s.BoardDir(), "一"+BoardExt)
	to := filepath.Join(s.BoardDir(), "二"+BoardExt)
	if r := s.WriteBoard(from, "{\"a\":1}", WriteOptions{CreateOnly: true}); !r.OK {
		t.Fatalf("WriteBoard: %+v", r)
	}
	// 写第二次留下 .bak：改名必须把它一起搬走，否则备份留在原处成了孤儿。
	if r := s.WriteBoard(from, "{\"a\":2}", WriteOptions{}); !r.OK {
		t.Fatalf("WriteBoard: %+v", r)
	}
	texts, err := s.ReadBoard(from)
	if err != nil {
		t.Fatalf("ReadBoard: %v", err)
	}

	if got := s.RenameBoard(from, to, "deadbeef"); got.OK || got.Kind != KindConflict {
		t.Fatalf("rename result = %+v, want conflict", got)
	}
	if got := s.RemoveBoard(from, "deadbeef"); got.OK || got.Kind != KindConflict {
		t.Fatalf("remove result = %+v, want conflict", got)
	}
	if !s.IsFile(from) {
		t.Fatalf("画板不该被改名或删掉")
	}

	if got := s.RenameBoard(from, to, *texts.Version); !got.OK {
		t.Fatalf("RenameBoard: %+v", got)
	}
	if s.IsFile(from) {
		t.Fatalf("改名后原处不该再有画板")
	}
	if !s.IsFile(to) {
		t.Fatalf("改名后目标处要有画板")
	}
	backup, err := os.ReadFile(to + ".bak")
	if err != nil || string(backup) != "{\"a\":1}" {
		t.Fatalf("备份没跟着改名：%q, %v", backup, err)
	}
}

// 文件名由标题派生：去掉 Windows 非法字符与首尾空白、结尾的点与空格；空则用默认标题；
// Windows 保留名加下划线；重名加 " (2)"（不区分大小写）。
func TestBoardFileNameFollowsWindowsSafeRule(t *testing.T) {
	cases := []struct {
		title    string
		existing []string
		want     string
	}{
		{title: "本地画板", want: "本地画板" + BoardExt},
		{title: "角色/设定:<v2>?*\"|\\ ", want: "角色设定v2" + BoardExt},
		{title: "草稿..", want: "草稿" + BoardExt},
		{title: "///", want: DefaultBoardTitle + BoardExt},
		{title: "con", want: "con_" + BoardExt},
		{title: "本地画板", existing: []string{"本地画板" + BoardExt}, want: "本地画板 (2)" + BoardExt},
		{title: "Cat", existing: []string{"cat" + BoardExt, "Cat (2)" + BoardExt}, want: "Cat (3)" + BoardExt},
	}
	for _, c := range cases {
		if got := BoardFileName(c.title, c.existing); got != c.want {
			t.Fatalf("BoardFileName(%q, %v) = %q, want %q", c.title, c.existing, got, c.want)
		}
	}
}

// 新建画板：落在画板目录里，文件内容就是给的内容，版本是字节的 sha256。
func TestCreateBoardWritesNewBoard(t *testing.T) {
	s := New(t.TempDir())
	text := "{\"format_version\":2,\"title\":\"本地画板\"}"

	path, result := s.CreateBoard("本地画板", text)
	if !result.OK {
		t.Fatalf("CreateBoard: %+v", result)
	}
	if filepath.Dir(path) != s.BoardDir() {
		t.Fatalf("path = %q, want it under %q", path, s.BoardDir())
	}
	if filepath.Base(path) != "本地画板"+BoardExt {
		t.Fatalf("path = %q", path)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if string(data) != text {
		t.Fatalf("content = %q", string(data))
	}
	if result.Version != sha256Hex(data) {
		t.Fatalf("version = %q, want %q", result.Version, sha256Hex(data))
	}
	texts, err := s.ReadBoard(path)
	if err != nil {
		t.Fatalf("ReadBoard: %v", err)
	}
	if texts.Main == nil || *texts.Main != text {
		t.Fatalf("main = %v", texts.Main)
	}
}

// 新建画板：同名再来一块，文件名加 " (2)"，两块都在；先占住名字的旧画板不被覆盖。
func TestCreateBoardAvoidsExistingNames(t *testing.T) {
	s := New(t.TempDir())
	// 先占住「本地画板」这个名字：新建只能另找名字，旧内容逐字不动。
	existing := filepath.Join(s.BoardDir(), "本地画板"+BoardExt)
	if r := s.WriteBoard(existing, "{\"old\":1}", WriteOptions{CreateOnly: true}); !r.OK {
		t.Fatalf("WriteBoard: %+v", r)
	}

	first, result := s.CreateBoard("本地画板", "{\"a\":1}")
	if !result.OK {
		t.Fatalf("CreateBoard: %+v", result)
	}
	second, result := s.CreateBoard("本地画板", "{\"a\":2}")
	if !result.OK {
		t.Fatalf("CreateBoard: %+v", result)
	}
	if first == existing || second == existing {
		t.Fatalf("新建覆盖了已有画板：%q", existing)
	}
	if filepath.Base(first) != "本地画板 (2)"+BoardExt {
		t.Fatalf("first = %q", first)
	}
	if filepath.Base(second) != "本地画板 (3)"+BoardExt {
		t.Fatalf("second = %q", second)
	}
	if first == second {
		t.Fatalf("两次新建落到了同一个文件")
	}
	for _, path := range []string{first, second} {
		if !s.IsFile(path) {
			t.Fatalf("画板没落盘：%s", path)
		}
	}
	texts, err := s.ReadBoard(existing)
	if err != nil {
		t.Fatalf("ReadBoard: %v", err)
	}
	if texts.Main == nil || *texts.Main != "{\"old\":1}" {
		t.Fatalf("旧画板内容被改了：%v", texts.Main)
	}
}

// 画板内容原样落盘：不认识的字段与节点类型原封不动（Go 侧不重写画板）。
func TestBoardContentKeepsUnknownFields(t *testing.T) {
	s := New(t.TempDir())
	path := filepath.Join(s.BoardDir(), "画板"+BoardExt)
	text := "{\"format_version\":2,\"title\":\"本地\",\"未来字段\":{\"x\":1},\"nodes\":[{\"id\":\"n\",\"type\":\"未来类型\",\"raw\":{\"a\":1}}]}"

	if r := s.WriteBoard(path, text, WriteOptions{CreateOnly: true}); !r.OK {
		t.Fatalf("WriteBoard: %+v", r)
	}
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	if string(data) != text {
		t.Fatalf("content = %q, want it kept as is", string(data))
	}
}

// 默认标题与归档目录名与共享契约一致（两边各自定义，靠这条测试对齐）。
func TestPolicyNamesMatchSharedContract(t *testing.T) {
	data, err := os.ReadFile(filepath.Join("..", "..", "..", "contracts", "board-policy.json"))
	if err != nil {
		t.Fatalf("ReadFile: %v", err)
	}
	var policy struct {
		DefaultBoardTitle string `json:"default_board_title"`
		ArchiveDir        string `json:"archive_dir"`
	}
	if err := json.Unmarshal(data, &policy); err != nil {
		t.Fatalf("Unmarshal: %v", err)
	}
	if policy.DefaultBoardTitle != DefaultBoardTitle {
		t.Fatalf("default title = %q, want %q", DefaultBoardTitle, policy.DefaultBoardTitle)
	}
	if policy.ArchiveDir != ArchiveDir {
		t.Fatalf("archive dir = %q, want %q", ArchiveDir, policy.ArchiveDir)
	}
}

// 画板列表带上画板体量（#158）：引用的任务目录与独立图片各计一次，读不懂的画板为 null（未知，不当成 0）。
func TestListReportsBoardBodySize(t *testing.T) {
	s := New(t.TempDir())
	write := func(rel string, size int) {
		t.Helper()
		abs := filepath.Join(s.Root(), filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			t.Fatalf("MkdirAll: %v", err)
		}
		if err := os.WriteFile(abs, make([]byte, size), 0o644); err != nil {
			t.Fatalf("WriteFile: %v", err)
		}
	}
	write("2026-01-01/20260101T000000Z-aaaaaaaa/result.png", 700)
	write("2026-01-01/20260101T000000Z-aaaaaaaa/task.json", 300)
	write("导入参考图/bbbb.png", 60)

	// 两个节点指向同一个任务目录：板内只算一次（1000），加独立图片 60。
	text := `{"format_version": 2, "title": "体量", "viewport": {"zoom": 1, "x": 0, "y": 0}, "nodes": [
	  {"id": "r", "type": "result", "pos": [0,0], "size": [1,1], "task_id": "20260101T000000Z-aaaaaaaa", "file": "result.png",
	   "path": "2026-01-01/20260101T000000Z-aaaaaaaa/result.png", "layer_count": 0,
	   "record": {"model": "m", "prompt": "", "negative_prompt": "", "submitted_at": ""}},
	  {"id": "t", "type": "task", "pos": [0,0], "size": [1,1], "model": "m",
	   "size_spec": {"tier": null, "ratio": null, "width": null, "height": null},
	   "image_ports": 0, "layer_decomposition": false, "transparent_background": false,
	   "last_submitted": {"task_id": "20260101T000000Z-aaaaaaaa", "copy_task_ids": []}},
	  {"id": "i", "type": "reference", "pos": [0,0], "size": [1,1], "path": "导入参考图/bbbb.png", "sha256": "bbbb", "display_name": "参考.png"}
	], "edges": []}`
	if r := s.WriteBoard(filepath.Join(s.BoardDir(), "有体量"+BoardExt), text, WriteOptions{CreateOnly: true}); !r.OK {
		t.Fatalf("WriteBoard: %+v", r)
	}
	if r := s.WriteBoard(filepath.Join(s.BoardDir(), "读不懂"+BoardExt), "{ 坏了", WriteOptions{CreateOnly: true}); !r.OK {
		t.Fatalf("WriteBoard: %+v", r)
	}

	listing, err := s.List()
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	byName := map[string]*int64{}
	for _, b := range listing.Boards {
		byName[b.Name] = b.Bytes
	}
	if got := byName["有体量"+BoardExt]; got == nil || *got != 1060 {
		t.Fatalf("有体量的画板 = %v, want 1060", got)
	}
	if got := byName["读不懂"+BoardExt]; got != nil {
		t.Fatalf("读不懂的画板体量 = %d, want 未知（null）", *got)
	}
}

// 主文件读不懂但备份还在：按备份算，与打开画板时的回退一致。
func TestListFallsBackToBackupForBodySize(t *testing.T) {
	s := New(t.TempDir())
	abs := filepath.Join(s.BoardDir(), "回退"+BoardExt)
	if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	ref := filepath.Join(s.Root(), "导入参考图", "cccc.png")
	if err := os.MkdirAll(filepath.Dir(ref), 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	if err := os.WriteFile(ref, make([]byte, 25), 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	bak := `{"format_version": 2, "nodes": [{"id": "i", "type": "reference", "pos": [0,0], "size": [1,1], "path": "导入参考图/cccc.png", "sha256": "cccc", "display_name": "c.png"}], "edges": []}`
	if err := os.WriteFile(abs, []byte("{ 坏了"), 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	if err := os.WriteFile(abs+".bak", []byte(bak), 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}

	listing, err := s.List()
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(listing.Boards) != 1 {
		t.Fatalf("boards = %+v, want 1", listing.Boards)
	}
	if got := listing.Boards[0].Bytes; got == nil || *got != 25 {
		t.Fatalf("按备份算的体量 = %v, want 25", got)
	}
}
// 装配走 NewFollowing（共享数据根，Store 没有固定 root）时，列表体量仍按当前数据根量：
// 同一次统计不能因为 s.root 是空的就算出恒为 0 的体量；列表体量必须与 boardmeasure 对同一块画板的口径一致。
func TestListBodySizeFollowsSharedDataRoot(t *testing.T) {
	root := t.TempDir()
	store := NewFollowing(dataroot.NewRoots(root))
	write := func(rel string, size int) {
		t.Helper()
		abs := filepath.Join(root, filepath.FromSlash(rel))
		if err := os.MkdirAll(filepath.Dir(abs), 0o755); err != nil {
			t.Fatalf("MkdirAll: %v", err)
		}
		if err := os.WriteFile(abs, make([]byte, size), 0o644); err != nil {
			t.Fatalf("WriteFile: %v", err)
		}
	}
	write("2026-01-01/20260101T000000Z-aaaaaaaa/result.png", 700)
	write("2026-01-01/20260101T000000Z-aaaaaaaa/task.json", 300)
	write("导入参考图/bbbb.png", 60)

	text := `{"format_version": 2, "title": "体量", "viewport": {"zoom": 1, "x": 0, "y": 0}, "nodes": [
	  {"id": "r", "type": "result", "pos": [0,0], "size": [1,1], "task_id": "20260101T000000Z-aaaaaaaa", "file": "result.png",
	   "path": "2026-01-01/20260101T000000Z-aaaaaaaa/result.png", "layer_count": 0,
	   "record": {"model": "m", "prompt": "", "negative_prompt": "", "submitted_at": ""}},
	  {"id": "i", "type": "reference", "pos": [0,0], "size": [1,1], "path": "导入参考图/bbbb.png", "sha256": "bbbb", "display_name": "参考.png"}
	], "edges": []}`
	if r := store.WriteBoard(filepath.Join(store.BoardDir(), "共享根"+BoardExt), text, WriteOptions{CreateOnly: true}); !r.OK {
		t.Fatalf("WriteBoard: %+v", r)
	}

	listing, err := store.List()
	if err != nil {
		t.Fatalf("List: %v", err)
	}
	if len(listing.Boards) != 1 {
		t.Fatalf("boards = %+v, want 1", listing.Boards)
	}
	listed := listing.Boards[0].Bytes
	boardText := text
	want := boardmeasure.BoardBytes(root, &boardText, nil)
	if want == nil {
		t.Fatalf("BoardBytes: 读不懂这块画板")
	}
	if listed == nil || *listed != *want {
		t.Fatalf("列表体量 = %v，boardmeasure = %d，两处口径不一致", listed, *want)
	}
}

// 并发用同一标题 CreateBoard：锁内列出已有名称并新建，不会因重名撞车失败。
func TestConcurrentCreateBoardSameTitleAssignsUniqueNames(t *testing.T) {
	s := New(t.TempDir())
	const workers = 10
	var wg sync.WaitGroup
	var succeeded atomic.Int64
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func() {
			defer wg.Done()
			if _, r := s.CreateBoard("同名", "{\"format_version\":2,\"nodes\":[]}"); r.OK {
				succeeded.Add(1)
			}
		}()
	}
	wg.Wait()

	if succeeded.Load() != workers {
		t.Fatalf("并发同名新建成功 %d 次, want %d", succeeded.Load(), workers)
	}
	names, err := s.ListBoardNames(s.BoardDir())
	if err != nil || len(names) != workers {
		t.Fatalf("落盘画板 = %v, %v, want %d", names, err, workers)
	}
}

// 并发向同一路径 WriteNewFile：锁内串行，只允许一份成功，其余明确报 alreadyExists。
func TestConcurrentWriteNewFileRejectsDuplicates(t *testing.T) {
	s := New(t.TempDir())
	const workers = 10
	var wg sync.WaitGroup
	var okCount, dupCount atomic.Int64
	for i := 0; i < workers; i++ {
		wg.Add(1)
		go func(n int) {
			defer wg.Done()
			r := s.WriteNewFile("导入参考图/same.png", []byte{byte(n)})
			if r.OK {
				okCount.Add(1)
			} else if r.Kind == KindAlreadyExist {
				dupCount.Add(1)
			}
		}(i)
	}
	wg.Wait()
	if okCount.Load() != 1 || dupCount.Load() != workers-1 {
		t.Fatalf("WriteNewFile ok=%d alreadyExists=%d, want 1 and %d", okCount.Load(), dupCount.Load(), workers-1)
	}
}

// RenameBoard 禁止源或目标落入归档子目录：归档只读不可改名，也不能借改名绕过归档/取消归档。
func TestRenameBoardRejectsArchiveDir(t *testing.T) {
	s := New(t.TempDir())
	editable, r := s.CreateBoard("可编辑", "{\"title\":\"可编辑\"}")
	if !r.OK {
		t.Fatalf("CreateBoard: %+v", r)
	}
	intoArchive := filepath.Join(s.BoardDir(), ArchiveDir, "偷渡"+BoardExt)
	if got := s.RenameBoard(editable, intoArchive, ""); got.OK || got.Kind != KindInvalid {
		t.Fatalf("改名进归档目录 = %+v, want invalid", got)
	}
	if !s.IsFile(editable) || s.IsFile(intoArchive) {
		t.Fatalf("拒绝改名进归档后文件位置异常")
	}

	archivedSrc := filepath.Join(s.BoardDir(), ArchiveDir, filepath.Base(editable))
	if got := s.ArchiveBoard(editable, archivedSrc, ""); !got.OK {
		t.Fatalf("ArchiveBoard: %+v", got)
	}
	outOfArchive := filepath.Join(s.BoardDir(), "逃出归档"+BoardExt)
	if got := s.RenameBoard(archivedSrc, outOfArchive, ""); got.OK || got.Kind != KindArchived {
		t.Fatalf("改名移出归档目录 = %+v, want archived", got)
	}
	inArchive := filepath.Join(s.BoardDir(), ArchiveDir, "归档内改名"+BoardExt)
	if got := s.RenameBoard(archivedSrc, inArchive, ""); got.OK || got.Kind != KindArchived {
		t.Fatalf("归档内改名 = %+v, want archived", got)
	}
	if !s.IsFile(archivedSrc) || s.IsFile(outOfArchive) || s.IsFile(inArchive) {
		t.Fatalf("归档原件不应被改名搬动")
	}
}

// 主文件缺失仅剩 .bak 孤儿时惰性读取 .bak 计算体量；主文件有效时以主文件为准。
func TestListBodySizeOrphanBackupAndValidMain(t *testing.T) {
	s := New(t.TempDir())
	if err := os.MkdirAll(filepath.Join(s.Root(), "导入参考图"), 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	if err := os.WriteFile(filepath.Join(s.Root(), "导入参考图", "a.png"), make([]byte, 17), 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	if err := os.WriteFile(filepath.Join(s.Root(), "导入参考图", "b.png"), make([]byte, 43), 0o644); err != nil {
		t.Fatalf("WriteFile: %v", err)
	}
	mainText := `{"format_version":2,"nodes":[{"id":"i","type":"reference","path":"导入参考图/a.png"}],"edges":[]}`
	bakText := `{"format_version":2,"nodes":[{"id":"i","type":"reference","path":"导入参考图/b.png"}],"edges":[]}`

	abs := filepath.Join(s.BoardDir(), "孤儿测试"+BoardExt)
	if err := os.MkdirAll(s.BoardDir(), 0o755); err != nil {
		t.Fatalf("MkdirAll: %v", err)
	}
	if err := os.WriteFile(abs, []byte(mainText), 0o644); err != nil {
		t.Fatalf("WriteFile main: %v", err)
	}
	if err := os.WriteFile(abs+".bak", []byte(bakText), 0o644); err != nil {
		t.Fatalf("WriteFile bak: %v", err)
	}

	listing, err := s.List()
	if err != nil || len(listing.Boards) != 1 || listing.Boards[0].Bytes == nil || *listing.Boards[0].Bytes != 17 {
		t.Fatalf("主文件有效时体量 = %+v, %v, want 17", listing.Boards, err)
	}

	if err := os.Remove(abs); err != nil {
		t.Fatalf("Remove main: %v", err)
	}
	listing, err = s.List()
	if err != nil || len(listing.Boards) != 1 || listing.Boards[0].Bytes == nil || *listing.Boards[0].Bytes != 43 {
		t.Fatalf("主文件缺失仅剩 .bak 时体量 = %+v, %v, want 43", listing.Boards, err)
	}
}
