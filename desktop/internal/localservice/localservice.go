package localservice

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"errors"
	"fmt"
	"image"
	_ "image/gif"
	_ "image/jpeg"
	"image/png"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/localstore"
	"github.com/qinyuanj/kacha/desktop/internal/videomedia"
)

const maxScanPixels = 1 << 20

type Service struct {
	store *localstore.Store
}

func New(store *localstore.Store) *Service {
	return &Service{store: store}
}

type Outcome struct {
	OK      bool   `json:"ok"`
	Kind    string `json:"kind"`
	Message string `json:"message"`
	Version string `json:"version"`
}

type BoardTexts struct {
	Main    *string `json:"main"`
	Bak     *string `json:"bak"`
	Version *string `json:"version"`
}

type BoardWriteOptions struct {
	Version    string `json:"version"`
	CreateOnly bool   `json:"create_only"`
}

type BoardEntry struct {
	Name     string `json:"name"`
	Path     string `json:"path"`
	Archived bool   `json:"archived"`
	Bytes    *int64 `json:"bytes"`
}

type Slots struct {
	Used  int `json:"used"`
	Total int `json:"total"`
}

type SizeLines struct {
	Warn  int64 `json:"warn"`
	Alert int64 `json:"alert"`
}

type BoardListing struct {
	Boards    []BoardEntry `json:"boards"`
	Slots     Slots        `json:"slots"`
	SizeLines SizeLines    `json:"size_lines"`
}

type DirEntry struct {
	Name  string `json:"name"`
	IsDir bool   `json:"is_dir"`
}

type ImageInfo struct {
	SHA256   string `json:"sha256"`
	Bytes    int64  `json:"bytes"`
	Width    int    `json:"width"`
	Height   int    `json:"height"`
	Format   string `json:"format"`
	HasAlpha bool   `json:"has_alpha"`
}

func (s *Service) ReadBoard(path string) (BoardTexts, error) {
	texts, err := s.store.ReadBoard(path)
	if err != nil {
		return BoardTexts{}, err
	}
	return BoardTexts{Main: texts.Main, Bak: texts.Bak, Version: texts.Version}, nil
}

func (s *Service) WriteBoard(path, text string, options BoardWriteOptions) Outcome {
	result := s.store.WriteBoard(path, text, localstore.WriteOptions{Version: options.Version, CreateOnly: options.CreateOnly})
	return Outcome{OK: result.OK, Kind: result.Kind, Message: result.Message, Version: result.Version}
}

type BoardCreated struct {
	Outcome
	Path string `json:"path"`
}

func (s *Service) CreateBoard(title, text string) BoardCreated {
	path, result := s.store.CreateBoard(title, text)
	if !result.OK {
		return BoardCreated{Outcome: Outcome{OK: false, Kind: result.Kind, Message: result.Message}, Path: path}
	}
	return BoardCreated{Outcome: Outcome{OK: true, Version: result.Version}, Path: path}
}

func (s *Service) ListBoardNames(dir string) ([]string, error) {
	return s.store.ListBoardNames(dir)
}

func (s *Service) ListBoards() (BoardListing, error) {
	listing, err := s.store.List()
	if err != nil {
		return BoardListing{}, err
	}
	boards := make([]BoardEntry, 0, len(listing.Boards))
	for _, b := range listing.Boards {
		boards = append(boards, BoardEntry{Name: b.Name, Path: b.Path, Archived: b.Archived, Bytes: b.Bytes})
	}
	return BoardListing{
		Boards:    boards,
		Slots:     Slots{Used: listing.Slots.Used, Total: listing.Slots.Total},
		SizeLines: SizeLines{Warn: listing.SizeLines.Warn, Alert: listing.SizeLines.Alert},
	}, nil
}

func (s *Service) RenameBoard(from, to string, version string) Outcome {
	result := s.store.RenameBoard(from, to, version)
	return Outcome{OK: result.OK, Kind: result.Kind, Message: result.Message, Version: result.Version}
}

func (s *Service) RenameBoardText(from, to, version, text string) Outcome {
	result := s.store.RenameBoardText(from, to, version, text)
	return Outcome{OK: result.OK, Kind: result.Kind, Message: result.Message, Version: result.Version}
}

func (s *Service) DeleteBoard(path string, version string) Outcome {
	result := s.store.RemoveBoard(path, version)
	return Outcome{OK: result.OK, Kind: result.Kind, Message: result.Message, Version: result.Version}
}

