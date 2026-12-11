package dataroot

import (
	"path/filepath"
	"sync"
)

type Roots struct {
	mu     sync.RWMutex
	root   string
	moving bool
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

func (r *Roots) Join(parts ...string) string {
	return filepath.Join(append([]string{r.Current()}, parts...)...)
}

func (r *Roots) BeginMove() bool {
	r.mu.Lock()
	defer r.mu.Unlock()
	if r.moving {
		return false
	}
	r.moving = true
	return true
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
