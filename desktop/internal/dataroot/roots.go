package dataroot

import (
	"path/filepath"
	"sync"
)

type Roots struct {
	mu        sync.RWMutex
	root      string
	moving    bool
	useReason string
	guard     *RootGuard
}

func NewRoots(root string) *Roots {
	return &Roots{root: root}
}

func (r *Roots) Current() string {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.root
}

func (r *Roots) Switch(root string) {
	r.mu.Lock()
	r.root = root
	r.mu.Unlock()
}

// AttachGuard 绑定当前数据根已取得的跨进程写保护锁（由启动流程持有并传入）。
func (r *Roots) AttachGuard(g *RootGuard) {
	r.mu.Lock()
	r.guard = g
	r.mu.Unlock()
}

// SwitchGuarded 原子切换当前数据根及其写保护锁，返回旧根锁供调用方在切换完成后释放。
func (r *Roots) SwitchGuarded(root string, next *RootGuard) (prev *RootGuard) {
	r.mu.Lock()
	prev = r.guard
	r.root = root
	r.guard = next
	r.mu.Unlock()
	return prev
}

// ReleaseGuard 释放当前持有的根写保护锁（退出回调与 Run 返回兜底共用，幂等）。
func (r *Roots) ReleaseGuard() error {
	r.mu.Lock()
	g := r.guard
	r.guard = nil
	r.mu.Unlock()
	return g.Release()
}

func (r *Roots) Join(parts ...string) string {
	return filepath.Join(append([]string{r.Current()}, parts...)...)
}

func (r *Roots) BeginMove() bool {
	return r.BeginMoveOrBusy() == ""
}

// BeginMoveOrBusy claims exclusive use for migration, or explains why it cannot.
func (r *Roots) BeginMoveOrBusy() string {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.moving {
		return "已有迁移在进行，请等它结束"
	}
	if r.useReason != "" {
		return r.useReason
	}
	r.moving = true
	return ""
}

// TryUse claims the current root against Move, returning the root and a release function.
// A nil release means no claim was taken. The caller must hold the claim through all I/O.
func (r *Roots) TryUse(reason string) (string, func()) {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.moving || r.useReason != "" || reason == "" {
		return "", nil
	}
	r.useReason = reason
	return r.root, sync.OnceFunc(func() {
		r.mu.Lock()
		r.useReason = ""
		r.mu.Unlock()
	})
}

func (r *Roots) EndMove() {
	r.mu.Lock()
	r.moving = false
	r.mu.Unlock()
}

func (r *Roots) Moving() bool {
	r.mu.RLock()
	defer r.mu.RUnlock()
	return r.moving
}
