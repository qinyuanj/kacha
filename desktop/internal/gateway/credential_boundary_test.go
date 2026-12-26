package gateway

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
)

func testUnicodeEscapeASCII(s string) string {
	var b strings.Builder
	for _, r := range s {
		if r < 0x80 {
			fmt.Fprintf(&b, `\u%04x`, r)
		} else {
			b.WriteRune(r)
		}
	}
	return b.String()
}

func testJSONInner(t *testing.T, s string) string {
	t.Helper()
	data, err := json.Marshal(s)
	if err != nil {
		t.Fatal(err)
	}
	return string(data[1 : len(data)-1])
}

func testLowerPercentHex(s string) string {
	b := []byte(s)
	for i := 0; i+2 < len(b); i++ {
		if b[i] != '%' {
			continue
		}
		for j := i + 1; j <= i+2; j++ {
			if b[j] >= 'A' && b[j] <= 'F' {
				b[j] += 'a' - 'A'
			}
		}
		i += 2
	}
	return string(b)
}

func TestStructuredAndTextResponsesRedactEncodedSecrets(t *testing.T) {
	const key = "sk-json\"slash\\key+enc/="
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tok := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		jsonInner := testJSONInner(t, tok)
		unicodeEscaped := testUnicodeEscapeASCII(tok)
		queryEscaped := url.QueryEscape(tok)
		pathEscaped := url.PathEscape(tok)
		lowerQuery := testLowerPercentHex(queryEscaped)
		switch r.URL.Path {
		case "/v1/models":
			w.Header().Set("Content-Type", "application/json")
			body := `{"raw":` + string(mustJSON(t, tok)) +
				`,"unicode":"` + unicodeEscaped + `"` +
				`,"json":"` + jsonInner + `"` +
				`,"query":"` + queryEscaped + `"` +
				`,"path":"` + pathEscaped + `"` +
				`,"lower":"` + lowerQuery + `"` +
				`,"` + jsonInner + `":"keyed"` +
				`,"keep":"https://cdn.example.test/out.png?Signature=KEEP_SIG&token=KEEP_Q"}`
			_, _ = io.WriteString(w, body)
		case "/v1/models/plainjson":
			// Structured data even when a gateway labels it text/plain.
			w.Header().Set("Content-Type", "text/plain")
			_, _ = io.WriteString(w, `{"echo":"`+unicodeEscaped+`","keep":"KEEP_PLAIN_JSON"}`)
		case "/v1/models/text":
			w.Header().Set("Content-Type", "text/plain; charset=utf-8")
			_, _ = io.WriteString(w, "prefix raw="+tok+" query="+queryEscaped+" path="+pathEscaped+" lower="+lowerQuery+" tail=KEEP_TEXT")
		}
	}))
	defer srv.Close()

	root := t.TempDir()
	writeTestModelSources(t, root, testModelSource{Prefix: "lzxsvn", BaseURL: srv.URL, Protocol: "openai-compatible"})
	svc := NewFollowing(dataroot.NewRoots(root))
	if err := svc.WriteApiKeyForSource("lzxsvn", key); err != nil {
		t.Fatal(err)
	}

	// 1. Decoded JSON data boundary: raw, JSON-escaped, unicode-escaped, URL-encoded
	// values and object keys are all redacted; benign signed URLs are preserved.
	resp, err := svc.RequestForSource(srv.URL+"/v1/models", http.MethodGet, nil, "", "lzxsvn", "")
	if err != nil || resp.Status != http.StatusOK {
		t.Fatalf("JSON response = %+v, %v", resp, err)
	}
	var parsed map[string]any
	if err := json.Unmarshal([]byte(resp.Body), &parsed); err != nil {
		t.Fatalf("redacted JSON is not valid JSON: %v body=%q", err, resp.Body)
	}
	for _, field := range []string{"raw", "unicode", "json", "query", "path", "lower"} {
		if parsed[field] != "[REDACTED]" {
			t.Fatalf("JSON field %s = %v, want [REDACTED]; body=%q", field, parsed[field], resp.Body)
		}
	}
	if _, leakedKey := parsed[key]; leakedKey {
		t.Fatalf("JSON object key leaked credential: %q", resp.Body)
	}
	if _, ok := parsed["[REDACTED]"]; !ok {
		t.Fatalf("redacted JSON object key missing: %q", resp.Body)
	}
	if parsed["keep"] != "https://cdn.example.test/out.png?Signature=KEEP_SIG&token=KEEP_Q" {
		t.Fatalf("benign signed URL altered: %v", parsed["keep"])
	}
	for _, form := range []string{
		key,
		testJSONInner(t, key),
		testUnicodeEscapeASCII(key),
		url.QueryEscape(key),
		url.PathEscape(key),
		testLowerPercentHex(url.QueryEscape(key)),
	} {
		if strings.Contains(resp.Body, form) {
			t.Fatalf("JSON response leaked encoded key form %q: %q", form, resp.Body)
		}
	}

	// 2. Structured body with text/plain content type still redacts at decoded boundary.
	resp, err = svc.RequestForSource(srv.URL+"/v1/models/plainjson", http.MethodGet, nil, "", "lzxsvn", "")
	if err != nil || resp.Status != http.StatusOK {
		t.Fatalf("plain-labeled JSON = %+v, %v", resp, err)
	}
	if strings.Contains(resp.Body, testUnicodeEscapeASCII(key)) || !strings.Contains(resp.Body, "KEEP_PLAIN_JSON") {
		t.Fatalf("plain-labeled JSON redaction failed: %q", resp.Body)
	}

	// 3. Non-JSON text: exact raw + URL-encoded (upper and lower hex) redaction.
	resp, err = svc.RequestForSource(srv.URL+"/v1/models/text", http.MethodGet, nil, "", "lzxsvn", "")
	if err != nil || resp.Status != http.StatusOK {
		t.Fatalf("text response = %+v, %v", resp, err)
	}
	if !strings.Contains(resp.Body, "tail=KEEP_TEXT") || !strings.Contains(resp.Body, "[REDACTED]") {
		t.Fatalf("text response lost benign tail or marker: %q", resp.Body)
	}
	for _, form := range []string{
		key,
		url.QueryEscape(key),
		url.PathEscape(key),
		testLowerPercentHex(url.QueryEscape(key)),
		testLowerPercentHex(url.PathEscape(key)),
	} {
		if strings.Contains(resp.Body, form) {
			t.Fatalf("text response leaked encoded key form %q: %q", form, resp.Body)
		}
	}
}

