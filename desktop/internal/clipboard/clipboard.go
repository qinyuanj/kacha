package clipboard

import (
	"bytes"
	"errors"
)

type Kind string

const (
	KindMark        Kind = "mark"
	KindImages      Kind = "images"
	KindText        Kind = "text"
	KindEmpty       Kind = "empty"
	KindUnsupported Kind = "unsupported"
	KindBusy        Kind = "busy"
)

const (
	ReasonFiles    = "files"
	ReasonFormat   = "format"
	ReasonBusy     = "busy"
	ReasonChanged  = "changed"
	ReasonTooLarge = "tooLarge"
	ReasonFailed   = "failed"
)

var ErrUnsupported = errors.New("剪贴板内容不受支持")

var PNGMagic = []byte{0x89, 'P', 'N', 'G', 0x0d, 0x0a, 0x1a, 0x0a}

func IsPNG(data []byte) bool {
	return bytes.HasPrefix(data, PNGMagic)
}

type Content struct {
	Text         string
	HasText      bool
	Images       [][]byte
	HasFiles     bool
	OtherFormats []string
}

type Outcome struct {
	Kind   Kind
	Text   string
	Images [][]byte
	Reason string
}

func Classify(c Content) Outcome {
	out := Outcome{Text: c.Text, Images: c.Images}
	switch {
	case c.HasText && IsMarkText(c.Text):
		out.Kind = KindMark
	case len(c.Images) > 0:
		out.Kind = KindImages
	case c.HasFiles:
		out.Kind = KindUnsupported
		out.Reason = ReasonFiles
	case c.HasText && c.Text != "":
		out.Kind = KindText
	case len(c.OtherFormats) > 0:
		out.Kind = KindUnsupported
		out.Reason = ReasonFormat
	default:
		out.Kind = KindEmpty
	}
	return out
}

const markPrefix = "kacha:clip:v1:"

func IsMarkText(text string) bool {
	trimmed := trimSpace(text)
	if len(trimmed) <= len(markPrefix) || trimmed[:len(markPrefix)] != markPrefix {
		return false
	}
	digits := trimmed[len(markPrefix):]
	if digits[0] == '0' {
		return false
	}
	for _, c := range digits {
		if c < '0' || c > '9' {
			return false
		}
	}
	return true
}

func trimSpace(s string) string {
	start, end := 0, len(s)
	for start < end && isSpace(s[start]) {
		start++
	}
	for end > start && isSpace(s[end-1]) {
		end--
	}
	return s[start:end]
}

func isSpace(c byte) bool {
	switch c {
	case ' ', '\t', '\n', '\r', '\v', '\f':
		return true
	}
	return false
}
