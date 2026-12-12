package videomedia

import (
	"bytes"
	"encoding/binary"
	"io"
	"os"
	"path/filepath"
	"strings"
)

var (
	videoExtensions = []string{"mp4", "mov", "webm", "mkv"}

	mimeTypes = map[string]string{
		".mp4":  "video/mp4",
		".mov":  "video/quicktime",
		".webm": "video/webm",
		".mkv":  "video/x-matroska",
	}

	ebmlMagic = []byte{0x1a, 0x45, 0xdf, 0xa3}

	imageOnlyFtypBrands = map[string]bool{
		"heic": true, "heix": true, "hevc": true, "hevx": true,
		"mif1": true, "msf1": true, "avif": true, "avis": true,
	}

	mp4VideoBrands = map[string]bool{
		"isom": true, "iso2": true, "iso3": true, "iso4": true,
		"iso5": true, "iso6": true, "mp41": true, "mp42": true,
		"avc1": true, "M4V ": true, "m4v ": true, "f4v ": true,
		"dash": true, "msdh": true, "msix": true, "mp71": true,
		"3gp4": true, "3gp5": true, "3gp6": true, "3gp7": true, "3g2a": true,
	}
)

// Extensions returns a fresh slice of supported video file extensions (without leading dot).
func Extensions() []string {
	out := make([]string, len(videoExtensions))
	copy(out, videoExtensions)
	return out
}

// MIMETypes returns a fresh map of supported video extensions (with leading dot) to MIME types.
func MIMETypes() map[string]string {
	out := make(map[string]string, len(mimeTypes))
	for k, v := range mimeTypes {
		out[k] = v
	}
	return out
}

// IsVideoExt reports whether ext (with or without leading dot, case-insensitive) is a supported video extension.
func IsVideoExt(ext string) bool {
	switch strings.ToLower(strings.TrimPrefix(ext, ".")) {
	case "mp4", "mov", "webm", "mkv":
		return true
	default:
		return false
	}
}

// IsVideoPath reports whether path has a supported video extension.
func IsVideoPath(p string) bool {
	return IsVideoExt(filepath.Ext(p))
}

// ExpectedContainerForPath maps a file path extension to its expected container format name.
func ExpectedContainerForPath(p string) (string, bool) {
	switch strings.ToLower(filepath.Ext(p)) {
	case ".mp4", ".m4v":
		return "mp4", true
	case ".mov":
		return "mov", true
	case ".webm":
		return "webm", true
	case ".mkv":
		return "mkv", true
	default:
		return "", false
	}
}

// SniffContainer inspects the leading bytes of a file and returns "mp4", "mov", "webm", "mkv", or "".
// Image-only ISO BMFF brands (such as heic/avif/mif1) are explicitly rejected.
func SniffContainer(header []byte) string {
	if format := sniffISOBMFF(header); format != "" {
		return format
	}
	return sniffEBML(header)
}

// HasVideoContainerHeader opens path, reads up to 256 leading bytes, and checks for a valid video container signature.
func HasVideoContainerHeader(p string) (bool, error) {
	f, err := os.Open(p)
	if err != nil {
		return false, err
	}
	defer func() { _ = f.Close() }()
	buf := make([]byte, 256)
	n, err := f.Read(buf)
	if err != nil && err != io.EOF {
		return false, err
	}
	return SniffContainer(buf[:n]) != "", nil
}

func sniffISOBMFF(header []byte) string {
	if len(header) < 12 || string(header[4:8]) != "ftyp" {
		return ""
	}
	boxSize := binary.BigEndian.Uint32(header[0:4])
	if boxSize != 0 && boxSize != 1 && boxSize < 12 {
		return ""
	}
	major := string(header[8:12])
	if imageOnlyFtypBrands[major] {
		return ""
	}
	if major == "qt  " {
		return "mov"
	}
	if mp4VideoBrands[major] {
		return "mp4"
	}
	limit := len(header)
	if boxSize >= 16 && int(boxSize) < limit {
		limit = int(boxSize)
	}
	if limit > 128 {
		limit = 128
	}
	for off := 16; off+4 <= limit; off += 4 {
		brand := string(header[off : off+4])
		if brand == "qt  " {
			return "mov"
		}
		if mp4VideoBrands[brand] {
			return "mp4"
		}
	}
	return ""
}

func sniffEBML(header []byte) string {
	if len(header) < 8 || !bytes.HasPrefix(header, ebmlMagic) {
		return ""
	}
	window := header
	if len(window) > 256 {
		window = window[:256]
	}
	idx := bytes.Index(window[4:], []byte{0x42, 0x82})
	if idx < 0 {
		return ""
	}
	pos := 4 + idx + 2
	if pos >= len(window) {
		return ""
	}
	sizeByte := window[pos]
	if sizeByte&0x80 == 0 {
		return ""
	}
	docLen := int(sizeByte & 0x7f)
	start := pos + 1
	end := start + docLen
	if docLen == 0 || end > len(window) {
		return ""
	}
	switch strings.ToLower(string(window[start:end])) {
	case "webm":
		return "webm"
	case "matroska":
		return "mkv"
	default:
		return ""
	}
}
