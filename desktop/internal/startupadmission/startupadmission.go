// Package startupadmission 提供 Kacha 桌面进程的统一启动准入编排：
// 串行启动门、运行映像新鲜度校验、崩后待回滚态只读分流、正式单实例/数据根互斥与首窗确认边界。
package startupadmission

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io/fs"
	"log"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"time"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/startupgate"
)

const (
	// AppName 与 AppIdentifier 是正式版默认应用名与标识。
	AppName          = "Kacha"
	AppIdentifier    = "app.kacha.desktop"
	DevAppName       = AppName + " Dev"
	DevAppIdentifier = AppIdentifier + ".dev"

	rootLockRetryBudget = 5 * time.Second
	rootLockRetryStep   = 25 * time.Millisecond
)

type rollbackMarkState int

const (
	// markNormal 表示框架不会恢复当前版本（无标记、标记版本不同或标记 started 未置位）。
	markNormal rollbackMarkState = iota
	// markPendingRollback 表示本版标记已写 started，应交框架无正式锁判断（started.lock 由框架在 App.Run 内原子判定）。
	markPendingRollback
	// markUncertain 表示标记读取异常或解析不确定：绝不持正式锁冒险进入回滚判定，交框架无正式锁处理并由 WhenReady 兜底正式准入。
	markUncertain
)

// SingleInstanceMutexName 按既定规则派生当前用户会话命名空间下的 Windows named mutex 名称：
// Local\kacha-single-instance-<sha256(identifier + "\n" + name) 前 16 位十六进制>。
func SingleInstanceMutexName(identifier, name string) string {
	sum := sha256.Sum256([]byte(identifier + "\n" + name))
	return `Local\kacha-single-instance-` + hex.EncodeToString(sum[:8])
}

// SingleInstanceIdentity 根据运行时应用名称推导 (identifier, name) 互斥身份。
func SingleInstanceIdentity(bundledName string) (identifier, name string) {
	if bundledName == DevAppName {
		return DevAppIdentifier, DevAppName
	}
	return AppIdentifier, AppName
}

// ResolveAppIdentity 按当前 App.Name() 确定单实例身份并应用应用名。
func ResolveAppIdentity() (identifier, name string) {
	identifier, name = SingleInstanceIdentity(mygo.App.Name())
	if mygo.App.Name() != name {
		mygo.App.SetName(name)
	}
	return identifier, name
}

// SingleInstanceGuard 持有 MyGo 原生锁之外的同身份 Windows named mutex 句柄；Release 幂等。
type SingleInstanceGuard struct {
	once sync.Once
	drop func() error
}

