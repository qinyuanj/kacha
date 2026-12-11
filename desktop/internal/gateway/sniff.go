package gateway

import "github.com/qinyuanj/kacha/desktop/internal/videomedia"

func expectedContainerForPath(path string) (string, bool) {
	return videomedia.ExpectedContainerForPath(path)
}

func sniffVideoContainer(header []byte) string {
	return videomedia.SniffContainer(header)
}
