package gateway

import (
	"reflect"
	"sort"
	"testing"
)

// TestGatewayBoundSurfaceIsExplicitAllowlist 在真实页面绑定上守「绝不暴露明文密钥能力」：
// gateway.Bound 只允许已审阅的来源状态/事务/带来源请求方法；新增导出方法必须先显式加入白名单。
// 具体的 RPC 明文禁令不放在前端 Proxy 的 "in" 断言里（Proxy 无 has trap 时恒为 false）。
func TestGatewayBoundSurfaceIsExplicitAllowlist(t *testing.T) {
	allowed := map[string]bool{
		"HasApiKey":                true,
		"SourceCredentialRevision": true,
		"WriteApiKeyForSource":     true,
		"DeleteApiKeyForSource":    true,
		"ApplySourceSettings":      true,
		"RequestForSource":         true,
		"RequestForFrozenSource":   true,
		"Request":                  true,
		"DownloadToFile":           true,
		"CancelDownload":           true,
	}

	boundType := reflect.TypeOf((*Bound)(nil))
	got := make(map[string]bool, boundType.NumMethod())
	for i := 0; i < boundType.NumMethod(); i++ {
		got[boundType.Method(i).Name] = true
	}

	for _, name := range []string{"ReadApiKey", "StoredSecrets"} {
		if got[name] {
			t.Errorf("gateway.Bound 不得导出明文凭据能力 %s", name)
		}
	}
	for name := range allowed {
		if !got[name] {
			t.Errorf("gateway.Bound 缺少预期导出方法 %s；当前导出方法：%v", name, sortedMethodNames(got))
		}
	}
	for name := range got {
		if !allowed[name] {
			t.Errorf("gateway.Bound 新增了未经白名单审阅的导出方法 %s；当前导出方法：%v", name, sortedMethodNames(got))
		}
	}
}

func sortedMethodNames(methods map[string]bool) []string {
	names := make([]string, 0, len(methods))
	for name := range methods {
		names = append(names, name)
	}
	sort.Strings(names)
	return names
}
