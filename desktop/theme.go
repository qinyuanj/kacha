package main

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"

	"github.com/egoist/mygo"

	"github.com/qinyuanj/kacha/desktop/internal/localstore"
)

const (
	themeDark  = "dark"
	themeLight = "light"
)

const windowBackgroundColor = "light-dark(#d5d5ad, #111318)"

func themeSourceOf(choice string) mygo.ThemeSource {
	if choice == themeDark {
		return mygo.ThemeDark
	}
	return mygo.ThemeLight
}

func settingsPath(root string) string {
	return filepath.Join(root, localstore.MetaDir, "settings.json")
}

func startupTheme(root string) mygo.ThemeSource {
	if strings.TrimSpace(root) == "" {
		return themeSourceOf("")
	}
	body, err := os.ReadFile(settingsPath(root))
	if err != nil {
		return themeSourceOf("")
	}
	var saved struct {
		Theme string `json:"theme"`
	}
	if err := json.Unmarshal(body, &saved); err != nil {
		return themeSourceOf("")
	}
	return themeSourceOf(saved.Theme)
}
