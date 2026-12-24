package main

import (
	"fmt"
	"log"
	"sync"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/shellapp"
	"github.com/qinyuanj/kacha/desktop/internal/startupadmission"
	"github.com/qinyuanj/kacha/desktop/internal/updateservice"
)

const devVersion = "dev"

func main() {
	identifier, instanceName := startupadmission.ResolveAppIdentity()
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

	var win *mygo.Window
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

	// 统一生产启动准入：启动门、映像新鲜度、待回滚只读分流、正式单实例/数据根锁与首窗确认边界全部在共享模块中。
	if err := startupadmission.Run(startupadmission.Options{
		Identifier: identifier,
		AppName:    instanceName,
		Roots:      roots,
		OnReady: func(root, resolvedStatePath string) error {
			statePathMu.Lock()
			statePath = resolvedStatePath
			statePathMu.Unlock()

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
			return nil
		},
	}); err != nil {
		// startupadmission.Run 在 backend.Init 提前失败返回错误时仍保持启动门未释放；
		// log.Fatalf 直接 os.Exit(1)，保持门直至进程退出由 OS 与原生监听一并回收。
		log.Fatalf("kacha: %v", err)
	}
}

func version() string {
	if v := mygo.App.Version(); v != "" {
		return v
	}
	return devVersion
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
