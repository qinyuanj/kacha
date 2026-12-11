package clipboard

import (
	"encoding/base64"
	"errors"
	"net/url"
	"path/filepath"
	"strings"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/transfer"
)

type Snapshot struct {
	Kind    string   `json:"kind"`
	Text    string   `json:"text"`
	Images  []string `json:"images"`
	Reason  string   `json:"reason"`
	Formats []string `json:"formats"`
}

type Writer interface {
	WriteImage(png []byte) error
}

type mygoWriter struct{}

func (mygoWriter) WriteImage(png []byte) error { return mygo.Clipboard.WriteImage(png) }

type ImageFileWriter interface {
	WriteImageWithFile(png []byte, absPath string) error
}

func imageFileData(png []byte, absPath string) (transfer.Data, error) {
	if !filepath.IsAbs(absPath) {
		return transfer.Data{}, errors.New("图片路径不是绝对路径")
	}
	p := filepath.ToSlash(absPath)
	if !strings.HasPrefix(p, "/") {
		p = "/" + p
	}
	u := (&url.URL{Scheme: "file", Path: p}).String()
	return transfer.New(transfer.NewItem(
		transfer.Bytes(transfer.PNG, png),
		transfer.Bytes(transfer.URIList, []byte(u)),
		transfer.Bytes(transfer.FileList, []byte(u)),
	)), nil
}

func (mygoWriter) WriteImageWithFile(png []byte, absPath string) error {
	data, err := imageFileData(png, absPath)
	if err != nil {
		return err
	}
	return mygo.Clipboard.Write(data)
}

type TextWriter interface {
	WriteText(text string)
}

type mygoTextWriter struct{}

func (mygoTextWriter) WriteText(text string) { mygo.Clipboard.WriteText(text) }

type TextReader interface {
	ReadText() string
}

type mygoTextReader struct{}

func (mygoTextReader) ReadText() string { return mygo.Clipboard.ReadText() }

type Service struct {
	Writer     Writer
	TextWriter TextWriter
	TextReader TextReader
}

func (s Service) writer() Writer {
	if s.Writer != nil {
		return s.Writer
	}
	return mygoWriter{}
}

func (s Service) textWriter() TextWriter {
	if s.TextWriter != nil {
		return s.TextWriter
	}
	return mygoTextWriter{}
}

func (s Service) textReader() TextReader {
	if s.TextReader != nil {
		return s.TextReader
	}
	return mygoTextReader{}
}

const TextFailed = "failed"

type TextCopyOutcome struct {
	OK      bool   `json:"ok"`
	Kind    string `json:"kind"`
	Message string `json:"message"`
}

func (s Service) WriteText(text string) TextCopyOutcome {
	s.textWriter().WriteText(text)
	if strings.ReplaceAll(s.textReader().ReadText(), "\r\n", "\n") != strings.ReplaceAll(text, "\r\n", "\n") {
		return TextCopyOutcome{Kind: TextFailed, Message: "复制文本失败：系统剪贴板没有写进去，请重试"}
	}
	return TextCopyOutcome{OK: true}
}

func (Service) Read() Snapshot {
	formats := formatNames(mygo.Clipboard.Formats())
	data, err := mygo.Clipboard.Read(transfer.Text, transfer.PNG, transfer.FileList)
	if err != nil && !isFormatMiss(err) {
		kind, reason := readFailureKindReason(err)
		return Snapshot{Kind: kind, Reason: reason, Formats: formats}
	}
	content := Content{}
	if text, err := data.Read(transfer.Text); err == nil {
		content.Text = string(text)
		content.HasText = true
	}
	for _, item := range data.Items() {
		bytes, err := item.Read(transfer.PNG)
		if err != nil || len(bytes) == 0 {
			continue
		}
		content.Images = append(content.Images, bytes)
	}
	if _, err := data.Read(transfer.FileList); err == nil {
		content.HasFiles = true
	}
	for _, f := range data.Formats() {
		if f == transfer.Text || f == transfer.PNG || f == transfer.FileList {
			continue
		}
		content.OtherFormats = append(content.OtherFormats, string(f))
	}
	outcome := Classify(content)
	snapshot := Snapshot{
		Kind:    string(outcome.Kind),
		Text:    outcome.Text,
		Reason:  outcome.Reason,
		Formats: formats,
		Images:  []string{},
	}
	for _, image := range outcome.Images {
		snapshot.Images = append(snapshot.Images, base64.StdEncoding.EncodeToString(image))
	}
	return snapshot
}

const (
	ImageOK          = ""
	ImageUnsupported = "unsupported"
	ImageInvalid     = "invalid"
	ImageBusy        = "busy"
	ImageFailed      = "failed"
)