func (s *Service) ArchiveBoard(from, to, version string) Outcome {
	result := s.store.ArchiveBoard(from, to, version)
	return Outcome{OK: result.OK, Kind: result.Kind, Message: result.Message, Version: result.Version}
}

func (s *Service) UnarchiveBoard(from, to string) Outcome {
	result := s.store.UnarchiveBoard(from, to)
	return Outcome{OK: result.OK, Kind: result.Kind, Message: result.Message, Version: result.Version}
}

func wrapReadErr(err error) error {
	if errors.Is(err, os.ErrNotExist) {
		return fmt.Errorf("%s: %w", localstore.KindMissing, err)
	}
	return err
}

func (s *Service) ReadFile(path string) (string, error) {
	data, err := s.store.ReadFile(path)
	if err != nil {
		return "", wrapReadErr(err)
	}
	return base64.StdEncoding.EncodeToString(data), nil
}

func (s *Service) WriteNewFile(path string, data []byte) Outcome {
	result := s.store.WriteNewFile(path, data)
	return Outcome{OK: result.OK, Kind: result.Kind, Message: result.Message, Version: result.Version}
}

func (s *Service) WriteNewFileBase64(path, data string) (Outcome, error) {
	bytes, err := base64.StdEncoding.DecodeString(data)
	if err != nil {
		return Outcome{}, err
	}
	return s.WriteNewFile(path, bytes), nil
}

var saveDialog = func(opts mygo.SaveDialogOptions) (string, error) { return mygo.Dialog.Save(opts) }

func isVideoExt(ext string) bool {
	return videomedia.IsVideoExt(ext)
}

func saveCopyFilter(ext string) mygo.FileFilter {
	ext = strings.ToLower(strings.TrimPrefix(ext, "."))
	if isVideoExt(ext) {
		return mygo.FileFilter{Name: "视频", Extensions: []string{ext}}
	}
	return mygo.FileFilter{Name: "图片", Extensions: []string{ext}}
}

func sourceNoun(path string) string {
	if isVideoExt(filepath.Ext(path)) {
		return "源视频"
	}
	return "源图片"
}

func missingSourceMessage(path string, unreadable bool) string {
	noun := sourceNoun(path)
	if unreadable {
		return noun + "读不出来：" + filepath.Base(path)
	}
	return noun + "不存在：" + filepath.Base(path)
}

func (s *Service) SaveCopyAs(path string) (Outcome, error) {
	src, err := s.store.Resolve(path)
	if err != nil {
		return Outcome{}, err
	}
	info, err := os.Stat(src)
	if err != nil {
		if os.IsNotExist(err) {
			return Outcome{OK: false, Kind: localstore.KindMissing, Message: missingSourceMessage(src, false)}, nil
		}
		if os.IsPermission(err) {
			return Outcome{OK: false, Kind: localstore.KindFailed, Message: "没有权限读取" + sourceNoun(src) + "：" + filepath.Base(src)}, nil
		}
		return Outcome{}, err
	}
	if info.IsDir() {
		return Outcome{OK: false, Kind: localstore.KindMissing, Message: missingSourceMessage(src, true)}, nil
	}
	ext := strings.ToLower(strings.TrimPrefix(filepath.Ext(path), "."))
	if ext == "" {
		ext = "png"
	}
	target, err := saveDialog(mygo.SaveDialogOptions{
		Title:       "另存为",
		DefaultPath: filepath.Base(path),
		Filters:     []mygo.FileFilter{saveCopyFilter(ext)},
	})
	if err != nil {
		return Outcome{}, err
	}
	if target == "" {
		return Outcome{OK: false, Kind: "cancelled", Message: "已取消另存为"}, nil
	}
	if err := copyFileAtomic(src, target); err != nil {
		if os.IsNotExist(err) {
			return Outcome{OK: false, Kind: localstore.KindMissing, Message: missingSourceMessage(src, false)}, nil
		}
		if os.IsPermission(err) {
			return Outcome{OK: false, Kind: localstore.KindFailed, Message: "没有权限写入目标位置：" + filepath.Base(target)}, nil
		}
		return Outcome{OK: false, Kind: localstore.KindFailed, Message: err.Error()}, nil
	}
	return Outcome{OK: true}, nil
}

