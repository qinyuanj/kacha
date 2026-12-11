package localservice

import (
	"path/filepath"
	"strings"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/localstore"
	"github.com/qinyuanj/kacha/desktop/internal/resultsave"
)

func saveResultFilters(name string) []mygo.FileFilter {
	ext := strings.TrimPrefix(filepath.Ext(name), ".")
	if isVideoExt(ext) {
		return []mygo.FileFilter{{Name: "视频", Extensions: []string{strings.ToLower(ext)}}}
	}
	return []mygo.FileFilter{{Name: "图片、视频或结果包", Extensions: []string{"png", "jpg", "jpeg", "webp", "gif", "mp4", "mov", "webm", "zip"}}}
}

func (s *Service) SaveResult(path string) (Outcome, error) {
	name := resultsave.SuggestedName(s.store.Root(), path)
	target, err := saveDialog(mygo.SaveDialogOptions{
		Title:       "保存结果",
		DefaultPath: name,
		Filters:     saveResultFilters(name),
	})
	if err != nil {
		return Outcome{}, err
	}
	if target == "" {
		return Outcome{Kind: "cancelled", Message: "已取消保存"}, nil
	}
	if failure := resultsave.SaveResult(s.store.Root(), path, target); failure != nil {
		return saveFailure(failure.Kind, failure.Message), nil
	}
	return Outcome{OK: true}, nil
}

func saveFailure(kind, message string) Outcome {
	outcome := Outcome{OK: false, Kind: localstore.KindFailed, Message: message}
	switch kind {
	case resultsave.KindMissing:
		outcome.Kind = "missing"
	case resultsave.KindForbidden:
		outcome.Kind = localstore.KindInvalid
	}
	return outcome
}
