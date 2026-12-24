package main

import (
	"crypto/sha256"
	"encoding/hex"
	"fmt"
	"log"
	"os"
	"sync"

	"github.com/egoist/mygo"
)

const (
	appName          = "Kacha"
	appIdentifier    = "app.kacha.desktop"
	devAppName       = appName + " Dev"
	devAppIdentifier = appIdentifier + ".dev"
)

// singleInstanceMutexName 按既定规则派生当前用户会话命名空间下的 Windows named mutex 名称：
// Local\kacha-single-instance-<sha256(identifier + "\n" + appName) 前 16 位十六进制>。
func singleInstanceMutexName(identifier, name string) string {
	sum := sha256.Sum256([]byte(identifier + "\n" + name))
	return "Local\\kacha-single-instance-" + hex.EncodeToString(sum[:8])
}

// singleInstanceIdentity 根据运行时应用名称推导 (identifier, name) 互斥身份：
// MyGo devConfig 为 mygo dev 注入 "<name> Dev" 与 "<identifier>.dev"（packageName/packageIdentifier），
// 使 App.Name() 为 "Kacha Dev"，且 PathUserData = UserConfigDir/App.Name() 落到独立开发目录；
// mygo build（含 -debug）注入正式名称 "Kacha"。开发版保留 "Kacha Dev"，互斥身份同步使用 dev 名称与标识。
func singleInstanceIdentity(bundledName string) (identifier, name string) {
	if bundledName == devAppName {
		return devAppIdentifier, devAppName
	}
	return appIdentifier, appName
}

// resolveAppIdentity 按当前 App.Name() 确定单实例身份并应用应用名：
// 正式版（含 mygo build -debug）固定为 Kacha（保持既有 PathUserData 与 mutex 哈希），
// mygo dev 的 "Kacha Dev" 保持不变，绝不 SetName 回 Kacha，从而保留开发版独立数据目录。
func resolveAppIdentity() (identifier, name string) {
	identifier, name = singleInstanceIdentity(mygo.App.Name())
	if mygo.App.Name() != name {
		mygo.App.SetName(name)
	}
	return identifier, name
}

type singleInstanceGuard struct {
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

// acquireSingleInstanceGuard 先执行 MyGo 原生单实例锁（常规路径下保留同身份转发与窗口激活），
// 取得后再追加当前用户会话级 Windows named mutex，兜底长 TEMP 路径下的原生 fail-open。
// 返回三元组 (guard, acquired, err)：
//   - 命中已存在实例（原生已转发或身份 mutex 已存在）：(nil, false, nil)，调用方直接退出、不打开数据根；
//   - 平台 mutex 未知错误或缺少有效句柄：(nil, false, err)，调用方必须明确失败退出，绝不无保护继续。
func acquireSingleInstanceGuard(identifier, name string) (*singleInstanceGuard, bool, error) {
	if !mygo.App.RequestSingleInstanceLock() {
		return nil, false, nil
	}
	if os.Getenv("MYGO_GENERATE") != "" {
		return &singleInstanceGuard{}, true, nil
	}
	mutexName := singleInstanceMutexName(identifier, name)
	guard, acquired, err := acquireIdentityMutex(mutexName, acquirePlatformSingleInstanceMutex)
	if err != nil {
		log.Printf("kacha: 创建单实例互斥量 %s 失败: %v", mutexName, err)
		return nil, false, err
	}
	if !acquired {
		log.Printf("kacha: 检测到当前用户会话已有实例运行（单实例互斥量 %s 已存在），跳过数据根初始化并直接退出", mutexName)
		return nil, false, nil
	}
	mygo.App.OnQuit(func() {
		if err := guard.Release(); err != nil {
			log.Printf("kacha: 退出时释放单实例互斥量 %s 失败: %v", mutexName, err)
		}
	})
	return guard, true, nil
}

func acquireIdentityMutex(mutexName string, acquire func(string) (func() error, bool, error)) (*singleInstanceGuard, bool, error) {
	drop, alreadyExists, err := acquire(mutexName)
	if err != nil {
		return nil, false, fmt.Errorf("互斥量 %s 申请失败: %w", mutexName, err)
	}
	if alreadyExists {
		return nil, false, nil
	}
	if drop == nil {
		return nil, false, fmt.Errorf("互斥量 %s 未返回有效释放句柄", mutexName)
	}
	return &singleInstanceGuard{drop: drop}, true, nil
}
