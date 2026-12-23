package main

import (
	"log"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/shellapp"
	"github.com/qinyuanj/kacha/desktop/internal/updateservice"
)

const devVersion = "dev"

func main() {
	identifier, instanceName := singleInstanceIdentity(mygo.App.Name())
	mygo.App.SetName(appName)

	instanceGuard, acquired := acquireSingleInstanceGuard(identifier, instanceName)
	if !acquired {
		return
	}
	defer func() {
		_ = instanceGuard.Release()
	}()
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

	root, err := userDataRoot()
	if err != nil {
		log.Fatalf("kacha: 数据根不可用: %v", err)
	}
	roots := dataroot.NewRoots(root)
	if err := registerAssetProtocol(roots); err != nil {
		log.Fatalf("kacha: 注册本机文件协议失败: %v", err)
	}
	shell := shellapp.NewFollowing(version(), roots).WithPublisherKey(updateservice.PublisherKey() != "")

	mygo.Theme.SetSource(startupTheme(root))

	bindServices(shell, roots)

	mygo.App.WhenReady(func() {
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

func userDataRoot() (string, error) {
	userData, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		return "", err
	}
	return dataroot.Resolve(dataroot.StatePath(userData), defaultRoot(userData))
}
