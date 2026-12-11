package localservice

import (
	"os"
	"path/filepath"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/localstore"
)

var (
	showItemInFolder = func(path string) { mygo.Shell.ShowItemInFolder(path) }
	openPath         = func(path string) error { return mygo.Shell.OpenPath(path) }
)

func (s *Service) OpenTaskDir(path string) (Outcome, error) {
	resolved, err := s.store.Resolve(path)
	if err != nil {
		return Outcome{}, err
	}
	if info, statErr := os.Stat(resolved); statErr == nil {
		if info.IsDir() {
			return openResolvedDir(resolved), nil
		}
		showItemInFolder(resolved)
		return Outcome{OK: true}, nil
	} else if !os.IsNotExist(statErr) {
		return Outcome{}, statErr
	}

	parent := filepath.Dir(resolved)
	if _, err := s.store.Resolve(parent); err != nil {
		return Outcome{OK: false, Kind: localstore.KindMissing, Message: "所在任务目录不存在：" + filepath.Base(parent)}, nil
	}
	info, err := os.Stat(parent)
	if err != nil || !info.IsDir() {
		return Outcome{OK: false, Kind: localstore.KindMissing, Message: "所在任务目录不存在：" + filepath.Base(parent)}, nil
	}
	return openResolvedDir(parent), nil
}

func openResolvedDir(dir string) Outcome {
	if err := openPath(dir); err != nil {
		return Outcome{OK: false, Kind: localstore.KindFailed, Message: err.Error()}
	}
	return Outcome{OK: true}
}