type ImageCopyOutcome struct {
	OK        bool   `json:"ok"`
	Kind      string `json:"kind"`
	Message   string `json:"message"`
	Container string `json:"container"`
	Bytes     int    `json:"bytes"`
}

var ErrClipboardBusy = errors.New("系统剪贴板正被其他程序占用")

type Reader func(path string) ([]byte, error)

type Bound struct {
	Service
	read Reader
}

func NewBound(read Reader) Bound {
	return Bound{Service: Service{}, read: read}
}

func (b Bound) WriteText(text string) TextCopyOutcome { return b.Service.WriteText(text) }

func (b Bound) CopyImage(path, format string) ImageCopyOutcome {
	data, err := b.read(path)
	if err != nil {
		return ImageCopyOutcome{Kind: ImageInvalid, Message: "复制图片失败：读不到这张图（" + err.Error() + "），请用该节点的「另存为…」"}
	}
	return b.Service.CopyImageWithPath(data, format, path)
}

func (s Service) CopyImage(data []byte, format Format) ImageCopyOutcome {
	return s.copyImage(data, format, "")
}

func (s Service) CopyImageWithPath(data []byte, format Format, absPath string) ImageCopyOutcome {
	return s.copyImage(data, format, absPath)
}

func (s Service) copyImage(data []byte, format Format, absPath string) ImageCopyOutcome {
	normalized, err := Normalize(data, format)
	if err != nil {
		kind := kindOf(err)
		outcome := ImageCopyOutcome{Kind: kind, Message: copyMessage(kind, err, format)}
		var unsupported UnsupportedError
		if errors.As(err, &unsupported) {
			outcome.Container = string(unsupported.Container)
		}
		return outcome
	}
	var writeErr error
	if absPath != "" {
		if fileWriter, ok := s.writer().(ImageFileWriter); ok {
			writeErr = fileWriter.WriteImageWithFile(normalized, absPath)
		} else {
			writeErr = s.writer().WriteImage(normalized)
		}
	} else {
		writeErr = s.writer().WriteImage(normalized)
	}
	if writeErr != nil {
		kind := ImageFailed
		if isBusy(writeErr) {
			kind = ImageBusy
		}
		return ImageCopyOutcome{Kind: kind, Message: copyMessage(kind, writeErr, format)}
	}
	return ImageCopyOutcome{OK: true, Kind: ImageOK, Bytes: len(normalized)}
}

func kindOf(err error) string {
	if errors.Is(err, ErrUnsupportedContainer) {
		return ImageUnsupported
	}
	return ImageInvalid
}

func isBusy(err error) bool {
	if errors.Is(err, ErrClipboardBusy) || errors.Is(err, mygo.ErrClipboardChanged) || errors.Is(err, mygo.ErrClipboardReentrant) {
		return true
	}
	msg := strings.ToLower(err.Error())
	if strings.Contains(msg, mygoClipboardCantOpenHRESULT) {
		return true
	}
	return strings.Contains(msg, "busy") || strings.Contains(msg, "cannot lock") || strings.Contains(msg, "reentrant")
}

const mygoClipboardCantOpenHRESULT = "0x800401d0"

func copyMessage(kind string, err error, format Format) string {
	switch kind {
	case ImageUnsupported:
		name := string(format)
		var unsupported UnsupportedError
		if errors.As(err, &unsupported) {
			name = string(unsupported.Container)
		}
		return "复制图片失败：这张图的格式（" + name + "）不支持写入系统剪贴板，请用该节点的「另存为…」"
	case ImageBusy:
		return "复制图片失败：剪贴板正被其他程序占用，请稍后重试；也可以先用该节点的「另存为…」"
	case ImageInvalid:
		return "复制图片失败：这张图的内容无法识别，请用该节点的「另存为…」"
	default:
		return "复制图片失败：写入系统剪贴板失败，请重试；也可以先用该节点的「另存为…」"
	}
}

func formatNames(formats []transfer.Format) []string {
	names := make([]string, 0, len(formats))
	for _, f := range formats {
		names = append(names, string(f))
	}
	return names
}

func isFormatMiss(err error) bool {
	return errors.Is(err, transfer.ErrFormat)
}

func readFailureKindReason(err error) (kind string, reason string) {
	if isBusy(err) {
		return string(KindBusy), reasonOf(err)
	}
	return string(KindUnsupported), reasonOf(err)
}

func reasonOf(err error) string {
	switch {
	case errors.Is(err, mygo.ErrClipboardChanged):
		return ReasonChanged
	case isBusy(err):
		return ReasonBusy
	case strings.Contains(err.Error(), "exceeds 64 MiB"):
		return ReasonTooLarge
	default:
		return ReasonFailed
	}
}
