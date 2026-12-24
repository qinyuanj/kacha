package main

import (
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/shellapp"
	"github.com/qinyuanj/kacha/desktop/internal/updateservice"
)

const devVersion = "dev"

func main() {
	identifier, instanceName := resolveAppIdentity()

	// App.Run 之前只注册协议与服务绑定，不拿任何单实例锁/数据根锁、不写盘：
	// 这样 MyGo judgeUpdatedStart() 在更新首启崩溃后能无锁冲突恢复上一版本、启动旧版进程并立即退出，
	// 同时 MYGO_GENERATE 仍完整输出全部绑定且不触碰 APPDATA。
	roots := dataroot.NewRoots("")
	var (
		statePathMu sync.RWMutex
		statePath   string
	)
	getStatePath := func() string {
		statePathMu.RLock()
		defer statePathMu.RUnlock()
		return statePath
	}
	updates, err := bindDesktopServicesDynamic(roots, getStatePath)
	if err != nil {
		log.Fatalf("kacha: 初始化桌面协议与服务失败: %v", err)
	}

	var (
		win           *mygo.Window
		instanceGuard *singleInstanceGuard
	)
	mygo.App.OnSecondInstance(func([]string, string) {
		if win == nil {
			return
		}
		if win.IsMinimized() {
			win.Restore()
		}
		win.Show()
		win.Focus()
	})

	defer func() {
		_ = roots.ReleaseGuard()
		_ = instanceGuard.Release()
	}()

	mygo.App.WhenReady(func() {
		guard, acquired, guardErr := acquireSingleInstanceGuard(identifier, instanceName)
		if guardErr != nil {
			log.Fatalf("kacha: 单实例互斥保护不可用，拒绝无保护启动: %v", guardErr)
		}
		if !acquired {
			// 二次实例未取得锁且非新版本首启（started.lock 已被持有或已确认），安全退出不碰数据根与首窗。
			mygo.App.Quit()
			return
		}
		instanceGuard = guard

		root, resolvedStatePath, rootGuard, rootErr := acquireStartupDataRoot()
		if rootErr != nil {
			_ = instanceGuard.Release()
			log.Fatalf("kacha: 数据根不可用或已被其他实例占用，拒绝并发写入: %v", rootErr)
		}
		statePathMu.Lock()
		statePath = resolvedStatePath
		statePathMu.Unlock()
		roots.SwitchGuarded(root, rootGuard)
		mygo.App.OnQuit(func() {
			_ = roots.ReleaseGuard()
		})

		mygo.Theme.SetSource(startupTheme(root))
		updateservice.ObserveRolledBack(updates)

		win = mygo.NewWindow(mygo.WindowOptions{
			URL:             "/",
			Title:           "Kacha",
			Width:           1440,
			Height:          900,
			MinWidth:        960,
			MinHeight:       640,
			StateKey:        "main",
			BackgroundColor: windowBackgroundColor,
		})
	})

	if err := mygo.App.Run(); err != nil {
		log.Fatalf("kacha: %v", err)
	}
}

func version() string {
	if v := mygo.App.Version(); v != "" {
		return v
	}
	return devVersion
}

// userDataDir 只读推导当前身份的用户数据目录（不触发 MyGo Path(PathUserData) 的 MkdirAll）。
func userDataDir() (string, error) {
	appData, err := mygo.App.Path(mygo.PathAppData)
	if err != nil {
		return "", err
	}
	return filepath.Join(appData, mygo.App.Name()), nil
}

// acquireStartupDataRoot 按「只读解析候选 → 持有实际根写锁 → 创建目录并持久化 shell-state.json」启动；
// 与打包身份无关，同一实际根只允许一个进程持有写锁，失败时不建目录、不改状态、不静默改道。
func acquireStartupDataRoot() (root, statePath string, rootGuard *dataroot.RootGuard, err error) {
	// MYGO_GENERATE（mygo dev 启动前/热重载停旧实例前、mygo build、mygo generate）只写 TS 绑定：
	// MyGo App.Run 见此变量只执行 writeClient 即返回，不启动事件循环。
	// 跳过实际根互斥锁，且绝不触碰 APPDATA/数据根/shell-state.json。
	if os.Getenv("MYGO_GENERATE") != "" {
		return "", "", &dataroot.RootGuard{}, nil
	}
	userData, err := userDataDir()
	if err != nil {
		return "", "", nil, err
	}
	statePath = dataroot.StatePath(userData)
	plan, err := dataroot.Plan(statePath, defaultRoot(userData))
	if err != nil {
		return "", "", nil, err
	}
	rootGuard, err = dataroot.AcquireRootGuard(plan.Root)
	if err != nil {
		return "", "", nil, err
	}
	if err := plan.Commit(); err != nil {
		_ = rootGuard.Release()
		return "", "", nil, err
	}
	return plan.Root, statePath, rootGuard, nil
}

// bindDesktopServices 注册媒体协议并绑定全部壳服务（正常启动与 MYGO_GENERATE 绑定生成共用同一路径）。
// 生成模式传入空 root/statePath，不读取 CWD 主题设置，也不触发 MyGo Path(PathUserData) 建目录。
func bindDesktopServices(_ string, statePath string, roots *dataroot.Roots) error {
	_, err := bindDesktopServicesDynamic(roots, func() string { return statePath })
	return err
}

func bindDesktopServicesDynamic(roots *dataroot.Roots, statePath func() string) (*updateservice.Service, error) {
	if err := registerAssetProtocol(roots); err != nil {
		return nil, fmt.Errorf("注册本机文件协议失败: %w", err)
	}
	shell := shellapp.NewFollowing(version(), roots)
	updates := bindServicesWithState(shell, roots, statePath)
	return updates, nil
}
