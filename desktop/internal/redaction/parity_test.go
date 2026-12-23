package redaction_test

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/redaction"
)

// samples 是 TS（ts 字段）与 Go（go 字段）精确输出映射的唯一 owner；
// repass_samples 只由 Go 端测二次兜底（go 字段），TS 端测自身幂等不变量。
type redactionSample struct {
	Name string `json:"name"`
	Text string `json:"text"`
	Go   string `json:"go"`
}

type redactionRepassSample struct {
	Name       string `json:"name"`
	TSRedacted string `json:"ts_redacted"`
	Go         string `json:"go"`
}

type redactionFixture struct {
	Samples       []redactionSample       `json:"samples"`
	RepassSamples []redactionRepassSample `json:"repass_samples"`
}

func loadRedactionFixture(t *testing.T) redactionFixture {
	t.Helper()
	path := filepath.Join("..", "..", "..", "contracts", "redaction-samples.json")
	data, err := os.ReadFile(path)
	if err != nil {
		t.Fatalf("读夹具失败: %v", err)
	}
	var fixture redactionFixture
	if err := json.Unmarshal(data, &fixture); err != nil {
		t.Fatalf("解析脱敏夹具失败: %v", err)
	}
	if len(fixture.Samples) == 0 || len(fixture.RepassSamples) == 0 {
		t.Fatal("脱敏夹具 samples 或 repass_samples 为空")
	}
	return fixture
}

// 同一批样本：Go 精确输出等于夹具 go 字段；同时夹具必须含干净对照与改写样本，防恒真。
func TestRedactionMatchesClientFixture(t *testing.T) {
	fixture := loadRedactionFixture(t)
	clean, changed := 0, 0
	for _, sample := range fixture.Samples {
		if sample.Go == sample.Text {
			clean++
		} else {
			changed++
		}
		t.Run(sample.Name, func(t *testing.T) {
			if got := redaction.Redact(sample.Text); got != sample.Go {
				t.Fatalf("Redact(%q) = %q, want %q", sample.Text, got, sample.Go)
			}
		})
	}
	if clean == 0 || changed == 0 {
		t.Fatalf("夹具必须同时包含干净对照与脱敏样本：clean=%d changed=%d", clean, changed)
	}
}

// 前端已脱敏输出经 Go redaction.Redact 二次兜底：URL 与 <已隐藏> 标记逐字保留，
// 且串联输入尾部的真实明文秘密仍被 Go 隐藏（撤掉 Redact 或 URL 边界守卫都会失败）。
func TestRedactionSecondPassOnClientOutput(t *testing.T) {
	for _, sample := range loadRedactionFixture(t).RepassSamples {
		t.Run(sample.Name, func(t *testing.T) {
			input := sample.TSRedacted + " 残余 token=GoSecondPassSecret99"
			want := sample.Go + " 残余 token=[REDACTED]"
			if got := redaction.Redact(input); got != want {
				t.Fatalf("二次脱敏输出 = %q, want %q", got, want)
			}
		})
	}
}
