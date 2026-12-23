package redaction_test

import (
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/redaction"
)

// Redact 的字符串映射唯一 owner 是 contracts/redaction-samples.json（由 parity_test.go 精确比对）。
// 这里只锁 redaction 包导出给外部调用方（如 gateway/download.go）直接使用的正则替换契约，
// 不与共享夹具重复输入或重复 Redact 映射。
func TestExportedPatternsKeepCallerReplacementContract(t *testing.T) {
	if got := redaction.CredentialAssignment.ReplaceAllString("api_key=gw-consumer-val", "$1="+redaction.Marker); got != "api_key="+redaction.Marker {
		t.Fatalf("CredentialAssignment $1 应为参数名：%q", got)
	}
	if got := redaction.BearerToken.ReplaceAllString("Bearer consumer-bearer-val", "${1}"+redaction.Marker); got != "Bearer "+redaction.Marker {
		t.Fatalf("BearerToken ${1} 应保留 Bearer 前缀：%q", got)
	}
	if got := redaction.StandaloneKey.ReplaceAllString("AKIAIOSFODNN7EXAMPLE", redaction.Marker); got != redaction.Marker {
		t.Fatalf("StandaloneKey 应整体替换独立密钥：%q", got)
	}
}
