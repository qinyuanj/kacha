package gateway

import (
	"bytes"
	"encoding/base64"
	"encoding/binary"
	"encoding/json"
	"fmt"
	"hash/crc32"
	"image"
	"image/png"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
)

func pngWithEmbeddedKey(t *testing.T, key string) []byte {
	t.Helper()
	img := image.NewRGBA(image.Rect(0, 0, 16, 16))
	for i := range img.Pix {
		img.Pix[i] = byte((i*37 + 11) % 251)
	}
	var clean bytes.Buffer
	if err := png.Encode(&clean, img); err != nil {
		t.Fatal(err)
	}
	cleanBytes := clean.Bytes()
	iendAt := len(cleanBytes) - 12
	if iendAt < 8 || !bytes.Equal(cleanBytes[iendAt+4:iendAt+8], []byte("IEND")) {
		t.Fatal("fixture PNG missing IEND trailer")
	}
	payload := append([]byte("Comment\x00"), []byte(key)...)
	chunk := make([]byte, 12+len(payload))
	binary.BigEndian.PutUint32(chunk[:4], uint32(len(payload)))
	copy(chunk[4:8], "tEXt")
	copy(chunk[8:8+len(payload)], payload)
	binary.BigEndian.PutUint32(chunk[8+len(payload):], crc32.ChecksumIEEE(chunk[4:8+len(payload)]))

	out := make([]byte, 0, len(cleanBytes)+len(chunk))
	out = append(out, cleanBytes[:iendAt]...)
	out = append(out, chunk...)
	out = append(out, cleanBytes[iendAt:]...)
	if _, err := png.Decode(bytes.NewReader(out)); err != nil {
		t.Fatalf("fixture must stay a valid decodable PNG: %v", err)
	}
	return out
}

func TestB64JSONImageBlocksDecodedKeyBytesBeforeBridge(t *testing.T) {
	const fakeKey = "sk-fake-b64-leak-4d8e2f1a6c093b7e"
	leakyPNG := pngWithEmbeddedKey(t, fakeKey)
	cleanPNG := pngWithEmbeddedKey(t, "ordinary metadata, no credential")

	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("Content-Type", "application/json")
		img := leakyPNG
		if strings.HasSuffix(r.URL.Path, "/clean") {
			img = cleanPNG
		}
		switch r.URL.Path {
		case "/v1/images/edits":
			fmt.Fprintf(w, `{"data":[{"b64\u005fjson":"%s"}]}`, base64.StdEncoding.EncodeToString(img))
		case "/v1/chat/completions":
			fmt.Fprintf(w, `{"choices":[{"message":{"content":[{"image":"data:image/png;base64,%s"}]}}]}`, base64.RawStdEncoding.EncodeToString(img))
		default:
			fmt.Fprintf(w, `{"data":[{"b64_json":"%s"}]}`, base64.StdEncoding.EncodeToString(img))
		}
	}))
	defer srv.Close()

	root := t.TempDir()
	writeTestModelSources(t, root, testModelSource{Prefix: "openai", BaseURL: srv.URL, Protocol: "openai-compatible"})
	svc := NewFollowing(dataroot.NewRoots(root))
	if err := svc.WriteApiKeyForSource("openai", fakeKey); err != nil {
		t.Fatal(err)
	}
	bound := NewBound(svc)
	rev, err := svc.SourceCredentialRevision("openai")
	if err != nil {
		t.Fatal(err)
	}

	assertBlocked := func(t *testing.T, name string, got Response, err error) {
		t.Helper()
		if err == nil {
			t.Fatalf("%s: leaking b64_json crossed bridge without error", name)
		}
		if got.Status != 0 || got.Body != "" || got.BodyBase64 != "" || len(got.Headers) != 0 {
			t.Fatalf("%s: blocked b64_json still returned payload fields: %+v", name, got)
		}
		for _, leak := range []string{fakeKey, base64.StdEncoding.EncodeToString([]byte(fakeKey)), srv.URL, "127.0.0.1"} {
			if strings.Contains(err.Error(), leak) {
				t.Fatalf("%s: blocking error leaked %q: %v", name, leak, err)
			}
		}
	}

	got, err := bound.RequestForSource(srv.URL+"/v1/images/generations", http.MethodPost, map[string]string{"Content-Type": "application/json"}, `{"model":"gpt-image-2.6-flare"}`, "openai", "")
	assertBlocked(t, "RequestForSource", got, err)

	got, err = bound.RequestForFrozenSource(srv.URL+"/v1/images/generations", http.MethodPost, map[string]string{"Content-Type": "application/json"}, `{"model":"gpt-image-2.6-flare"}`, "openai", srv.URL, rev)
	assertBlocked(t, "RequestForFrozenSource", got, err)

	for _, path := range []string{"/v1/images/edits", "/v1/chat/completions"} {
		t.Run(path, func(t *testing.T) {
			result, requestErr := bound.RequestForSource(srv.URL+path, http.MethodPost, nil, "{}", "openai", "")
			assertBlocked(t, path, result, requestErr)
		})
	}

	cleanResp, err := bound.RequestForSource(srv.URL+"/v1/images/generations/clean", http.MethodPost, map[string]string{"Content-Type": "application/json"}, `{}`, "openai", "")
	if err != nil || cleanResp.Status != http.StatusOK {
		t.Fatalf("clean b64_json response failed: %+v, %v", cleanResp, err)
	}
	var parsed struct {
		Data []struct {
			B64 string `json:"b64_json"`
		} `json:"data"`
	}
	if err := json.Unmarshal([]byte(cleanResp.Body), &parsed); err != nil || len(parsed.Data) != 1 {
		t.Fatalf("clean b64_json response shape changed: err=%v body=%s", err, cleanResp.Body)
	}
	decoded, err := base64.StdEncoding.DecodeString(parsed.Data[0].B64)
	if err != nil || !bytes.Equal(decoded, cleanPNG) {
		t.Fatalf("clean b64_json bytes altered: err=%v", err)
	}
}

