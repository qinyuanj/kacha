package clipboard

import (
	"bytes"
	"errors"
	"fmt"
	"image"
	_ "image/jpeg"
	"image/png"

	_ "golang.org/x/image/webp"
)

type Format = string

const (
	FormatPNG  Format = "png"
	FormatJPEG Format = "jpeg"
	FormatWebP Format = "webp"
)

type Container string

const (
	ContainerPNG     Container = "png"
	ContainerJPEG    Container = "jpeg"
	ContainerWebP    Container = "webp"
	ContainerTIFF    Container = "tiff"
	ContainerHEIC    Container = "heic"
	ContainerUnknown Container = "unknown"
)

var (
	ErrUnsupportedContainer = errors.New("图片容器不受支持")
	ErrInvalidImage         = errors.New("图片内容无法识别")
)

type UnsupportedError struct {
	Container Container
}

func (e UnsupportedError) Error() string {
	return fmt.Sprintf("%v：%s", ErrUnsupportedContainer, e.Container)
}

func (e UnsupportedError) Is(target error) bool { return target == ErrUnsupportedContainer }

var (
	tiffLittle = []byte{'I', 'I', 0x2a, 0x00}
	tiffBig    = []byte{'M', 'M', 0x00, 0x2a}
)

var heicBrands = map[string]bool{
	"heic": true, "heix": true, "hevc": true, "hevx": true,
	"heim": true, "heis": true, "hevm": true, "hevs": true,
	"mif1": true, "msf1": true, "avif": true, "avis": true,
}

func Sniff(data []byte) Container {
	switch {
	case IsPNG(data):
		return ContainerPNG
	case len(data) >= 3 && data[0] == 0xff && data[1] == 0xd8 && data[2] == 0xff:
		return ContainerJPEG
	case isWebP(data):
		return ContainerWebP
	case bytes.HasPrefix(data, tiffLittle), bytes.HasPrefix(data, tiffBig):
		return ContainerTIFF
	case isHEIC(data):
		return ContainerHEIC
	default:
		return ContainerUnknown
	}
}

func isWebP(data []byte) bool {
	return len(data) >= 12 && bytes.HasPrefix(data, []byte("RIFF")) && bytes.Equal(data[8:12], []byte("WEBP"))
}

func isHEIC(data []byte) bool {
	return len(data) >= 12 && bytes.Equal(data[4:8], []byte("ftyp")) && heicBrands[string(data[8:12])]
}

func Normalize(data []byte, format Format) ([]byte, error) {
	if len(data) == 0 {
		return nil, fmt.Errorf("%w：这张图没有内容（提示为 %q）", ErrInvalidImage, format)
	}
	container := Sniff(data)
	switch container {
	case ContainerPNG:
		if _, err := png.DecodeConfig(bytes.NewReader(data)); err != nil {
			return nil, fmt.Errorf("%w：PNG 内容损坏（%v）", ErrInvalidImage, err)
		}
		return data, nil
	case ContainerJPEG, ContainerWebP:
		img, _, err := image.Decode(bytes.NewReader(data))
		if err != nil {
			return nil, fmt.Errorf("%w：%s 解不开（%v）", ErrInvalidImage, container, err)
		}
		var out bytes.Buffer
		if err := png.Encode(&out, img); err != nil {
			return nil, fmt.Errorf("%w：转成 PNG 失败（%v）", ErrInvalidImage, err)
		}
		return out.Bytes(), nil
	case ContainerTIFF, ContainerHEIC:
		return nil, UnsupportedError{Container: container}
	default:
		return nil, fmt.Errorf("%w：认不出图片格式（提示为 %q）", ErrInvalidImage, format)
	}
}
