package gateway

import (
	"bytes"
	"encoding/binary"
	"path/filepath"
	"strings"
)

var (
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

func expectedContainerForPath(path string) (string, bool) {
	switch strings.ToLower(filepath.Ext(path)) {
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

func sniffVideoContainer(header []byte) string {
	if format := sniffISOBMFF(header); format != "" {
		return format
	}
	return sniffEBML(header)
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
	// EBML DocType element ID is 0x42 0x82 followed by VINT length and ASCII DocType string.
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
	docType := strings.ToLower(string(window[start:end]))
	switch docType {
	case "webm":
		return "webm"
	case "matroska":
		return "mkv"
	default:
		return ""
	}
}
