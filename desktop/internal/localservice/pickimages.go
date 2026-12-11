package localservice

import (
	"encoding/base64"
	"fmt"
	"os"
	"path/filepath"

	"github.com/egoist/mygo"
)

type PickedImage struct {
	Name string `json:"name"`
	Data string `json:"data"`
}

var imageExtensions = []string{"png", "jpg", "jpeg", "webp", "bmp", "gif", "tif", "tiff", "heic", "heif"}

var pickImagesDialog = func(opts mygo.OpenDialogOptions) ([]string, error) { return mygo.Dialog.Open(opts) }

func (s *Service) PickImages(multiple bool) ([]PickedImage, error) {
	paths, err := pickImagesDialog(mygo.OpenDialogOptions{
		Title:    "选择参考图",
		Filters:  []mygo.FileFilter{{Name: "图片", Extensions: imageExtensions}},
		Multiple: multiple,
	})
	if err != nil {
		return nil, err
	}
	picked := make([]PickedImage, 0, len(paths))
	for _, path := range paths {
		data, err := os.ReadFile(path)
		if err != nil {
			return nil, fmt.Errorf("读取选中的图片失败：%w", err)
		}
		picked = append(picked, PickedImage{Name: filepath.Base(path), Data: base64.StdEncoding.EncodeToString(data)})
	}
	return picked, nil
}
