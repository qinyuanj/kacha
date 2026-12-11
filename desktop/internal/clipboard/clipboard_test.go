package clipboard

import (
	"bytes"
	"encoding/json"
	"errors"
	"image"
	"image/color"
	"image/jpeg"
	"image/png"
	"testing"
)

func samplePNG() []byte {
	img := image.NewNRGBA(image.Rect(0, 0, 2, 2))
	img.Set(0, 0, color.NRGBA{R: 10, G: 20, B: 30, A: 128})
	var buf bytes.Buffer
	_ = png.Encode(&buf, img)
	return buf.Bytes()
}

func sampleJPEG() []byte {
	img := image.NewRGBA(image.Rect(0, 0, 2, 2))
	var buf bytes.Buffer
	_ = jpeg.Encode(&buf, img, nil)
	return buf.Bytes()
}

type fakeWriter struct {
	png []byte
	err error
}

func (f *fakeWriter) WriteImage(b []byte) error {
	if f.err != nil {
		return f.err
	}
	f.png = b
	return nil
}

type fakeText struct{ v string }

func (f *fakeText) WriteText(s string) { f.v = s }
func (f *fakeText) ReadText() string   { return f.v }

func TestClassifyFormatsAndService(t *testing.T) {
	pngData := samplePNG()
	// Classify 与标记识别
	if !IsMarkText("kacha:clip:v1:2") || IsMarkText("hello") {
		t.Fatal("IsMarkText mismatch")
	}
	if got := Classify(Content{HasText: true, Text: "kacha:clip:v1:1"}); got.Kind != KindMark {
		t.Fatalf("mark = %+v", got)
	}
	if got := Classify(Content{Images: [][]byte{pngData}}); got.Kind != KindImages || len(got.Images) != 1 {
		t.Fatalf("images = %+v", got)
	}
	if got := Classify(Content{}); got.Kind != KindEmpty {
		t.Fatalf("empty = %+v", got)
	}

	// Sniff 与 Normalize
	if Sniff(pngData) != ContainerPNG || Sniff(sampleJPEG()) != ContainerJPEG {
		t.Fatal("Sniff mismatch")
	}
	if out, err := Normalize(sampleJPEG(), "jpeg"); err != nil || !IsPNG(out) {
		t.Fatalf("Normalize jpeg err=%v", err)
	}
	if _, err := Normalize([]byte{'I', 'I', 42, 0, 0, 0, 0, 0, 0, 0, 0, 0}, ""); !errors.Is(err, ErrUnsupportedContainer) {
		t.Fatalf("tiff err = %v", err)
	}
	if _, err := Normalize([]byte("garbage"), "png"); err == nil {
		t.Fatal("expected invalid error")
	}

	// CopyImage / WriteText / Bound / Snapshot JSON
	w := &fakeWriter{}
	tw := &fakeText{}
	svc := Service{Writer: w, TextWriter: tw, TextReader: tw}
	if o := svc.CopyImage(pngData, "png"); !o.OK || !IsPNG(w.png) {
		t.Fatalf("CopyImage = %+v", o)
	}
	w.err = ErrClipboardBusy
	if o := svc.CopyImage(pngData, "png"); o.OK || o.Kind != ImageBusy {
		t.Fatalf("CopyImage busy = %+v", o)
	}
	if o := svc.WriteText("hello\nworld"); !o.OK || tw.v != "hello\nworld" {
		t.Fatalf("WriteText = %+v", o)
	}
	b := NewBound(func(p string) ([]byte, error) { return pngData, nil })
	b.Writer = &fakeWriter{}
	if o := b.CopyImage("/a.png", "png"); !o.OK {
		t.Fatalf("Bound.CopyImage = %+v", o)
	}
	raw, _ := json.Marshal(Snapshot{})
	var m map[string]any
	_ = json.Unmarshal(raw, &m)
	for _, k := range []string{"kind", "text", "images", "reason", "formats"} {
		if _, ok := m[k]; !ok {
			t.Fatalf("Snapshot JSON missing %q", k)
		}
	}
}
