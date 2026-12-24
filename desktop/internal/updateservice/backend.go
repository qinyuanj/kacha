package updateservice

import (
	"context"

	"github.com/egoist/mygo"
)

// UpdateCandidate 是框架 mygo.Updater.Check 检出的一个可安装更新句柄。
// Install 由真实 mygo.Update.Install(ctx, nil) 完成原子替换。
type UpdateCandidate interface {
	Version() string
	Notes() string
	Install(ctx context.Context) error
}

// UpdaterBackend 封装 mygo.Updater 模块：默认实现直连框架单例；
// 测试可通过 Options.Backend 注入以隔离全局单例或模拟特定阶段，集成测试用真实框架。
type UpdaterBackend interface {
	Enabled() bool
	SetSource(source mygo.UpdateSource)
	Check(ctx context.Context) (UpdateCandidate, error)
	RolledBack() string
}

type mygoUpdaterBackend struct{}

func (mygoUpdaterBackend) Enabled() bool { return mygo.Updater.Enabled() }

func (mygoUpdaterBackend) SetSource(source mygo.UpdateSource) { mygo.Updater.SetSource(source) }

func (mygoUpdaterBackend) Check(ctx context.Context) (UpdateCandidate, error) {
	up, err := mygo.Updater.Check(ctx)
	if err != nil || up == nil {
		return nil, err
	}
	return mygoCandidate{up: up}, nil
}

func (mygoUpdaterBackend) RolledBack() string { return mygo.Updater.RolledBack() }

type mygoCandidate struct{ up *mygo.Update }

func (c mygoCandidate) Version() string { return c.up.Version }

func (c mygoCandidate) Notes() string { return c.up.Notes }

func (c mygoCandidate) Install(ctx context.Context) error {
	// 进度在本地两阶段预下载里已实时上报；本地缓存安装交框架内部自验与原子替换。
	return c.up.Install(ctx, nil)
}