// Release 幂等释放互斥句柄。
func (g *SingleInstanceGuard) Release() error {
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

func acquireIdentityMutex(mutexName string, acquire func(string) (func() error, bool, error)) (*SingleInstanceGuard, bool, error) {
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
	return &SingleInstanceGuard{drop: drop}, true, nil
}

// AcquireNamedMutex 申请指定名称的 named mutex（不依赖 MyGo 原生锁）。
func AcquireNamedMutex(mutexName string) (*SingleInstanceGuard, bool, error) {
	return acquireIdentityMutex(mutexName, createPlatformNamedMutex)
}

// acquireSingleInstanceGuard 先执行 MyGo 原生单实例锁（常规短路径下保留同身份转发），
// 再追加 Windows named mutex 兜底长 TEMP 路径下原生锁 fail-open。
// nativeStarted 为 true 表示本进程 RequestSingleInstanceLock 已返回 true（原生锁/监听生命周期已在本进程启动），
// 此后再因 named mutex 被拒时必须让启动门随进程退出由 OS 回收，不可在监听仍可能 ACK 时提前放门。
func acquireSingleInstanceGuard(identifier, name string) (guard *SingleInstanceGuard, acquired, nativeStarted bool, err error) {
	nativeStarted = mygo.App.RequestSingleInstanceLock()
	if !nativeStarted {
		return nil, false, false, nil
	}
	mutexName := SingleInstanceMutexName(identifier, name)
	guard, acquired, err = AcquireNamedMutex(mutexName)
	if err != nil {
		log.Printf("kacha: 创建单实例互斥量 %s 失败: %v", mutexName, err)
		return nil, false, true, err
	}
	if !acquired {
		log.Printf("kacha: 检测到当前用户会话已有实例运行（单实例互斥量 %s 已存在），跳过数据根初始化并直接退出", mutexName)
		return nil, false, true, nil
	}
	mygo.App.OnQuit(func() {
		if err := guard.Release(); err != nil {
			log.Printf("kacha: 退出时释放单实例互斥量 %s 失败: %v", mutexName, err)
		}
	})
	return guard, true, true, nil
}

// readRollbackMark 严格按 MyGo v1.0.0-beta.15 installTarget() 与 readPreviousMark() 的只读语义判定标记：
// - 不读取、不探测、更不创建 started.lock（started.lock 由框架在 App.Run 内原子打开与判定）；
// - 解析 strings.Fields 与 from 参数跳位规则与 readPreviousMark 一致；
// - started=false 或版本不匹配 100% 只读；读取异常/空标记归为 markUncertain。
func readRollbackMark(version string, isDev bool) rollbackMarkState {
	if isDev || version == "" {
		return markNormal
	}
	exe, err := os.Executable()
	if err != nil || exe == "" {
		return markUncertain
	}
	if real, err := filepath.EvalSymlinks(exe); err == nil {
		exe = real
	}
	prev := filepath.Join(filepath.Dir(exe), ".mygo-previous")
	b, err := os.ReadFile(filepath.Join(prev, "update"))
	if err != nil {
		if errors.Is(err, fs.ErrNotExist) {
			return markNormal
		}
		return markUncertain
	}
	fields := strings.Fields(string(b))
	if len(fields) == 0 {
		return markUncertain
	}
	v := fields[0]
	started := false
	for i := 1; i < len(fields); i++ {
		switch {
		case fields[i] == "started":
			started = true
		case fields[i] == "from" && i+1 < len(fields):
			i++
		}
	}
	if v != version || !started {
		return markNormal
	}
	return markPendingRollback
}

func resolveUserDataDir(explicit string) (string, error) {
	if explicit != "" {
		return explicit, nil
	}
	appData, err := mygo.App.Path(mygo.PathAppData)
	if err != nil {
		return "", err
	}
	return filepath.Join(appData, mygo.App.Name()), nil
}

// lockStartupDataRootOnce 只解析并持有实际根写锁，尚不 Commit 目录与 shell-state.json：
// 保证在拿到正式锁后的标记复核失败退出时，绝不改写目标目录与状态文件。
func lockStartupDataRootOnce(userDataDir, defaultRoot string) (plan dataroot.Resolution, statePath string, rootGuard *dataroot.RootGuard, err error) {
	statePath = dataroot.StatePath(userDataDir)
	plan, err = dataroot.Plan(statePath, defaultRoot)
	if err != nil {
		return plan, statePath, nil, err
	}
	rootGuard, err = dataroot.AcquireRootGuard(plan.Root)
	if err != nil {
		return plan, statePath, nil, err
	}
	return plan, statePath, rootGuard, nil
}

// lockStartupDataRootRetry 遇 ErrRootOccupied 在限定预算内重试，承接前任 OnQuit 尾段释放根锁的交接。
func lockStartupDataRootRetry(userDataDir, defaultRoot string) (plan dataroot.Resolution, statePath string, rootGuard *dataroot.RootGuard, err error) {
	deadline := time.Now().Add(rootLockRetryBudget)
	for {
		plan, statePath, rootGuard, err = lockStartupDataRootOnce(userDataDir, defaultRoot)
		if err == nil || !errors.Is(err, dataroot.ErrRootOccupied) || !time.Now().Before(deadline) {
			return plan, statePath, rootGuard, err
		}
		time.Sleep(rootLockRetryStep)
	}
}

// Options 配置一次生产启动准入。
type Options struct {
	Identifier  string
	AppName     string
	Roots       *dataroot.Roots // 非 nil 时挂接数据根写锁并在退出时释放
	UserDataDir string          // 可选显式用户数据目录；为空时用只读 %APPDATA%/<App.Name()>（不触发 MkdirAll）
	DefaultRoot string          // 可选默认数据根；为空时用 <UserDataDir>/data
	// OnReady 在 WhenReady 内、正式准入完成（或待回滚兜底准入完成）后调用；
	// 非 Hidden 主窗应在其中用 mygo.NewWindow 同步建窗并触发框架 proveStart，返回后释放启动门。
	OnReady func(root, statePath string) error
}

// Run 执行统一启动准入并进入 mygo.App.Run()。
// MYGO_GENERATE 下短路跳过启动门、映像检查、待回滚检查与一切锁，直接运行 App.Run() 输出绑定。
func Run(opts Options) error {
	if os.Getenv("MYGO_GENERATE") != "" {
		return mygo.App.Run()
	}

	gate, err := startupgate.Acquire(opts.Identifier, opts.AppName)
	if err != nil {
		log.Printf("kacha: 跨进程启动门不可用，拒绝无保护启动: %v", err)
		os.Exit(5)
	}
	// 刻意不在外层 defer gate.Release()：
	// - 正常首窗路径在 WhenReady 中 OnReady 正常返回后显式释放启动门（首窗确认后放门）；
	// - 若 mygo.App.Run() 在 WhenReady 前因 backend.Init 失败提前返回错误，或在 OnReady/后端执行中 panic 展开，
	//   本进程原生 socket 监听仍可能处于打开状态；此时绝不在进程退出前释放启动门，
	//   由调用方 os.Exit 或运行时未恢复 panic 终止进程，让 OS 原子回收启动门与原生监听。

	if current, imgErr := startupgate.RunningImageCurrent(); imgErr != nil {
		gate.Release()
		log.Printf("kacha: 校验运行映像失败，拒绝无保护启动: %v", imgErr)
		os.Exit(5)
	} else if !current {
		gate.Release()
		log.Printf("kacha: 当前运行映像已被替换（回滚或更新），失效进程直接退出")
		os.Exit(0)
	}

	userDataDir, err := resolveUserDataDir(opts.UserDataDir)
	if err != nil {
		gate.Release()
		log.Printf("kacha: 解析用户数据目录失败: %v", err)
		os.Exit(6)
	}
	defaultRoot := opts.DefaultRoot
	if defaultRoot == "" {
		defaultRoot = filepath.Join(userDataDir, "data")
	}

	bindRootGuard := func(root string, rootGuard *dataroot.RootGuard) {
		if opts.Roots != nil {
			opts.Roots.SwitchGuarded(root, rootGuard)
			mygo.App.OnQuit(func() {
				_ = opts.Roots.ReleaseGuard()
			})
		} else {
			mygo.App.OnQuit(func() {
				_ = rootGuard.Release()
			})
		}
	}

	if readRollbackMark(mygo.App.Version(), mygo.IsDev()) == markNormal {
		// 分支 A：普通启动 / 首启标记尚未写 started——在 App.Run() 前完成正式准入并复核标记。
		_, acquired, nativeStarted, guardErr := acquireSingleInstanceGuard(opts.Identifier, opts.AppName)
		if guardErr != nil {
			if !nativeStarted {
				gate.Release()
			}
			log.Printf("kacha: 单实例互斥保护不可用，拒绝无保护启动: %v", guardErr)
			os.Exit(5)
		}
		if !acquired {
			// 原生监听已在本进程开启（RequestSingleInstanceLock 返回 true 后被 named mutex 拒）时：
			// 必须持启动门直至 os.Exit 由 OS 回收全部句柄，绝不在监听仍开启时先放门。
			if !nativeStarted {
				gate.Release()
			}
			os.Exit(0)
		}

		plan, statePath, rootGuard, rootErr := lockStartupDataRootRetry(userDataDir, defaultRoot)
		if rootErr != nil {
			// 保持启动门与原生监听直至进程退出由 OS 统一释放，避免放门与退出间隙误 ACK 后继进程。
			log.Printf("kacha: 数据根不可用或已被其他实例占用，拒绝并发写入: %v", rootErr)
			os.Exit(6)
		}

		// 拿齐正式锁后、写入 shell-state.json 与进入 App.Run 前复核标记：
		// 若等待正式锁期间标记已变为 started 或读取异常，立即退出而不进入 App.Run，由后续启动在无正式锁状态恢复。
		if current, imgErr := startupgate.RunningImageCurrent(); imgErr != nil {
			log.Printf("kacha: 获取正式锁后复核运行映像失败，拒绝无保护启动: %v", imgErr)
			os.Exit(5)
		} else if !current {
			log.Printf("kacha: 获取正式锁期间运行映像已被替换，失效进程直接退出")
			os.Exit(0)
		}
		if state := readRollbackMark(mygo.App.Version(), mygo.IsDev()); state != markNormal {
			log.Printf("kacha: 获取正式锁期间回滚标记已变化（state=%d），当前实例不进入 App.Run，交由后续启动处理", state)
			os.Exit(0)
		}

		if commitErr := plan.Commit(); commitErr != nil {
			log.Printf("kacha: 持久化数据根状态失败: %v", commitErr)
			os.Exit(6)
		}
		bindRootGuard(plan.Root, rootGuard)

		mygo.App.WhenReady(func() {
			if opts.OnReady != nil {
				if err := opts.OnReady(plan.Root, statePath); err != nil {
					log.Printf("kacha: 启动就绪处理失败: %v", err)
					os.Exit(7)
				}
			}
			// 仅在 OnReady 正常完成（未 error、未 panic）后放门；panic 展开不会执行到此处。
			gate.Release()
		})
		return mygo.App.Run()
	}

	// 分支 B：本版 started 已置位（或标记读取异常/不确定）——不探测 started.lock、不持有正式锁交给框架。
	// 仅做非持有式互斥体占用探测，避免历史旧版或重试冲突与占用者相撞。
	instanceMutex := SingleInstanceMutexName(opts.Identifier, opts.AppName)
	if occupied, probeErr := probeNamedMutexOccupied(instanceMutex); probeErr != nil {
		gate.Release()
		log.Printf("kacha: 待回滚恢复前探测同身份实例互斥量 %s 失败，拒绝并发恢复: %v", instanceMutex, probeErr)
		os.Exit(5)
	} else if occupied {
		gate.Release()
		log.Printf("kacha: 待回滚恢复前探测到同身份实例互斥量 %s 已被占用，拒绝并发恢复", instanceMutex)
		os.Exit(0)
	}
	plan, planErr := dataroot.Plan(dataroot.StatePath(userDataDir), defaultRoot)
	if planErr != nil {
		gate.Release()
		log.Printf("kacha: 待回滚恢复前解析数据根失败: %v", planErr)
		os.Exit(6)
	}
	rootMutex, mutexNameErr := dataroot.RootMutexName(plan.Root)
	if mutexNameErr != nil {
		gate.Release()
		log.Printf("kacha: 待回滚恢复前解析数据根互斥量标识失败: %v", mutexNameErr)
		os.Exit(6)
	}
	if occupied, probeErr := probeNamedMutexOccupied(rootMutex); probeErr != nil {
		gate.Release()
		log.Printf("kacha: 待回滚恢复前探测目标数据根互斥量 %s 失败: %v", rootMutex, probeErr)
		os.Exit(5)
	} else if occupied {
		gate.Release()
		log.Printf("kacha: 待回滚恢复前探测到目标数据根互斥量 %s 已被占用，拒绝并发恢复", rootMutex)
		os.Exit(6)
	}

	// 不调用 RequestSingleInstanceLock、不持有两把正式 named mutex，仅持启动门进入 App.Run() 让框架自行原子判定与恢复。
	// 若框架未在 judgeUpdatedStart 中恢复退出而落入 WhenReady，补执行完整正式准入（fail-closed）后建首窗再放门。
	mygo.App.WhenReady(func() {
		if current, imgErr := startupgate.RunningImageCurrent(); imgErr != nil || !current {
			gate.Release()
			if imgErr != nil {
				log.Printf("kacha: 待回滚兜底校验运行映像失败: %v", imgErr)
				os.Exit(5)
			}
			os.Exit(0)
		}
		_, acquired, nativeStarted, guardErr := acquireSingleInstanceGuard(opts.Identifier, opts.AppName)
		if guardErr != nil {
			if !nativeStarted {
				gate.Release()
			}
			log.Printf("kacha: 待回滚兜底单实例互斥保护不可用: %v", guardErr)
			os.Exit(5)
		}
		if !acquired {
			if !nativeStarted {
				gate.Release()
			}
			os.Exit(0)
		}
		fbPlan, fbStatePath, fbRootGuard, fbErr := lockStartupDataRootRetry(userDataDir, defaultRoot)
		if fbErr != nil {
			// 与分支 A 一致：原生监听已开启时持门至进程退出，由 OS 一次性释放全部锁。
			log.Printf("kacha: 待回滚兜底数据根获取失败，拒绝并发写入: %v", fbErr)
			os.Exit(6)
		}
		if commitErr := fbPlan.Commit(); commitErr != nil {
			log.Printf("kacha: 待回滚兜底持久化数据根失败: %v", commitErr)
			os.Exit(6)
		}
		bindRootGuard(fbPlan.Root, fbRootGuard)
		if opts.OnReady != nil {
			if err := opts.OnReady(fbPlan.Root, fbStatePath); err != nil {
				log.Printf("kacha: 待回滚兜底启动就绪处理失败: %v", err)
				os.Exit(7)
			}
		}
		// 仅在兜底 OnReady 正常完成后放门；panic 展开不会执行到此处。
		gate.Release()
	})

	return mygo.App.Run()
}
