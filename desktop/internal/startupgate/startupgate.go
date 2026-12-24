// Package startupgate 提供按应用身份划分的同用户会话跨进程启动门，
// 用于串行化「框架首启判定 → 取得 Kacha 单实例与数据根锁或拒绝退出」这一段。
package startupgate

import (
	"os"
	"sync"
)

// Gate 持有进程级启动门；Release 幂等释放。
type Gate struct {
	releaseOnce sync.Once
	releaseFn   func()
}

// Release 幂等释放启动门；未持锁或零值 Gate 调用安全无副作用。
func (g *Gate) Release() {
	if g == nil {
		return
	}
	g.releaseOnce.Do(func() {
		if g.releaseFn != nil {
			g.releaseFn()
		}
	})
}

// Acquire 阻塞获取当前身份在 Local 会话命名空间下的启动门。
// MYGO_GENERATE 仅做绑定代码生成，直接返回无操作门，不创建互斥量也不产生内核/磁盘副作用。
func Acquire(identifier, appName string) (*Gate, error) {
	if os.Getenv("MYGO_GENERATE") != "" {
		return &Gate{}, nil
	}
	return acquirePlatformGate(identifier, appName)
}
