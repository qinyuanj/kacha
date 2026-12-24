package storage

import (
	"errors"
	"log"
	"sync"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/moveroot"
)

type Outcome struct {
	OK      bool   `json:"ok"`
	Kind    string `json:"kind"`
	Message string `json:"message"`
	Root    string `json:"root"`
	Files   int    `json:"files"`
	Bytes   int64  `json:"bytes"`
}

type Status struct {
	Root   string `json:"root"`
	Moving bool   `json:"moving"`
	Done   int    `json:"done"`
	Total  int    `json:"total"`
}

type Service struct {
	roots       *dataroot.Roots
	statePathFn func() string

	mu    sync.Mutex
	done  int
	total int
	busy  func() string
}

func NewWithBusy(roots *dataroot.Roots, statePath string, busy func() string) *Service {
	return NewWithBusyState(roots, func() string { return statePath }, busy)
}

// NewWithBusyState 允许在 App.Run 之前先绑定服务，待启动完成取得数据根后再由回调返回最新 shell-state.json 路径。
func NewWithBusyState(roots *dataroot.Roots, statePath func() string, busy func() string) *Service {
	return &Service{roots: roots, statePathFn: statePath, busy: busy}
}

func (s *Service) Pick() (string, error) {
	paths, err := mygo.Dialog.Open(mygo.OpenDialogOptions{
		Title:             "选择本机数据位置",
		Directory:         true,
		CreateDirectories: true,
	})
	if err != nil || len(paths) == 0 {
		return "", err
	}
	return paths[0], nil
}

func (s *Service) Status() Status {
	s.mu.Lock()
	defer s.mu.Unlock()
	return Status{Root: s.roots.Current(), Moving: s.roots.Moving(), Done: s.done, Total: s.total}
}

func (s *Service) Move(target string) Outcome {
	if reason := s.roots.BeginMoveOrBusy(); reason != "" {
		return Outcome{Kind: "busy", Message: reason}
	}
	defer func() {
		s.mu.Lock()
		s.done, s.total = 0, 0
		s.roots.EndMove()
		s.mu.Unlock()
	}()
	if busy := s.busy; busy != nil {
		if reason := busy(); reason != "" {
			return Outcome{Kind: "busy", Message: reason}
		}
	}

	source := s.roots.Current()
	var (
		targetGuard *dataroot.RootGuard
		adopted     bool
	)
	defer func() {
		if !adopted && targetGuard != nil {
			_ = targetGuard.Release()
		}
	}()
	statePath := ""
	if s.statePathFn != nil {
		statePath = s.statePathFn()
	}
	report, err := moveroot.Migrate(source, target, statePath, &moveroot.Options{
		Progress: func(p moveroot.Progress) {
			s.mu.Lock()
			s.done, s.total = p.Done, p.Total
			s.mu.Unlock()
		},
		LockTarget: func(dst string) (func() error, error) {
			g, lockErr := dataroot.AcquireRootGuard(dst)
			if lockErr != nil {
				return nil, lockErr
			}
			targetGuard = g
			return g.Release, nil
		},
	})
	if err != nil {
		if errors.Is(err, dataroot.ErrRootOccupied) {
			return Outcome{Kind: "busy", Message: err.Error() + "；请等对方退出后再迁移，或换一个目标位置"}
		}
		return Outcome{Kind: moveroot.KindOf(err), Message: err.Error()}
	}
	// 先原子换入新根与新根锁，再释放旧根锁：新根全程受锁保护，失败时旧根锁从未中断。
	prev := s.roots.SwitchGuarded(report.Target, targetGuard)
	adopted = true
	if err := prev.Release(); err != nil {
		log.Printf("kacha: 释放旧数据根写保护锁失败: %v", err)
	}
	return Outcome{OK: true, Root: report.Target, Files: report.Files, Bytes: report.Bytes}
}