func mustJSON(t *testing.T, value any) []byte {
	t.Helper()
	data, err := json.Marshal(value)
	if err != nil {
		t.Fatal(err)
	}
	return data
}

func TestNonTextResponsesBlockRawAndRawBase64Leaks(t *testing.T) {
	const key = "binary-key+with/slash=="
	cleanPNG := []byte{0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01}
	raw := []byte(key)
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		tok := strings.TrimPrefix(r.Header.Get("Authorization"), "Bearer ")
		w.Header().Set("Content-Type", "application/octet-stream")
		switch r.URL.Path {
		case "/v1/bin/leak-raw":
			_, _ = w.Write(append(append([]byte(nil), cleanPNG...), []byte(tok)...))
		case "/v1/bin/leak-std":
			_, _ = w.Write(append(append([]byte(nil), cleanPNG...), []byte(base64.StdEncoding.EncodeToString([]byte(tok)))...))
		case "/v1/bin/leak-rawstd":
			_, _ = w.Write(append(append([]byte(nil), cleanPNG...), []byte(base64.RawStdEncoding.EncodeToString([]byte(tok)))...))
		case "/v1/bin/clean":
			_, _ = w.Write(cleanPNG)
		}
	}))
	defer srv.Close()

	root := t.TempDir()
	writeTestModelSources(t, root, testModelSource{Prefix: "lzxsvn", BaseURL: srv.URL, Protocol: "openai-compatible"})
	svc := NewFollowing(dataroot.NewRoots(root))
	if err := svc.WriteApiKeyForSource("lzxsvn", key); err != nil {
		t.Fatal(err)
	}
	_ = raw
	for _, path := range []string{"/v1/bin/leak-raw", "/v1/bin/leak-std", "/v1/bin/leak-rawstd"} {
		got, err := svc.RequestForSource(srv.URL+path, http.MethodGet, nil, "", "lzxsvn", "")
		if err == nil {
			t.Fatalf("%s non-text leak not blocked: %+v", path, got)
		}
		if got.BodyBase64 != "" || len(got.Headers) != 0 {
			t.Fatalf("%s blocked response still carried fields: %+v", path, got)
		}
		if strings.Contains(err.Error(), key) || strings.Contains(err.Error(), base64.StdEncoding.EncodeToString(raw)) {
			t.Fatalf("%s blocking error leaked key material: %v", path, err)
		}
		if strings.Contains(err.Error(), srv.URL) || strings.Contains(err.Error(), "/v1/bin") {
			t.Fatalf("%s blocking error leaked URL/path: %v", path, err)
		}
	}
	clean, err := svc.RequestForSource(srv.URL+"/v1/bin/clean", http.MethodGet, nil, "", "lzxsvn", "")
	if err != nil || clean.BodyBase64 != base64.StdEncoding.EncodeToString(cleanPNG) {
		t.Fatalf("clean binary response = %+v, %v", clean, err)
	}
}

