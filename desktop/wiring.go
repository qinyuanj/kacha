package main

import (
	"mime"
	"net/http"
	"os"
	"path/filepath"

	"github.com/egoist/mygo"
	"github.com/egoist/mygo/protocol"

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

func bindServices(shell *shellapp.Shell, roots *dataroot.Roots, statePath string) {
	_ = bindServicesWithState(shell, roots, func() string { return statePath })
}

func bindServicesWithState(shell *shellapp.Shell, roots *dataroot.Roots, statePath func() string) *updateservice.Service {
	store := localstore.NewFollowing(roots)
	mygo.BindAs("Shell", shellService{shell: shell})
	feedbackAuth := feedbackauth.New(feedbackauth.Config{RootFunc: roots.Current})
	gw := gateway.NewFollowing(roots)
	mygo.BindAs("Feedback", feedbackservice.New(feedbackservice.Config{
		Auth:     feedbackAuth,
		RootFunc: roots.Current,
		Secrets:  func() []string { return collectDiagnosticSecrets(gw, feedbackAuth) },
	}))
	mygo.BindAs("Local", localservice.New(store))
	mygo.BindAs("Usage", usageservice.New(store))
	mygo.BindAs("Clipboard", clipboard.NewBound(store.ReadFile))
	pack := packservice.NewWithConfig(packservice.Config{Roots: roots, Store: store})
	mygo.BindAs("Pack", pack)
	mygo.BindAs("Gateway", gateway.NewBound(gw))
	diag := diagnostics.NewFollowing(shell.Version(), roots, func() []string {
		return collectDiagnosticSecrets(gw, feedbackAuth)
	})
	mygo.BindAs("Diagnostics", diag)
	updateOpts := updateservice.Options{
		Current:       shell.Version(),
		Roots:         roots,
		Log:           diag.Log,
		Relaunch:      func() { mygo.App.Relaunch() },
		DeferRollback: true,
	}
	if os.Getenv("MYGO_GENERATE") != "" {
		// MYGO_GENERATE 仅生成 TS 绑定，绝不触发 MyGo Path(PathUserData) 建目录或消费回滚标记。
		updateOpts.Enabled = func() bool { return false }
		updateOpts.RolledBack = func() string { return "" }
	}
	updates := updateservice.New(updateOpts)
	shell.WithUpdateEnabled(updates.Enabled)
	mygo.BindAs("Update", updates)
	storageSvc := storage.NewWithBusyState(roots, statePath, func() string {
		return storageBusyReason(pack, gw)
	})
	mygo.BindAs("Storage", storageSvc)
	return updates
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
	if gw != nil && gw.IOMoving() {
		return "正在读写来源凭据，请等它结束再迁移数据位置"
	}
	return ""
}

func collectDiagnosticSecrets(gw *gateway.Service, feedbackAuth *feedbackauth.Service) []string {
	var secrets []string
	if gw != nil {
		stored, _ := gw.StoredSecrets()
		secrets = append(secrets, stored...)
	}
	if feedbackAuth != nil {
		secrets = append(secrets, feedbackAuth.StoredSecrets()...)
	}
	return secrets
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
		protocol.FileServer(os.DirFS(roots.Current())).ServeHTTP(w, r)
	})
}

func registerAssetProtocol(roots *dataroot.Roots) error {
	return protocol.Handle(assetScheme, assetProtocolHandler(roots))
}

func defaultRoot(userData string) string { return filepath.Join(userData, "data") }
