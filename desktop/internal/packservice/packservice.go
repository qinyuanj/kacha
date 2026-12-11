package packservice

import (
	"os"
	"sync"
	"sync/atomic"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/localstore"
	"github.com/qinyuanj/kacha/desktop/internal/packimport"
)

const KindMoving = "moving"

type Progress struct {
	Step       string `json:"step"`
	Done       int    `json:"done"`
	Total      int    `json:"total"`
	Detail     string `json:"detail"`
	BytesDone  int64  `json:"bytes_done"`
	BytesTotal int64  `json:"bytes_total"`
}

type Outcome struct {
	OK      bool               `json:"ok"`
	Kind    string             `json:"kind"`
	Step    string             `json:"step"`
	Message string             `json:"message"`
	Report  *packimport.Report `json:"report,omitempty"`
}

type Snapshot struct {
	Running  bool     `json:"running"`
	Progress Progress `json:"progress"`
	Outcome  *Outcome `json:"outcome"`
}

type Config struct {
	Root  string
	Roots *dataroot.Roots
	Store *localstore.Store
}

type Service struct {
	root  string
	roots *dataroot.Roots
	store *localstore.Store

	export exportState

	mu         sync.Mutex
	running    bool
	progress   Progress
	outcome    *Outcome
	generation atomic.Int64
}

func New(root string) *Service {
	return NewWithConfig(Config{Root: root})
}

func NewFollowing(roots *dataroot.Roots) *Service {
	return NewWithConfig(Config{Roots: roots})
}

func NewWithConfig(cfg Config) *Service {
	return &Service{root: cfg.Root, roots: cfg.Roots, store: cfg.Store}
}

func (s *Service) Root() string {
	if s.roots != nil {
		return s.roots.Current()
	}
	if s.store != nil {
		return s.store.Root()
	}
	return s.root
}

func (s *Service) moving() bool {
	return (s.roots != nil && s.roots.Moving()) || (s.store != nil && s.store.Moving())
}

func (s *Service) Pick() (string, error) {
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Title:   "导入画板包",
		Filters: []mygo.FileFilter{{Name: "画板包", Extensions: []string{"ugcpack", "zip"}}},
	})
	if err != nil {
		return "", err
	}
	if len(paths) == 0 {
		return "", nil
	}
	return paths[0], nil
}

func (s *Service) Start(packPath string) Outcome {
	if packPath == "" {
		return Outcome{Kind: "invalid", Step: packimport.StepCheck, Message: "没有选中画板包"}
	}
	if info, err := os.Stat(packPath); err != nil || info.IsDir() {
		return Outcome{Kind: "invalid", Step: packimport.StepCheck, Message: "选中的画板包读不出来：" + packPath}
	}
	s.mu.Lock()
	if s.moving() {
		s.mu.Unlock()
		return Outcome{Kind: KindMoving, Step: packimport.StepCheck, Message: "正在迁移数据位置，完成前不能导入画板包"}
	}
	if s.running {
		s.mu.Unlock()
		return Outcome{Kind: "busy", Message: "已有导入在进行，请等它结束"}
	}
	s.running = true
	s.progress = Progress{Step: packimport.StepCheck, Detail: "正在检查画板包"}
	s.outcome = nil
	generation := s.generation.Add(1)
	s.mu.Unlock()

	go s.run(packPath, generation)
	return Outcome{OK: true}
}

func (s *Service) Snapshot() Snapshot {
	s.mu.Lock()
	defer s.mu.Unlock()
	return Snapshot{Running: s.running, Progress: s.progress, Outcome: s.outcome}
}

func (s *Service) Cancel() {
	s.mu.Lock()
	running := s.running
	s.mu.Unlock()
	if running {
		s.generation.Add(1)
	}
}

func (s *Service) newImporter() *packimport.Importer {
	if s.store != nil {
		return packimport.NewWithStore(s.store)
	}
	if s.roots != nil {
		return packimport.NewWithStore(localstore.NewFollowing(s.roots))
	}
	return packimport.New(s.Root())
}

func (s *Service) run(packPath string, generation int64) {
	stale := func() bool { return s.generation.Load() != generation }

	importer := s.newImporter()
	importer.OnCancel(stale)
	importer.OnProgress(func(p packimport.Progress) {
		s.mu.Lock()
		defer s.mu.Unlock()
		if stale() {
			return
		}
		s.progress = Progress{Step: p.Step, Done: p.Done, Total: p.Total, Detail: p.Detail, BytesDone: p.BytesDone, BytesTotal: p.BytesTotal}
	})

	report, err := importer.Import(packPath)

	s.mu.Lock()
	defer s.mu.Unlock()
	s.running = false
	if stale() {
		s.outcome = &Outcome{Kind: packimport.KindCancelled, Step: s.progress.Step, Message: "已取消导入；已移入的任务目录保留"}
		return
	}
	if err != nil {
		failure := &packimport.Error{Kind: packimport.KindFailed, Step: s.progress.Step, Message: err.Error()}
		var typed *packimport.Error
		if errorsAs(err, &typed) {
			failure = typed
		}
		s.outcome = &Outcome{Kind: failure.Kind, Step: failure.Step, Message: failure.Message}
		return
	}
	s.outcome = &Outcome{OK: true, Report: &report}
}