func TestDownloadRejectsManagedCredentialInStreamBeforeCommit(t *testing.T) {
	const key = "managed-video-secret+with/slash=="
	mp4 := append(mp4Header(), bytes.Repeat([]byte{'V'}, 256)...)

	patterns := []struct {
		name    string
		payload []byte
	}{
		{"raw", []byte(key)},
		{"base64-std", []byte(base64.StdEncoding.EncodeToString([]byte(key)))},
		{"base64-rawstd", []byte(base64.RawStdEncoding.EncodeToString([]byte(key)))},
		{"url-encoded", []byte(url.QueryEscape(key))},
		{"json-escaped", []byte(testJSONInner(t, key))},
		{"boundary-crossing", append([]byte(key), bytes.Repeat([]byte{'X'}, 0)...)},
	}
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "video/mp4")
		if r.URL.Path == "/clean.mp4" {
			_, _ = w.Write(mp4)
			return
		}
		kind := r.URL.Query().Get("kind")
		if kind == "boundary-crossing" {
			// Place the credential across the 64 KiB scanner chunk boundary.
			_, _ = w.Write(mp4Header())
			_, _ = w.Write(bytes.Repeat([]byte{'A'}, 64*1024-len(mp4Header())-3))
			_, _ = w.Write([]byte(key))
			_, _ = w.Write(bytes.Repeat([]byte{'B'}, 64))
			return
		}
		for _, p := range patterns {
			if p.name == kind {
				_, _ = w.Write(mp4)
				_, _ = w.Write([]byte("payload-before-"))
				_, _ = w.Write(p.payload)
				_, _ = w.Write([]byte("-payload-after"))
				return
			}
		}
		http.NotFound(w, r)
	}))
	defer srv.Close()

	root := t.TempDir()
	svc := NewFollowing(dataroot.NewRoots(root))
	// The credential is managed under a source that is not used for this
	// anonymous download: all stored managed keys must still be scanned.
	if err := svc.WriteApiKeyForSource("openai", key); err != nil {
		t.Fatal(err)
	}

	for i, p := range patterns {
		t.Run(p.name, func(t *testing.T) {
			target := taskTarget(root, fmt.Sprintf("leak-%d.mp4", i))
			out := svc.DownloadToFile(DownloadRequest{
				URL:        srv.URL + "/leak.mp4?kind=" + url.QueryEscape(p.name),
				TargetPath: target,
			})
			if out.OK || out.Kind != "credentialLeak" {
				t.Fatalf("download with %s managed key = %+v, want credentialLeak", p.name, out)
			}
			if !strings.Contains(out.Message, "受保护的凭据") {
				t.Fatalf("leak outcome message = %q", out.Message)
			}
			for _, leak := range []string{key, base64.StdEncoding.EncodeToString([]byte(key)), srv.URL, "127.0.0.1", "/leak.mp4"} {
				if strings.Contains(out.Message, leak) {
					t.Fatalf("leak outcome message leaked %q: %q", leak, out.Message)
				}
			}
			if _, err := os.Stat(target); err == nil {
				t.Fatalf("leaked stream committed target %s", target)
			}
			assertNoTempFiles(t, filepath.Dir(target))
		})
	}

	// A normal legal video still passes and is committed byte-for-byte.
	cleanTarget := taskTarget(root, "clean.mp4")
	cleanOut := svc.DownloadToFile(DownloadRequest{URL: srv.URL + "/clean.mp4", TargetPath: cleanTarget})
	if !cleanOut.OK || cleanOut.Format != "mp4" || cleanOut.Bytes != int64(len(mp4)) {
		t.Fatalf("clean download = %+v, want OK bytes=%d", cleanOut, len(mp4))
	}
	got, err := os.ReadFile(cleanTarget)
	if err != nil || !bytes.Equal(got, mp4) {
		t.Fatalf("clean download content mismatch: err=%v len=%d", err, len(got))
	}
	assertNoTempFiles(t, filepath.Dir(cleanTarget))
}
