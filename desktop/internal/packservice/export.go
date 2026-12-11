package packservice

import (
	"os"
	"sync"
	"sync/atomic"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/packexport"
)

var exportSaveDialog = func(opts mygo.SaveDialogOptions) (string, error) { return mygo.Dialog.Save(opts) }

var exportOverwriteDialog = func(target string) (bool, error) {
	res, err := mygo.Dialog.Message(mygo.MessageOptions{
		Type:               mygo.MessageWarning,
		Title:              "导出画板包",
		Message:            "目标已存在，是否覆盖？",
		Detail:             target,
		Buttons:            []string{"覆盖", "取消"},
		DefaultButton:      1,
		CancelButton:       1,
		DestructiveButtons: []int{0},
	})
	if err != nil {
		return false, err
	}
	return res.Button == 0, nil
}

type ExportTarget struct {
	Path      string `json:"path"`
	Overwrite bool   `json:"overwrite"`
}

type ExportOutcome struct {
	OK      bool               `json:"ok"`
	Kind    string             `json:"kind"`
	Step    string             `json:"step"`
	Message string             `json:"message"`
	Result  *packexport.Result `json:"result,omitempty"`
}

type ExportSnapshot struct {
	Running  bool           `json:"running"`
	Progress Progress       `json:"progress"`
	Outcome  *ExportOutcome `json:"outcome"`
}

type exportState struct {
	mu         sync.Mutex
	running    bool
	progress   Progress
	outcome    *ExportOutcome
	generation atomic.Int64
}

func (s *Service) PickExport(name string) (ExportTarget, error) {
	path, err := exportSaveDialog(mygo.SaveDialogOptions{
		Title:       "导出画板包",
		DefaultPath: name,
		Filters:     []mygo.FileFilter{{Name: "画板包", Extensions: []string{"ugcpack"}}},
	})
	if err != nil || path == "" {
		return ExportTarget{}, err
	}
	if _, statErr := os.Stat(path); statErr != nil {
		return ExportTarget{Path: path}, nil
	}
	confirmed, confirmErr := exportOverwriteDialog(path)
	if confirmErr != nil {
		return ExportTarget{}, confirmErr
	}
	if !confirmed {
		return ExportTarget{}, nil
	}
	return ExportTarget{Path: path, Overwrite: true}, nil
}

func (s *Service) Facts(spec packexport.Spec) ([]packexport.Fact, error) {
	facts, failure := packexport.Facts(s.Root(), spec)
	if failure != nil {
		return nil, failure
	}
	return facts, nil
}

func (s *Service) Export(target string, spec packexport.Spec, overwrite bool) ExportOutcome {
	st := &s.export
	st.mu.Lock()
	if s.moving() {
		st.mu.Unlock()
		return ExportOutcome{Kind: KindMoving, Step: packexport.StepCheck, Message: "正在迁移数据位置，完成前不能导出画板包"}
	}
	if st.running {
		st.mu.Unlock()
		return ExportOutcome{Kind: "busy", Message: "已有导出在进行，请等它结束"}
	}
	st.running = true
	st.progress = Progress{Step: packexport.StepCheck, Detail: "正在检查"}
	st.outcome = nil
	generation := st.generation.Add(1)
	st.mu.Unlock()
	go s.runExport(target, spec, overwrite, generation)
	return ExportOutcome{OK: true}
}

func (s *Service) ExportSnapshot() ExportSnapshot {
	st := &s.export
	st.mu.Lock()
	defer st.mu.Unlock()
	return ExportSnapshot{Running: st.running, Progress: st.progress, Outcome: st.outcome}
}

func (s *Service) CancelExport() {
	st := &s.export
	st.mu.Lock()
	running := st.running
	st.mu.Unlock()
	if running {
		st.generation.Add(1)
	}
}

func (s *Service) runExport(target string, spec packexport.Spec, overwrite bool, generation int64) {
	st := &s.export
	stale := func() bool { return st.generation.Load() != generation }
	result, err := packexport.Export(s.Root(), target, spec, overwrite, func(p packexport.Progress) {
		st.mu.Lock()
		defer st.mu.Unlock()
		if stale() {
			return
		}
		st.progress = Progress{Step: p.Step, Done: p.Done, Total: p.Total, Detail: p.Detail, BytesDone: p.BytesDone, BytesTotal: p.BytesTotal}
	}, stale)

	st.mu.Lock()
	defer st.mu.Unlock()
	st.running = false
	if stale() || (err != nil && err.Kind == packexport.KindCancelled) {
		st.outcome = &ExportOutcome{Kind: packexport.KindCancelled, Step: packexport.StepPack, Message: "已取消导出"}
		return
	}
	if err != nil {
		st.outcome = &ExportOutcome{Kind: err.Kind, Step: err.Step, Message: err.Message}
		return
	}
	st.outcome = &ExportOutcome{OK: true, Result: &result}
}
