package main

import (
	"errors"
	"fmt"
	"log"
	"os"
	"path/filepath"
	"sync"
	"time"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/shellapp"
	"github.com/qinyuanj/kacha/desktop/internal/startupgate"
	"github.com/qinyuanj/kacha/desktop/internal/updateservice"
)

const devVersion = "dev"

func main() {
	identifier, instanceName := resolveAppIdentity()

	// App.Run 之前只注册协议与服务绑定并获取同身份跨进程启动门，不拿任何单实例锁/数据根锁、不写盘：
	// 启动门串行化「MyGo judgeUpdatedStart() → 取得实例锁与数据根锁（或拒绝退出）」，
	// 防止 A 持有 started.lock 而 B 先拿实例锁导致顺序倒置；恢复子进程在 A 退出后无锁冲突继续。
	// MYGO_GENERATE 下启动门为无操作，仍完整输出全部绑定且不触碰 APPDATA。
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
	gate, err := startupgate.Acquire(identifier, instanceName)
	if err != nil {
		log.Fatalf("kacha: 跨进程启动门不可用，拒绝无保护启动: %v", err)
	}
	if current, imgErr := startupgate.RunningImageCurrent(); imgErr != nil {
		gate.Release()
		log.Fatalf("kacha: 校验运行映像失败，拒绝无保护启动: %v", imgErr)
	} else if !current {
		// 等待启动门期间磁盘可执行文件已被回滚或更新替换：当前进程映像已失效，
		// 立即释放启动门并退出，不进入 App.Run()、不触碰单实例锁、数据根或回滚状态。
		gate.Release()
		os.Exit(0)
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
		gate.Release()
		_ = roots.ReleaseGuard()
		_ = instanceGuard.Release()
	}()

	mygo.App.WhenReady(func() {
		defer gate.Release() // 幂等兜底：任何提前返回或异常路径都不遗留启动门

		if current, imgErr := startupgate.RunningImageCurrent(); imgErr != nil {
			gate.Release()
			log.Printf("kacha: 校验运行映像失败，拒绝无保护启动: %v", imgErr)
			os.Exit(5)
		} else if !current {
			gate.Release()
			mygo.App.Exit(0)
			return
		}

		guard, acquired, guardErr := acquireSingleInstanceGuard(identifier, instanceName)
		if guardErr != nil {
			gate.Release()
			log.Printf("kacha: 单实例互斥保护不可用，拒绝无保护启动: %v", guardErr)
			os.Exit(5)
		}
		if !acquired {
			// 被拒启动必须使用不触发 quit hook 的公开退出方式：
			// 调用 App.Quit() 会触发框架 watchFirstStart 注册的 OnQuit(proveStart)，
			// 若本进程在 judgeUpdatedStart 中持有 firstStart，就会在没有首窗展示时误删回滚副本。
			// 先显式释放启动门让后续启动继续，再经 App.Exit(0)（文档保证不发出退出事件）退出。
			gate.Release()
			mygo.App.Exit(0)
			return
		}
		instanceGuard = guard

		// 前任进程在 OnQuit 中先释放 named mutex 再释放数据根写锁时，给短暂退出收尾留出有限等待；
		// 超时仍被占用则明确非零退出（不触发 OnQuit/proveStart），保持同根 fail-closed。
		root, resolvedStatePath, rootGuard, rootErr := acquireStartupDataRoot()
		for deadline := time.Now().Add(5 * time.Second); rootErr != nil && errors.Is(rootErr, dataroot.ErrRootOccupied) && time.Now().Before(deadline); {
			time.Sleep(25 * time.Millisecond)
			root, resolvedStatePath, rootGuard, rootErr = acquireStartupDataRoot()
		}
		if rootErr != nil {
			_ = instanceGuard.Release()
			gate.Release()
			log.Printf("kacha: 数据根不可用或已被其他实例占用，拒绝并发写入: %v", rootErr)
			os.Exit(6)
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

		// 非 Hidden 主窗在 NewWindow 返回前已在主线程同步完成 Show -> 框架 proveStart/confirmUpdate
		// （关闭 started.lock 并原子移走 .mygo-previous）；此时实例锁、根写锁、首窗确认与 win 均已就绪，
		// 再释放启动门，避免另一同身份进程在关闭 started.lock 与移走旧版副本之间提前触发回滚。
		gate.Release()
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
