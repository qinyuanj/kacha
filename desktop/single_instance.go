package main

import (
	"crypto/sha256"
	"encoding/hex"
	"log"
	"os"
	"sync"

	"github.com/egoist/mygo"
)

const (
	appName       = "Kacha"
	appIdentifier = "app.kacha.desktop"
)

// singleInstanceMutexName 按既定规则派生当前用户会话命名空间下的 Windows named mutex 名称：
// Local\kacha-single-instance-<sha256(identifier + "\n" + appName) 前 16 位十六进制>。
func singleInstanceMutexName(identifier, name string) string {
	sum := sha256.Sum256([]byte(identifier + "\n" + name))
	return "Local\\kacha-single-instance-" + hex.EncodeToString(sum[:8])
}

// singleInstanceIdentity 在 SetName 覆盖前根据运行时打包名称区分 mygo dev 开发版与正式版：
// mygo dev 的 devConfig 注入 "<name> Dev"（标识符 <identifier>.dev），而 mygo build（含 -debug）
// 注入正式名称与正式标识符，必须让开发版与已安装正式版持有不同的 named mutex 以允许共存。
func singleInstanceIdentity(bundledName string) (identifier, name string) {
	if bundledName == appName+" Dev" {
		return appIdentifier + ".dev", appName
	}
	return appIdentifier, appName
}

type singleInstanceGuard struct {
	name string
	once sync.Once
	drop func() error
}

// Release 幂等释放当前进程持有的单实例互斥句柄。
func (g *singleInstanceGuard) Release() error {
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

// acquireSingleInstanceGuard 先执行 MyGo 原生单实例锁（常规路径下保留跨版转发与窗口激活），
// 取得后再追加当前用户会话级 Windows named mutex，兜底长 TEMP 路径下的 fail-open。
// 命中已存在互斥量时记录诊断日志并返回 false，调用方应直接退出、不初始化或打开数据根。
func acquireSingleInstanceGuard(identifier, name string) (*singleInstanceGuard, bool) {
	if !mygo.App.RequestSingleInstanceLock() {
		return nil, false
	}
	if os.Getenv("MYGO_GENERATE") != "" {
		return &singleInstanceGuard{}, true
	}
	mutexName := singleInstanceMutexName(identifier, name)
	drop, alreadyExists, err := acquirePlatformSingleInstanceMutex(mutexName)
	if alreadyExists {
		log.Printf("kacha: 检测到当前用户会话已有实例运行（单实例互斥量 %s 已存在），跳过数据根初始化并直接退出", mutexName)
		return nil, false
	}
	if err != nil {
		log.Printf("kacha: 创建单实例互斥量 %s 失败: %v", mutexName, err)
		return &singleInstanceGuard{name: mutexName}, true
	}
	guard := &singleInstanceGuard{name: mutexName, drop: drop}
	mygo.App.OnQuit(func() {
		if err := guard.Release(); err != nil {
			log.Printf("kacha: 退出时释放单实例互斥量 %s 失败: %v", mutexName, err)
		}
	})
	return guard, true
}
