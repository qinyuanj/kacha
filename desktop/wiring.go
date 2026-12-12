package main

import (
	"mime"
	"net/http"
	"os"
	"path/filepath"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/clipboard"
	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
	"github.com/qinyuanj/kacha/desktop/internal/diagnostics"
	"github.com/qinyuanj/kacha/desktop/internal/feedbackauth"
	"github.com/qinyuanj/kacha/desktop/internal/feedbackservice"
	"github.com/qinyuanj/kacha/desktop/internal/gateway"
	"github.com/qinyuanj/kacha/desktop/internal/localservice"
	"github.com/qinyuanj/kacha/desktop/internal/localstore"
	"github.com/qinyuanj/kacha/desktop/internal/packservice"
	"github.com/qinyuanj/kacha/desktop/internal/shellapp"
	"github.com/qinyuanj/kacha/desktop/internal/storage"
	"github.com/qinyuanj/kacha/desktop/internal/updateservice"
	"github.com/qinyuanj/kacha/desktop/internal/usageservice"
	"github.com/qinyuanj/kacha/desktop/internal/videomedia"
)

func bindServices(shell *shellapp.Shell, roots *dataroot.Roots) {
	store := localstore.NewFollowing(roots)
	mygo.BindAs("Shell", shellService{shell: shell})
	feedbackAuth := feedbackauth.New(feedbackauth.Config{RootFunc: roots.Current})
	mygo.BindAs("Feedback", feedbackservice.New(feedbackservice.Config{Auth: feedbackAuth}))
	mygo.BindAs("Local", localservice.New(store))
	mygo.BindAs("Usage", usageservice.New(store))
	mygo.BindAs("Clipboard", clipboard.NewBound(store.ReadFile))
	pack := packservice.NewWithConfig(packservice.Config{Roots: roots, Store: store})
	mygo.BindAs("Pack", pack)
	gw := gateway.NewFollowing(roots)
	mygo.BindAs("Gateway", gw)
	updates := updateservice.New(updateservice.Options{
		Current:  shell.Version(),
		RootFunc: roots.Current,
		Quit:     mygo.App.Quit,
	})
	mygo.BindAs("Update", updates)
	mygo.BindAs("Diagnostics", diagnostics.NewFollowing(shell.Version(), roots, func() []string {
		return collectDiagnosticSecrets(gw, feedbackAuth)
	}))
	storageSvc := storage.NewWithBusy(roots, statePath(), func() string {
		return storageBusyReason(pack, gw)
	})
	mygo.BindAs("Storage", storageSvc)
}

func storageBusyReason(pack *packservice.Service, gw *gateway.Service) string {
	if pack != nil {
		if pack.Snapshot().Running {
			return "正在导入画板包，请等它结束再迁移数据位置"
		}
		if pack.ExportSnapshot().Running {
			return "正在导出画板包，请等它结束再迁移数据位置"
		}
	}
	if gw != nil && gw.Downloading() {
		return "正在下载生成结果，请等它结束再迁移数据位置"
	}
	return ""
}

func collectDiagnosticSecrets(gw *gateway.Service, feedbackAuth *feedbackauth.Service) []string {
	var secrets []string
	if gw != nil {
		if key, err := gw.ReadApiKey(); err == nil && key != "" {
			secrets = append(secrets, key)
		}
	}
	if feedbackAuth != nil {
		if token, err := feedbackAuth.Token(); err == nil && token != "" {
			secrets = append(secrets, token)
		}
	}
	return secrets
}

func statePath() string {
	userData, err := mygo.App.Path(mygo.PathUserData)
	if err != nil {
		return ""
	}
	return dataroot.StatePath(userData)
}

const assetScheme = "kacha"

func init() {
	for ext, mimeType := range videomedia.MIMETypes() {
		_ = mime.AddExtensionType(ext, mimeType)
	}
}

func assetProtocolHandler(roots *dataroot.Roots) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		// WebView2 前端与 kacha://（http://kacha.localhost）跨源，离屏 <video crossOrigin="anonymous">
		// 截取首帧封面并导出 <canvas> 需要明确的 CORS 响应头。
		w.Header().Set("Access-Control-Allow-Origin", "*")
		w.Header().Set("Access-Control-Expose-Headers", "Accept-Ranges, Content-Length, Content-Range, Content-Type")
		if r.Method == http.MethodOptions {
			w.Header().Set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS")
			w.Header().Set("Access-Control-Allow-Headers", "Range")
			w.WriteHeader(http.StatusNoContent)
			return
		}
		mygo.FileServer(os.DirFS(roots.Current())).ServeHTTP(w, r)
	})
}

func registerAssetProtocol(roots *dataroot.Roots) error {
	return mygo.Protocol.Handle(assetScheme, assetProtocolHandler(roots))
}

func defaultRoot(userData string) string { return filepath.Join(userData, "data") }
