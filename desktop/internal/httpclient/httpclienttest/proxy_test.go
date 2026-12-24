package httpclienttest

import (
	"strings"
	"testing"
)

func TestRestoreProxyEnvExactPresenceAndValues(t *testing.T) {
	const fake = "http://127.0.0.1:59999"
	input := []string{
		"PATH=/usr/bin",
		"GOPROXY=https://proxy.example.invalid,direct",
		"HTTP_PROXY=" + fake,
		"http_proxy=" + fake,
		"HTTPS_PROXY=" + fake,
		"https_proxy=" + fake,
		"NO_PROXY=" + fake,
		"no_proxy=" + fake,
		// 非规范大小写变体也不得残留。
		"Http_Proxy=" + fake,
		"hTtPs_PrOxY=" + fake,
		"nO_pRoXy=" + fake,
	}

	cases := []struct {
		name string
		orig map[string]string
		set  map[string]bool
	}{
		{
			name: "all_present_with_distinct_values",
			orig: map[string]string{
				"HTTP_PROXY": "http://upper-http:3128", "http_proxy": "http://lower-http:3128",
				"HTTPS_PROXY": "http://upper-https:3129", "https_proxy": "http://lower-https:3129",
				"NO_PROXY": "10.0.0.0/8", "no_proxy": "localhost",
			},
			set: map[string]bool{
				"HTTP_PROXY": true, "http_proxy": true,
				"HTTPS_PROXY": true, "https_proxy": true,
				"NO_PROXY": true, "no_proxy": true,
			},
		},
		{
			name: "explicitly_empty_values_kept_present",
			orig: map[string]string{
				"HTTP_PROXY": "", "http_proxy": "", "HTTPS_PROXY": "", "https_proxy": "", "NO_PROXY": "", "no_proxy": "",
			},
			set: map[string]bool{
				"HTTP_PROXY": true, "http_proxy": true,
				"HTTPS_PROXY": true, "https_proxy": true,
				"NO_PROXY": true, "no_proxy": true,
			},
		},
		{
			name: "originally_absent_keys_removed_in_all_case_variants",
			orig: map[string]string{},
			set:  map[string]bool{},
		},
		{
			name: "partial_present_and_partial_absent",
			orig: map[string]string{"HTTPS_PROXY": "http://only-https:8080", "NO_PROXY": ""},
			set:  map[string]bool{"HTTPS_PROXY": true, "NO_PROXY": true},
		},
	}

	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got := restoreProxyEnv(input, tc.orig, tc.set)
			gotMap := map[string]string{}
			for _, kv := range got {
				k, v, ok := strings.Cut(kv, "=")
				if !ok {
					t.Fatalf("畸形环境项 %q", kv)
				}
				gotMap[k] = v
			}
			if gotMap["PATH"] != "/usr/bin" || gotMap["GOPROXY"] != "https://proxy.example.invalid,direct" {
				t.Fatalf("非代理环境变量被改动：%v", gotMap)
			}
			for _, kv := range got {
				rawKey := strings.SplitN(kv, "=", 2)[0]
				k := strings.ToUpper(rawKey)
				if k == "HTTP_PROXY" || k == "HTTPS_PROXY" || k == "NO_PROXY" {
					// 只允许规范大小写形式的 key 存在，输入里的混合大小写 key 必须被清除。
					if rawKey != "HTTP_PROXY" && rawKey != "http_proxy" &&
						rawKey != "HTTPS_PROXY" && rawKey != "https_proxy" &&
						rawKey != "NO_PROXY" && rawKey != "no_proxy" {
						t.Fatalf("输入中的非规范大小写代理变量 %q 未被清除", rawKey)
					}
				}
			}
			for _, key := range proxyEnvKeys {
				v, present := gotMap[key]
				if present != tc.set[key] {
					t.Fatalf("键 %s 存在性 = %v，期望 %v (got=%v)", key, present, tc.set[key], got)
				}
				if tc.set[key] && v != tc.orig[key] {
					t.Fatalf("键 %s 值 = %q，期望精确原值 %q", key, v, tc.orig[key])
				}
			}
		})
	}
}
