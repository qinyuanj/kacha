package gateway

import (
	"encoding/base64"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/qinyuanj/kacha/desktop/internal/dataroot"
)

func TestGatewayRequestBinaryAndApiKey(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.URL.Path == "/bin" {
			w.Header().Set("Content-Type", "image/png")
			_, _ = w.Write([]byte{0x89, 0x50, 0x4e, 0x47})
			return
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"ok":true}`))
	}))
	defer srv.Close()

	r1, r2 := t.TempDir(), t.TempDir()
	roots := dataroot.NewRoots(r1)
	svc := NewFollowing(roots)

	resp, err := svc.Request(srv.URL+"/v1/models", "GET", map[string]string{"Authorization": "Bearer sk-1"}, "")
	if err != nil || resp.Status != 200 || resp.Body != `{"ok":true}` {
		t.Fatalf("Request = %+v, %v", resp, err)
	}
	bin, err := svc.Request(srv.URL+"/bin", "GET", nil, "")
	if err != nil || bin.Status != 200 || bin.BodyBase64 != base64.StdEncoding.EncodeToString([]byte{0x89, 0x50, 0x4e, 0x47}) {
		t.Fatalf("Binary = %+v, %v", bin, err)
	}

	// API 密钥持久化、迁移期拒绝与切换根跟随
	if err := svc.WriteApiKey("sk-persist-key"); err != nil {
		t.Fatalf("WriteApiKey: %v", err)
	}
	if ok, err := svc.HasApiKey(DefaultSourcePrefix); err != nil || !ok {
		t.Fatalf("HasApiKey = %v, %v", ok, err)
	}
	if !roots.BeginMove() {
		t.Fatal("BeginMove")
	}
	if err := svc.WriteApiKey("sk-blocked"); err != ErrMoving {
		t.Fatalf("moving WriteApiKey err = %v", err)
	}
	roots.Switch(r2)
	roots.EndMove()
	if ok, err := svc.HasApiKey(DefaultSourcePrefix); err != nil || ok {
		t.Fatalf("switched HasApiKey = %v, %v", ok, err)
	}
	if err := svc.DeleteApiKey(); err != nil {
		t.Fatalf("DeleteApiKey: %v", err)
	}
}
