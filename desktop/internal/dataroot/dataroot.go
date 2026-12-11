package dataroot

import (
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"strings"
)

const stateFile = "shell-state.json"

type state struct {
	Root     string `json:"root"`
	Previous string `json:"previous,omitempty"`
}

func StatePath(appDataDir string) string {
	return filepath.Join(appDataDir, stateFile)
}

func Resolve(statePath, defaultRoot string) (string, error) {
	root := defaultRoot
	previous := ""
	if saved, ok := readState(statePath); ok {
		if saved.Root != "" {
			root = filepath.FromSlash(saved.Root)
		}
		previous = filepath.FromSlash(saved.Previous)
	}
	if root == "" {
		return "", errors.New("数据根为空")
	}
	if fallback := fallbackRoot(previous, root); fallback != "" {
		if err := writeState(statePath, fallback, ""); err != nil {
			return "", err
		}
		return fallback, nil
	}
	if err := os.MkdirAll(root, 0o755); err != nil {
		return "", fmt.Errorf("创建数据根 %s: %w", root, err)
	}
	if err := writeState(statePath, root, previous); err != nil {
		return "", err
	}
	return root, nil
}

func fallbackRoot(previous, root string) string {
	if previous == "" || strings.EqualFold(previous, root) {
		return ""
	}
	if info, err := os.Stat(root); err == nil && info.IsDir() {
		return ""
	}
	if info, err := os.Stat(previous); err != nil || !info.IsDir() {
		return ""
	}
	return previous
}

func Remember(statePath, root, previous string) error {
	if root == "" {
		return errors.New("数据根为空")
	}
	if strings.EqualFold(previous, root) {
		previous = ""
	}
	return writeState(statePath, root, previous)
}

func readState(statePath string) (state, bool) {
	data, err := os.ReadFile(statePath)
	if err != nil {
		return state{}, false
	}
	var s state
	if err := json.Unmarshal(data, &s); err != nil {
		return state{}, false
	}
	return s, true
}

func writeState(statePath, root, previous string) error {
	if err := os.MkdirAll(filepath.Dir(statePath), 0o755); err != nil {
		return fmt.Errorf("创建应用数据目录 %s: %w", filepath.Dir(statePath), err)
	}
	data, err := json.Marshal(state{Root: filepath.ToSlash(root), Previous: filepath.ToSlash(previous)})
	if err != nil {
		return err
	}
	tmp, err := os.CreateTemp(filepath.Dir(statePath), stateFile+".*.tmp")
	if err != nil {
		return fmt.Errorf("写状态文件 %s: %w", statePath, err)
	}
	defer os.Remove(tmp.Name())
	if _, err := tmp.Write(append(data, '\n')); err != nil {
		tmp.Close()
		return fmt.Errorf("写状态文件 %s: %w", statePath, err)
	}
	if err := tmp.Close(); err != nil {
		return fmt.Errorf("写状态文件 %s: %w", statePath, err)
	}
	if err := os.Rename(tmp.Name(), statePath); err != nil {
		return fmt.Errorf("写状态文件 %s: %w", statePath, err)
	}
	return nil
}
