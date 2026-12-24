package dataroot

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"sync"
)

// ErrRootOccupied 表示目标数据根已被另一进程（或本会话另一持有者）持有写保护锁。
var ErrRootOccupied = errors.New("数据根正被其他运行中的 Kacha 实例占用")

// RootGuard 持有某个实际数据根对应的跨进程排他写锁句柄。
type RootGuard struct {
	name string
	drop func() error
	once sync.Once
}

// RootMutexName 按规范化后的实际根路径派生当前用户会话级 named mutex 名称，
// 与打包身份（正式版/开发版）无关：同一实际根必然映射到同一个互斥量。
func RootMutexName(root string) (string, error) {
	key, err := canonicalRootKey(root)
	if err != nil {
		return "", err
	}
	sum := sha256.Sum256([]byte(key))
	return "Local\\kacha-data-root-" + hex.EncodeToString(sum[:8]), nil
}

// AcquireRootGuard 非阻塞取得实际数据根的跨进程写锁。
// 目标已占用、系统调用失败或未返回有效句柄时都返回错误（fail-closed），绝不无保护放行。
func AcquireRootGuard(root string) (*RootGuard, error) {
	name, err := RootMutexName(root)
	if err != nil {
		return nil, fmt.Errorf("解析数据根锁标识失败: %w", err)
	}
	drop, alreadyExists, err := acquirePlatformRootMutex(name)
	if alreadyExists {
		return nil, fmt.Errorf("%w（%s）", ErrRootOccupied, root)
	}
	if err != nil {
		return nil, fmt.Errorf("创建数据根写保护互斥量 %s 失败: %w", name, err)
	}
	if drop == nil {
		return nil, fmt.Errorf("创建数据根写保护互斥量 %s 未返回有效句柄", name)
	}
	return &RootGuard{name: name, drop: drop}, nil
}

// Release 幂等释放数据根写保护句柄。
func (g *RootGuard) Release() error {
	if g == nil {
		return nil
	}
	var err error
	g.once.Do(func() {
		if g.drop != nil {
			err = g.drop()
		}
	})
	return err
}