func copyFileAtomic(src, target string) error {
	in, err := os.Open(src)
	if err != nil {
		return err
	}
	defer func() { _ = in.Close() }()

	dir := filepath.Dir(target)
	if err := os.MkdirAll(dir, 0o755); err != nil {
		return err
	}
	tmp, err := os.CreateTemp(dir, ".kacha-copy-*.tmp")
	if err != nil {
		return err
	}
	tmpName := tmp.Name()
	done := false
	defer func() {
		_ = tmp.Close()
		if !done {
			_ = os.Remove(tmpName)
		}
	}()
	if _, err := io.Copy(tmp, in); err != nil {
		return err
	}
	if err := tmp.Sync(); err != nil {
		return err
	}
	if err := tmp.Close(); err != nil {
		return err
	}
	if err := os.Rename(tmpName, target); err != nil {
		return err
	}
	done = true
	return nil
}

func (s *Service) IsFile(path string) bool {
	return s.store.IsFile(path)
}

func (s *Service) ListDir(path string) ([]DirEntry, error) {
	entries, err := s.store.ListDir(path)
	if err != nil {
		return nil, wrapReadErr(err)
	}
	out := make([]DirEntry, 0, len(entries))
	for _, e := range entries {
		out = append(out, DirEntry{Name: e.Name, IsDir: e.IsDir})
	}
	return out, nil
}

func (s *Service) FileSha256(path string) (string, error) {
	sum, err := s.store.Sha256(path)
	if err != nil {
		return "", wrapReadErr(err)
	}
	return sum, nil
}

func (s *Service) InspectImage(path string) (ImageInfo, error) {
	data, err := s.store.ReadFile(path)
	if err != nil {
		return ImageInfo{}, wrapReadErr(err)
	}
	rawSum := sha256.Sum256(data)
	sum := hex.EncodeToString(rawSum[:])
	cfg, format, err := image.DecodeConfig(bytes.NewReader(data))
	if err != nil {
		return ImageInfo{}, fmt.Errorf("图片读不出来：%w", err)
	}
	hasAlpha := format == "png" && pngHasTransparentPixel(data)
	return ImageInfo{
		SHA256:   sum,
		Bytes:    int64(len(data)),
		Width:    cfg.Width,
		Height:   cfg.Height,
		Format:   format,
		HasAlpha: hasAlpha,
	}, nil
}

// ReadSettings returns nil when the file is missing and a pointer to "" when
// it exists but is empty, so the bridge can present null vs "" distinctly.
func (s *Service) ReadSettings() (*string, error) {
	return s.store.ReadMetaIfExists("settings.json")
}

func (s *Service) WriteSettings(text string) Outcome {
	result := s.store.WriteMeta("settings.json", text)
	return Outcome{OK: result.OK, Kind: result.Kind, Message: result.Message, Version: result.Version}
}

func (s *Service) ReadUiState() (*string, error) {
	return s.store.ReadMetaIfExists("ui-state.json")
}

func (s *Service) WriteUiState(text string) Outcome {
	result := s.store.WriteMeta("ui-state.json", text)
	return Outcome{OK: result.OK, Kind: result.Kind, Message: result.Message, Version: result.Version}
}

func (s *Service) ReadModelsCache() (*string, error) {
	return s.store.ReadMetaIfExists("models-cache.json")
}

func (s *Service) WriteModelsCache(text string) Outcome {
	result := s.store.WriteMeta("models-cache.json", text)
	return Outcome{OK: result.OK, Kind: result.Kind, Message: result.Message, Version: result.Version}
}

func (s *Service) ReadCapabilityOverride() (*string, error) {
	return s.store.ReadMetaIfExists("capabilities.override.json")
}

func (s *Service) BoardsDir() string {
	return s.store.BoardDir()
}

func (s *Service) UserDataRoot() string {
	return s.store.Root()
}

func pngHasTransparentPixel(data []byte) bool {
	img, err := png.Decode(bytes.NewReader(data))
	if err != nil {
		return false
	}
	bounds := img.Bounds()
	step := 1
	if pixels := bounds.Dx() * bounds.Dy(); pixels > maxScanPixels {
		step = pixels / maxScanPixels
		if step < 1 {
			step = 1
		}
	}
	count := 0
	for y := bounds.Min.Y; y < bounds.Max.Y; y++ {
		for x := bounds.Min.X; x < bounds.Max.X; x++ {
			if count%step == 0 {
				_, _, _, a := img.At(x, y).RGBA()
				if a < 0xffff {
					return true
				}
			}
			count++
		}
	}
	return false
}
