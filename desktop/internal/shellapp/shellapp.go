package shellapp

import (
	"os"
	"path/filepath"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/localstore"
)

type Features struct {
	Generation bool `json:"generation"`
	Usage      bool `json:"usage"`
	PackExport bool `json:"pack_export"`
	Archive    bool `json:"archive"`
	Update     bool `json:"update"`
	Feedback   bool `json:"feedback"`
}

func DesktopFeatures(updateEnabled bool) Features {
	return Features{Generation: true, Usage: true, PackExport: true, Archive: true, Update: updateEnabled, Feedback: true}
}

type Info struct {
	Version      string   `json:"version"`
	UserDataRoot string   `json:"user_data_root"`
	BoardRoot    string   `json:"board_root"`
	Features     Features `json:"features"`
}

type Shell struct {
	version       string
	root          string
	roots         *dataroot.Roots
	updateEnabled func() bool
}

func New(version, userDataRoot string) *Shell {
	return &Shell{version: version, root: userDataRoot}
}

func NewFollowing(version string, roots *dataroot.Roots) *Shell {
	return &Shell{version: version, roots: roots}
}

func (s *Shell) WithUpdateEnabled(fn func() bool) *Shell {
	s.updateEnabled = fn
	return s
}

func (s *Shell) UserDataRoot() string {
	if s.roots != nil {
		return s.roots.Current()
	}
	return s.root
}

func (s *Shell) Version() string { return s.version }

func (s *Shell) Info() (Info, error) {
	root := s.UserDataRoot()
	boardRoot := filepath.Join(root, localstore.BoardsDir)
	for _, dir := range []string{root, boardRoot} {
		if err := os.MkdirAll(dir, 0o755); err != nil {
			return Info{}, err
		}
	}
	updateOn := s.updateEnabled != nil && s.updateEnabled()
	return Info{
		Version:      s.version,
		UserDataRoot: root,
		BoardRoot:    boardRoot,
		Features:     DesktopFeatures(updateOn),
	}, nil
}