func TestAnonymousImageURLBlocksManagedKeyBytesBeforeBridge(t *testing.T) {
	const fakeKey = "sk-fake-anon-cdn-leak-7a91c3e5d2084b6f"
	leakyPNG := pngWithEmbeddedKey(t, fakeKey)
	cleanPNG := pngWithEmbeddedKey(t, "clean image metadata")

	var mu sync.Mutex
	var seenAuth, seenAPIKey []string
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		mu.Lock()
		seenAuth = append(seenAuth, r.Header.Get("Authorization"))
		seenAPIKey = append(seenAPIKey, r.Header.Get("X-Api-Key"))
		mu.Unlock()
		w.Header().Set("Content-Type", "image/png")
		if r.URL.Path == "/clean.png" {
			_, _ = w.Write(cleanPNG)
			return
		}
		_, _ = w.Write(leakyPNG)
	}))
	defer srv.Close()

	root := t.TempDir()
	svc := NewFollowing(dataroot.NewRoots(root))
	// Stored under a BYOK source unrelated to the anonymous CDN URL.
	if err := svc.WriteApiKeyForSource("openai", fakeKey); err != nil {
		t.Fatal(err)
	}
	bound := NewBound(svc)

	got, err := bound.Request(srv.URL+"/leak.png", http.MethodGet, map[string]string{"Accept": "image/*"}, "")
	if err == nil {
		t.Fatalf("anonymous image URL leaked key bitmap bytes across bridge: status=%d", got.Status)
	}
	if got.Status != 0 || got.Body != "" || got.BodyBase64 != "" || len(got.Headers) != 0 {
		t.Fatalf("blocked anonymous image still returned fields: %+v", got)
	}
	for _, leak := range []string{fakeKey, base64.StdEncoding.EncodeToString([]byte(fakeKey)), srv.URL, "127.0.0.1", "/leak.png"} {
		if strings.Contains(err.Error(), leak) {
			t.Fatalf("anonymous blocking error leaked %q: %v", leak, err)
		}
	}

	cleanResp, err := bound.Request(srv.URL+"/clean.png", http.MethodGet, map[string]string{"Accept": "image/*"}, "")
	if err != nil || cleanResp.Status != http.StatusOK {
		t.Fatalf("clean anonymous image request failed: %+v, %v", cleanResp, err)
	}
	cleanBytes, err := base64.StdEncoding.DecodeString(cleanResp.BodyBase64)
	if err != nil || !bytes.Equal(cleanBytes, cleanPNG) {
		t.Fatalf("clean anonymous image bytes altered: err=%v", err)
	}

	mu.Lock()
	defer mu.Unlock()
	if len(seenAuth) != 2 {
		t.Fatalf("expected 2 upstream requests, got %d", len(seenAuth))
	}
	for i := range seenAuth {
		if seenAuth[i] != "" || seenAPIKey[i] != "" {
			t.Fatalf("anonymous download %d sent credentials: auth=%q x-api-key=%q", i, seenAuth[i], seenAPIKey[i])
		}
	}
}
